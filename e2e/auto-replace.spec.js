// How automatic replacement works, one rule per test.
//
// When someone drops out, does not turn up, or says no, their spot opens. The planner (shared/planner.js)
// then looks for the best replacement:
//   1. Hard rules decide who MAY take the spot: free at that time, available, not the one who dropped out,
//      not someone who already said no to it.
//   2. A score decides who is BEST: asked for that post (+40), fewer hours so far (-4 per hour), and more.
//   3. Nobody free? A swap: someone planned for a later shift moves over, and a free volunteer takes their place.
// In "auto" mode the app does this by itself, but only for urgent gaps (under way, or starting within 2 hours).
// In "suggest" mode it only proposes, and an organizer presses Approve.
//
// Some rules depend on time passing (someone 30 minutes late, a gap becoming urgent). Those tests move the
// test server's clock forward instead of waiting: see passTime in helpers.js.
import { test, expect } from '@playwright/test';
import { makeEvent, openDashboard, openPhone, setFillMode, somethingCameUp, toast, useServerClock, passTime, resetClock, api, HOUR, MIN } from './helpers.js';

test.afterEach(async ({ request }) => resetClock(request));

/** The suggestion cards in the Now or Next list of the dashboard. */
async function cards(page, list) {
  await page.locator(`.seg .t-${list}`).click();
  return page.locator(`.d-${list} li.plan`);
}
/** Kim's assignment on a shift. */
const assignmentOf = async (ev, personId, shiftId) => (await ev.state()).assignments.find(a => a.personId === personId && a.shiftId === shiftId);
/** Who is on a shift now: not dropped out, not marked as not having come. */
const onShift = async (ev, shiftId) => {
  const s = await ev.state();
  return s.assignments.filter(a => a.shiftId === shiftId && !a.noShow && !a.urgentAt).map(a => s.people.find(p => p.id === a.personId).name).sort();
};

test.describe('who is chosen', () => {
  test('the replacement is the free volunteer who asked for that post', async ({ page }) => {
    const ev = await makeEvent(page);
    const gate = await ev.post('Gate');
    const shift = await ev.shift(gate, 1, 4);
    const kim = await ev.person('Kim');
    await ev.person('Hal');                                   // free, no wish
    await ev.person('Ivy', { preferredPostId: gate });        // free, asked for Gate: +40
    const { id: kimsSpot } = await ev.assign(shift, kim.id);
    await setFillMode(page, ev.id, 'auto');
    await openDashboard(page, ev.id);

    // Kim drops out. Her spot opens and, because it starts within 2 hours, auto mode fills it at once.
    await somethingCameUp(page, kim, kimsSpot);

    // The organizer's open dashboard is told straight away.
    await expect(toast(page)).toContainText('Filled automatically: Ivy takes Gate');
    expect(await onShift(ev, shift)).toEqual(['Ivy']);

    // The reasons are kept in the history, so the organizer can check why Ivy and not Hal.
    await page.goto(`/e/${ev.id}/history`);
    await expect(page.getByText(/filled a gap: Ivy takes Gate.*Why: Asked for Gate/)).toBeVisible();
  });

  test('fair share: with no other reason, the one with fewer hours so far is offered first', async ({ page }) => {
    const ev = await makeEvent(page);
    const gate = await ev.post('Gate'), bar = await ev.post('Bar');
    const shift = await ev.shift(gate, 1, 4);
    const evening = await ev.shift(bar, 8, 14);
    const kim = await ev.person('Kim'), hal = await ev.person('Hal');
    await ev.person('Ivy');
    await ev.assign(evening, hal.id);                          // Hal already has 6 hours tonight: 6 x -4 = -24
    const { id: kimsSpot } = await ev.assign(shift, kim.id);
    await setFillMode(page, ev.id, 'suggest');                 // suggest: we can look at the reasons before anything happens
    await somethingCameUp(page, kim, kimsSpot);
    await openDashboard(page, ev.id);

    const card = (await cards(page, 'next')).first();
    await expect(card.locator('.moves')).toContainText('Ivy takes Gate');
    await card.getByText('Why').click();
    await expect(card.locator('.reasons')).toContainText('No shifts yet');

    // The organizer asks for another option: Hal, with his hours shown as the reason he came second.
    await card.getByRole('button', { name: 'Another option' }).click();
    await expect(card.locator('.moves')).toContainText('Hal takes Gate');
    await card.getByText('Why').click();
    await expect(card.locator('.reasons')).toContainText('6 h so far');

    // Suggest mode changed nothing by itself.
    expect(await onShift(ev, shift)).toEqual([]);
  });

  test('hard rules come before wishes: busy, unavailable and dropped-out volunteers are never chosen', async ({ page }) => {
    const ev = await makeEvent(page);
    const gate = await ev.post('Gate'), bar = await ev.post('Bar');
    const { now } = ev;
    const shift = await ev.shift(gate, 1, 4);
    const overlapping = await ev.shift(bar, 2, 5);
    const kim = await ev.person('Kim', { preferredPostId: gate });
    const busy = await ev.person('Busy', { preferredPostId: gate });                          // on Bar at the same time
    await ev.person('Away', { preferredPostId: gate, availStart: now, availEnd: now + 2 * HOUR }); // leaves before Gate ends
    await ev.person('Flo');                                                                     // free, no wish at all
    await ev.assign(overlapping, busy.id);
    const { id: kimsSpot } = await ev.assign(shift, kim.id);
    await setFillMode(page, ev.id, 'auto');

    await somethingCameUp(page, kim, kimsSpot);

    // Three people asked for Gate, but none of them may take it. Flo, the only one allowed, gets it.
    expect(await onShift(ev, shift)).toEqual(['Flo']);
  });
});

test.describe('when the replacement says no', () => {
  test('in auto mode the next best is placed at once, and the one who said no is never asked again', async ({ page, browser }) => {
    const ev = await makeEvent(page);
    const gate = await ev.post('Gate');
    const shift = await ev.shift(gate, 1, 4);
    const kim = await ev.person('Kim'), ivy = await ev.person('Ivy', { preferredPostId: gate });
    const hal = await ev.person('Hal');
    const { id: kimsSpot } = await ev.assign(shift, kim.id);
    await setFillMode(page, ev.id, 'auto');
    await somethingCameUp(page, kim, kimsSpot);
    expect(await onShift(ev, shift)).toEqual(['Ivy']);

    // Ivy is asked on her phone and cannot come.
    const { context, page: phone } = await openPhone(browser, ivy);
    await phone.locator('.placed-call').getByRole('button', { name: "I can't" }).click();
    await phone.getByRole('dialog').getByRole('button', { name: "I can't" }).click();
    await expect(toast(phone)).toHaveText('Thanks for telling us');
    await context.close();

    // Without anyone pressing anything, Hal now has the spot. Ivy scores higher, but she said no to this spot.
    expect(await onShift(ev, shift)).toEqual(['Hal']);
    expect(await assignmentOf(ev, hal.id, shift)).toMatchObject({ placedBy: 'auto', ack: false });
    expect((await ev.state()).fillRejections).toContain(`pair:${ivy.id}:${shift}`);
  });
});

test.describe('nobody is free: swaps', () => {
  test('someone planned later moves to the urgent gap, and a free volunteer takes their later shift', async ({ page, browser }) => {
    const ev = await makeEvent(page);
    const gate = await ev.post('Gate'), bar = await ev.post('Bar');
    const { now } = ev;
    const urgent = await ev.shift(gate, 1, 4);
    const later = await ev.shift(bar, 3, 6);                    // overlaps Gate, so Ned cannot simply do both
    const kim = await ev.person('Kim'), ned = await ev.person('Ned');
    const ola = await ev.person('Ola', { availStart: now + 3 * HOUR, availEnd: now + 20 * HOUR }); // too late for Gate, fine for Bar
    const { id: kimsSpot } = await ev.assign(urgent, kim.id);
    await ev.assign(later, ned.id);
    await setFillMode(page, ev.id, 'auto');

    await somethingCameUp(page, kim, kimsSpot);

    // Nobody is free for Gate. Ned moves from Bar to Gate, and Ola takes Ned's place at Bar: both spots stay covered.
    expect(await onShift(ev, urgent)).toEqual(['Ned']);
    expect(await onShift(ev, later)).toEqual(['Ola']);

    // Each of them is asked on their own phone, and told why.
    const n = await openPhone(browser, ned);
    await expect(n.page.locator('.placed-call')).toContainText('You have been moved to Gate');
    await expect(n.page.locator('.placed-call')).toContainText('Instead of Bar');
    await n.context.close();
    const o = await openPhone(browser, ola);
    await expect(o.page.locator('.placed-call')).toContainText('You have been added to Bar');
    await o.context.close();
  });

  test('if nobody can take the later shift either, the gap moves later, and saying no sends the volunteer back', async ({ page, browser }) => {
    const ev = await makeEvent(page);
    const gate = await ev.post('Gate'), bar = await ev.post('Bar');
    const urgent = await ev.shift(gate, 1, 6);
    const later = await ev.shift(bar, 4.5, 8);                  // overlaps Gate, and starts more than 3 hours from now
    const kim = await ev.person('Kim'), ned = await ev.person('Ned');
    const { id: kimsSpot } = await ev.assign(urgent, kim.id);
    await ev.assign(later, ned.id);
    await setFillMode(page, ev.id, 'suggest');
    await somethingCameUp(page, kim, kimsSpot);
    await openDashboard(page, ev.id);

    // Gate is now, Bar is hours away: better to have Ned at Gate now and find someone for Bar meanwhile.
    // The drawback is spelled out for the organizer.
    const card = (await cards(page, 'next')).first();
    await expect(card.locator('.tag')).toHaveText('Move the gap later');
    await expect(card.locator('.moves')).toContainText('Ned moves from Bar');
    await card.getByText('Why').click();
    await expect(card.locator('.reasons .con')).toContainText('Leaves Bar open');

    await card.getByRole('button', { name: 'Approve' }).click();
    await expect(toast(page)).toHaveText('Approved. Ned is asked to confirm in their app');
    expect(await onShift(ev, urgent)).toEqual(['Ned']);
    expect(await onShift(ev, later)).toEqual([]);

    // Ned cannot do Gate after all. His Bar spot is still free, so he goes back to it.
    const { context, page: phone } = await openPhone(browser, ned);
    await phone.locator('.placed-call').getByRole('button', { name: "I can't" }).click();
    await phone.getByRole('dialog').getByRole('button', { name: "I can't" }).click();
    await expect(toast(phone)).toHaveText('Thanks for telling us');
    await context.close();
    expect(await onShift(ev, urgent)).toEqual([]);
    expect(await onShift(ev, later)).toEqual(['Ned']);
  });
});

test.describe('time matters', () => {
  test('someone late is only flagged at first, and replaced once they are more than 30 minutes late', async ({ page }) => {
    const ev = await makeEvent(page);
    const gate = await ev.post('Gate');
    const shift = await ev.shift(gate, 10 / 60, 3);             // starts in 10 minutes
    const kim = await ev.person('Kim'), lea = await ev.person('Lea');
    await ev.assign(shift, kim.id);
    await setFillMode(page, ev.id, 'auto');
    await useServerClock(page);
    await openDashboard(page, ev.id);

    // 25 minutes later: the shift has run for 15 minutes and Kim has not checked in.
    // She is shown as late, with a Replace button, but she may still be on her way: nothing is changed.
    await passTime(page, 25 * MIN);
    await page.locator('.seg .t-now').click();
    await expect(page.locator('.d-now')).toContainText(/Kim is \d+ min late/);
    expect(await onShift(ev, shift)).toEqual(['Kim']);

    // 20 more minutes: 35 minutes late. Now she probably is not coming, and Lea takes her place by herself.
    await passTime(page, 20 * MIN);
    await expect(toast(page)).toContainText('Filled automatically: Lea replaces Kim, who did not arrive');
    expect(await assignmentOf(ev, kim.id, shift)).toMatchObject({ noShow: true });
    expect(await assignmentOf(ev, lea.id, shift)).toMatchObject({ placedBy: 'auto' });
  });

  test('a replaced volunteer who turns up after all is told their spot is taken, and Undo puts them back', async ({ page }) => {
    const ev = await makeEvent(page);
    const gate = await ev.post('Gate');
    const shift = await ev.shift(gate, 10 / 60, 3);
    const kim = await ev.person('Kim');
    await ev.person('Lea');
    await ev.assign(shift, kim.id);
    await setFillMode(page, ev.id, 'suggest');
    await useServerClock(page);
    await passTime(page, 45 * MIN);                             // Kim is 35 minutes late
    await openDashboard(page, ev.id);

    // Suggest mode: the replacement waits on the dashboard, under Now because the shift is under way.
    const card = (await cards(page, 'now')).first();
    await expect(card.locator('.tag')).toHaveText('Replace late');
    await expect(card.locator('.moves')).toContainText('Lea replaces Kim at Gate');
    await card.getByText('Why').click();
    await expect(card.locator('.reasons')).toContainText(/Kim is \d+ min late/);
    await card.getByRole('button', { name: 'Approve' }).click();
    await expect(toast(page)).toHaveText('Approved. Lea is asked to confirm in their app');
    expect(await onShift(ev, shift)).toEqual(['Lea']);

    // Kim arrives after all and scans the code at the Gate. Her spot is taken, so the scan does not check her in.
    const { door } = (await ev.state()).event;
    const scan = await api(page, 'POST', '/public/here', { code: door, post: gate, passes: [kim.token] });
    expect(scan.kind).toBe('replaced');

    // The organizer decides she stays: Undo takes back "did not come", and both are on the shift.
    const kims = await assignmentOf(ev, kim.id, shift);
    await api(page, 'POST', `/assignments/${kims.id}/attendance`, { action: 'undo' });
    expect(await onShift(ev, shift)).toEqual(['Kim', 'Lea']);
  });

  test('a gap far ahead is only suggested; it is filled by itself once it becomes urgent, 2 hours before the start', async ({ page, browser }) => {
    const ev = await makeEvent(page);
    const gate = await ev.post('Gate');
    const shift = await ev.shift(gate, 5, 8);                   // 5 hours away
    const kim = await ev.person('Kim');
    await ev.person('Lea');
    await ev.assign(shift, kim.id);
    await setFillMode(page, ev.id, 'auto');

    // Kim cancels quietly from her phone; with 5 hours to go, that is still allowed.
    const k = await openPhone(browser, kim);
    await k.page.getByRole('button', { name: "I can't come" }).click();
    await k.page.getByRole('dialog').getByRole('button', { name: 'Give up this shift' }).click();
    await expect(toast(k.page)).toHaveText('Thanks for letting us know');
    await k.context.close();

    // Not urgent yet: auto mode leaves it as a suggestion for the organizer.
    await useServerClock(page);
    await openDashboard(page, ev.id);
    await expect((await cards(page, 'next')).first().locator('.moves')).toContainText('Lea takes Gate');
    expect(await onShift(ev, shift)).toEqual([]);

    // 3 hours and 5 minutes later the shift starts in under 2 hours. The once-a-minute check fills it.
    await passTime(page, 3 * HOUR + 5 * MIN);
    await expect(toast(page)).toContainText('Filled automatically: Lea takes Gate');
    expect(await onShift(ev, shift)).toEqual(['Lea']);
  });
});
