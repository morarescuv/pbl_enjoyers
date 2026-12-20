// Replacing someone is not the same as saying they did not come. The organizer says why, and the choices follow
// the time: "Did not come" is only offered once the person is late.
import { test, expect } from '@playwright/test';
import { makeEvent, openDashboard, useServerClock, passTime, resetClock, toast, MIN } from './helpers.js';

test.afterEach(async ({ request }) => resetClock(request));

test('Replace asks why, and only offers "Did not come" once they are late', async ({ page }) => {
  const ev = await makeEvent(page);
  const gate = await ev.post('Gate');
  const shift = await ev.shift(gate, 5 / 60, 3, 3);   // starts in 5 minutes, runs 3 hours, needs 3
  const kim = await ev.person('Kim'), tom = await ev.person('Tom');
  await ev.person('Lea'); await ev.person('Max');
  await ev.assign(shift, kim.id); await ev.assign(shift, tom.id);
  await useServerClock(page);
  await openDashboard(page, ev.id);

  // Before the shift: Kim says she cannot come. Only reasons that do not blame her are offered.
  await page.locator(`[data-act="shift"][data-id="${shift}"]`).first().click();
  await page.getByLabel('More for Kim').click();
  await page.getByRole('button', { name: 'Replace', exact: true }).click();
  await page.locator('.roster.cand').getByRole('button', { name: 'Replace' }).first().click();
  const why = page.getByRole('dialog').filter({ hasText: 'Why is Kim replaced?' });
  await expect(why.getByLabel(/They told us they cannot come/)).toBeChecked();
  await expect(why.getByLabel(/Change of plans/)).toBeVisible();
  await expect(why.getByText('Did not come')).toHaveCount(0);
  await why.getByLabel(/What happened/).fill('ill');
  await why.getByRole('button', { name: 'Replace Kim' }).click();
  await expect(why).toBeHidden();
  await expect(toast(page)).toContainText('is on Gate');   // the change is saved
  const st = await ev.state();
  expect(st.assignments.some(a => a.personId === kim.id)).toBe(false);   // before the start the spot is just freed

  // 20 minutes later Tom is 15 minutes late and not here: now "Did not come" is offered, and chosen first.
  await page.keyboard.press('Escape');
  await passTime(page, 20 * MIN);
  await page.locator('.seg .t-now').click();
  await page.locator('.d-now').getByRole('button', { name: 'Replace' }).first().click();
  await page.locator('.roster.cand').getByRole('button', { name: 'Replace' }).first().click();
  const late = page.getByRole('dialog').filter({ hasText: 'Why is Tom replaced?' });
  await expect(late.getByLabel(/Did not come/)).toBeChecked();
  await expect(late.getByText(/1[5-6] min late and not checked in/)).toBeVisible();
  // He called: he is on his way to hospital. Excused, not a missed shift.
  await late.getByLabel(/They told us they cannot come/).check();
  await late.getByRole('button', { name: 'Replace Tom' }).click();
  await expect(late).toBeHidden();
  await expect(toast(page)).toContainText('is on Gate');   // the change is saved
  const toms = (await ev.state()).assignments.find(a => a.personId === tom.id);
  expect(toms).toMatchObject({ noShow: true, urgentReason: 'Told the organizers they cannot come' });
  expect(toms.urgentAt).toBeTruthy();
});
