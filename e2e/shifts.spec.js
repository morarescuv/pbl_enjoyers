import { test, expect } from '@playwright/test';
import { ORGANIZER_STATE, api } from './helpers.js';

test.use({ storageState: ORGANIZER_STATE });
const CSV = `ID,Zi,Început,Sfârșit,Post,Minim,Maxim
T01,Sâmbătă,08:00,12:00,Înregistrare,6,10
T02,Sâmbătă,12:00,16:00,Logistică,6,10
T03,Duminică,16:00,20:00,Info-point,5,8
T04,Duminică,20:00,23:00,Demontare,6,10
T05,Vineri,10:00,12:00,Logistică,2,3`;
const csv = (name, text) => ({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });

test('import shifts into an empty event, then clean up the imported volunteers', async ({ page }) => {
  const start = new Date(2027, 4, 15, 8).getTime(), end = new Date(2027, 4, 16, 22).getTime(); // Saturday and Sunday
  const { id } = await api(page, 'POST', '/events', { name: 'Shift list', start, end }), state = () => api(page, 'GET', `/events/${id}/state`);
  await page.goto(`/e/${id}/schedule`); // the same button as on the dashboard
  await page.getByRole('button', { name: 'Import shifts' }).click();
  const dialog = page.getByRole('dialog'), file = page.getByLabel('CSV file');
  await file.setInputFiles(csv('people.csv', 'Nume,Email\nAna,ana@example.test'));
  await expect(dialog.getByText('This looks like a list of volunteers.')).toBeVisible();

  await file.setInputFiles(csv('ture.csv', CSV));
  await expect(dialog.getByText('3 shifts will be added. 2 shifts will be skipped.')).toBeVisible();
  await expect(dialog.getByText('New posts: Înregistrare, Logistică, Info-point.')).toBeVisible();
  await dialog.getByLabel(/Make the event longer/).check();
  await expect(dialog.getByText('4 shifts will be added. 1 shift will be skipped.')).toBeVisible();
  await dialog.getByLabel('Places per shift').selectOption('max');
  await dialog.getByRole('button', { name: 'Import 4 shifts' }).click();
  await expect(page.getByRole('heading', { name: '4 shifts imported' })).toBeVisible();
  let st = await state();
  expect(st.shifts.map(s => s.needed).sort((a, b) => a - b)).toEqual([8, 10, 10, 10]);
  expect(st.event.end).toBe(new Date(2027, 4, 16, 23).getTime());
  await page.getByRole('button', { name: 'Undo this import' }).click();
  await expect(page.getByRole('heading', { name: 'No posts to schedule yet' })).toBeVisible();

  // Imported volunteers can be removed at once; whoever was added by hand stays.
  await api(page, 'POST', `/events/${id}/people`, { name: 'Added Hand', email: 'hand@example.test' });
  await api(page, 'POST', `/events/${id}/import`, { rows: ['Ion Rusu', 'Eva Lungu'].map((name, i) => ({ line: i + 2, name, email: `p${i}@example.test` })), status: 'pending', dryRun: false, tz: 'UTC' });
  await page.goto(`/e/${id}/volunteers`);
  await page.getByText('Invite').first().click();
  await page.getByRole('button', { name: 'Remove imported' }).click();
  await expect(page.getByRole('heading', { name: 'Remove 2 imported volunteers?' })).toBeVisible();
  await page.getByRole('button', { name: 'Remove 2', exact: true }).click();
  await expect(page.getByText('2 volunteers removed')).toBeVisible();
  st = await state();
  expect(st.people.map(p => p.name)).toEqual(['Added Hand']);
});
