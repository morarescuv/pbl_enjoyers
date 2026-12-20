// Automatic filling, seen in the browser: what the organizer is offered on the dashboard,
// what a placed volunteer is asked on their own page, and what happens by itself in auto mode.
// The rules behind it are in shared/planner.js and docs/automatic-filling.md.
import { test, expect } from '@playwright/test';
import { makeEvent, openDashboard, setFillMode, toast, openPhone } from './helpers.js';

/** The list on the dashboard where suggestions for gaps that have not started yet are shown. */
async function nextList(page) {
  await page.locator('.seg .t-next').click();
  return page.locator('.d-next');
}
const card = list => list.locator('li.plan');

/**
 * One Water shift starting in an hour, so its gap is urgent, and two free volunteers.
 * Ivy asked for Water, so she is the best match; Hal is the next best.
 */
async function waterGap(page, fillMode) {
  const ev = await makeEvent(page);
  const water = await ev.post('Water');
  const shift = await ev.shift(water, 1, 3);
  const hal = await ev.person('Hal');
  const ivy = await ev.person('Ivy', { preferredPostId: water });
  if (fillMode) await setFillMode(page, ev.id, fillMode);
  return { ev, water, shift, hal, ivy };
}

test('with automatic filling off, a gap is only shown as missing people, with no suggestion', async ({ page }) => {
  const { ev } = await waterGap(page, 'off');
  await openDashboard(page, ev.id);

  const list = await nextList(page);
  await expect(list.getByRole('button', { name: 'Find 1 person for Water' })).toBeVisible();
  await expect(card(list)).toHaveCount(0);
});

test('suggest mode: the best volunteer is offered with the reasons, "Another option" gives the next best, Approve places them', async ({ page }) => {
  const { ev, shift, hal } = await waterGap(page, 'suggest');
  await openDashboard(page, ev.id);
  const list = await nextList(page);

  // The best match is Ivy, because she asked for this post. The reasons are behind "Why".
  await expect(card(list)).toHaveCount(1);
  await expect(card(list)).toContainText('Best match');
  await expect(card(list).locator('.moves')).toContainText('Ivy takes Water');
  await card(list).getByText('Why').click();
  await expect(card(list).locator('.reasons')).toContainText('Asked for Water');

  // Suggest mode never changes the plan by itself.
  expect((await ev.state()).assignments).toHaveLength(0);

  // The organizer would rather not: the next best is offered in its place.
  await card(list).getByRole('button', { name: 'Another option' }).click();
  await expect(toast(page)).toHaveText('Here is the next best option');
  await expect(card(list).locator('.moves')).toContainText('Hal takes Water');

  // Approve: Hal is placed and asked to confirm in his app.
  await card(list).getByRole('button', { name: 'Approve' }).click();
  await expect(toast(page)).toHaveText('Approved. Hal is asked to confirm in their app');
  await expect(card(list)).toHaveCount(0);

  const placed = (await ev.state()).assignments.find(a => a.shiftId === shift);
  expect(placed).toMatchObject({ personId: hal.id, placedBy: 'suggested', ack: false });
});

test('a placed volunteer is asked on their own page and confirms', async ({ page, browser }) => {
  const { ev, shift, ivy } = await waterGap(page, 'suggest');
  await openDashboard(page, ev.id);
  const list = await nextList(page);
  await card(list).getByRole('button', { name: 'Approve' }).click();
  await expect(toast(page)).toHaveText('Approved. Ivy is asked to confirm in their app');

  // Ivy's phone: her personal link, no organizer session.
  const { context: phone, page: vol } = await openPhone(browser, ivy);
  const ask = vol.locator('.placed-call');
  await expect(ask).toContainText('You have been added to Water');
  await expect(ask).toContainText('A spot opened and you were the best fit. Can you come?');

  await ask.getByRole('button', { name: "I'll be there" }).click();
  await expect(toast(vol)).toHaveText('Thank you. The organizers can count on you');
  await expect(ask).toHaveCount(0);
  await phone.close();

  expect((await ev.state()).assignments.find(a => a.shiftId === shift)).toMatchObject({ personId: ivy.id, ack: true });
});

test('a placed volunteer who cannot come says so, and the dashboard offers the next best', async ({ page, browser }) => {
  const { ev, shift, ivy } = await waterGap(page, 'suggest');
  await openDashboard(page, ev.id);
  const list = await nextList(page);
  await card(list).getByRole('button', { name: 'Approve' }).click();
  await expect(toast(page)).toHaveText('Approved. Ivy is asked to confirm in their app');

  const { context: phone, page: vol } = await openPhone(browser, ivy);
  await vol.locator('.placed-call').getByRole('button', { name: "I can't" }).click();
  // A last check before giving it up.
  const dialog = vol.getByRole('dialog');
  await expect(dialog).toContainText("Can't take this shift?");
  await dialog.getByRole('button', { name: "I can't" }).click();
  await expect(toast(vol)).toHaveText('Thanks for telling us');
  await phone.close();

  // The spot is open again and Ivy is not proposed for it again: the organizer's open page updates by itself to Hal.
  expect((await ev.state()).assignments.filter(a => a.shiftId === shift)).toHaveLength(0);
  await expect(card(list).locator('.moves')).toContainText('Hal takes Water');
});

test('auto mode: an urgent gap is filled by itself while the dashboard is open, a later gap waits for approval', async ({ page }) => {
  const ev = await makeEvent(page, { fillMode: 'auto' });
  const water = await ev.post('Water');
  const soon = await ev.shift(water, 1, 3);   // starts within 2 hours: urgent
  const later = await ev.shift(water, 10, 12); // far enough away to wait for the organizer
  await openDashboard(page, ev.id);

  // Nobody to place yet. Jo signs up, and the app places her by itself; the open page is told at once.
  const jo = await ev.person('Jo');
  await expect(toast(page)).toContainText('Filled automatically');
  await expect(toast(page)).toContainText('Jo takes Water');
  const news = page.locator('.done-auto');
  await expect(news).toContainText('Jo takes Water');

  const s = await ev.state();
  expect(s.assignments.filter(a => a.placedBy === 'auto').map(a => [a.shiftId, a.personId])).toEqual([[soon, jo.id]]);
  expect(s.assignments.some(a => a.shiftId === later)).toBe(false);

  // The later gap is only a suggestion, waiting for Approve.
  const list = await nextList(page);
  await expect(card(list)).toHaveCount(1);
  await expect(card(list).getByRole('button', { name: 'Approve' })).toBeVisible();

  // "Got it" puts the news away.
  await news.getByRole('button', { name: 'Got it' }).click();
  await expect(news).toHaveCount(0);
});

test('auto mode: when a volunteer reports that something came up, a free volunteer takes the spot by itself', async ({ page, browser }) => {
  const ev = await makeEvent(page);
  const gate = await ev.post('Gate');
  const shift = await ev.shift(gate, 1, 4);
  const kim = await ev.person('Kim');
  const lea = await ev.person('Lea');
  await ev.assign(shift, kim.id);
  await setFillMode(page, ev.id, 'auto'); // nothing to fill yet: Kim has the only spot

  // Kim's phone: an hour before the start, she can no longer quietly cancel, she raises the alert.
  const { context: kimPhone, page: kimPage } = await openPhone(browser, kim);
  await kimPage.getByRole('button', { name: 'Something came up' }).click();
  const form = kimPage.getByRole('dialog');
  await expect(form).toContainText('Something came up?');
  await form.getByRole('button', { name: 'Alert the organizers' }).click();
  await expect(toast(kimPage)).toHaveText('The organizers have been alerted. Thank you for telling us');
  await kimPhone.close();

  // Without anyone pressing anything, Lea now has the spot and Kim is off it.
  const s = await ev.state();
  const onShift = s.assignments.filter(a => a.shiftId === shift && !a.noShow && !a.checkedOutAt);
  expect(onShift.find(a => a.personId === lea.id)).toMatchObject({ placedBy: 'auto', ack: false });
  expect(onShift.some(a => a.personId === kim.id)).toBe(false);

  // Lea's phone asks her to confirm.
  const { context: leaPhone, page: leaPage } = await openPhone(browser, lea);
  await expect(leaPage.locator('.placed-call')).toContainText('You have been added to Gate');
  await leaPhone.close();
});
