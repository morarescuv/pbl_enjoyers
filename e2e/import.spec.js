// Importing a sign-up list: availability is read, the organizer gets the invitation list, and an imported
// volunteer checks their details from their personal link without an account.
import { test, expect } from '@playwright/test';
import { makeEvent, api } from './helpers.js';

test('import a list, read availability, download invitations, and the volunteer confirms', async ({ page, browser }) => {
  const ev = await makeEvent(page);
  await ev.person('Zoe'); await ev.person('Bob');                        // approved, added by hand
  const cleo = await ev.person('Cleo');
  await api(page, 'POST', `/events/${ev.id}/review`, { status: 'declined', ids: [cleo.id] });
  await page.goto(`/e/${ev.id}/volunteers`);
  await page.getByText('Invite').click();
  await page.getByRole('button', { name: 'Import a list' }).click();
  const csv = 'Nume complet,Email,Telefon,Disponibilitate\nAna Pop,ana.e2e@example.test,+373 69 000 001,toată ziua\nDan Rusu,dan.e2e@example.test,,depinde\n';
  await page.getByLabel('CSV file').setInputFiles({ name: 'voluntari.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('When they can help: 1 read, 1 needs a look.')).toBeVisible();
  await dialog.getByText('See what was understood').isVisible();
  await expect(dialog.getByText('“depinde”')).toBeVisible();
  // Notes explain a word: the import waits until they are used, and reading again understands it.
  await dialog.getByText('Help the AI understand this list').click();
  const notes = dialog.getByLabel('What should it know?'), go = dialog.getByRole('button', { name: 'Import 2 volunteers' });
  await notes.fill('"Depinde" means the whole day.');
  await expect(go).toBeDisabled();
  await dialog.getByRole('button', { name: 'Read again' }).click();
  await expect(dialog.getByText('When they can help: 2 read.')).toBeVisible();
  await notes.fill('');
  await dialog.getByRole('button', { name: 'Read again' }).click();
  await expect(dialog.getByText('When they can help: 1 read, 1 needs a look.')).toBeVisible();
  await go.click();

  const done = page.getByRole('dialog');
  await expect(done.getByRole('heading', { name: '2 volunteers imported' })).toBeVisible();
  const download = page.waitForEvent('download');
  await done.getByRole('button', { name: 'Download invitation list' }).click();
  const file = await download;
  const text = await (await file.createReadStream()).toArray().then(c => Buffer.concat(c).toString());
  expect(text).toContain('Ana Pop,ana.e2e@example.test');
  expect(text).toMatch(/https:\/\/wa\.me\/37369000001\?text=/);
  await done.getByRole('button', { name: 'Close' }).click();
  // In the list, the person whose times could not be read is marked, and has a filter of their own.
  await expect(page.getByRole('row', { name: /Dan Rusu/ }).getByText('Needs a look')).toBeVisible();
  await expect(page.getByRole('row', { name: /Ana Pop/ }).getByText('Times read')).toBeVisible();
  // Everyone: grouped by whether they are approved, and inside a group the same badges stay together, best first.
  await page.getByRole('button', { name: /All/ }).click();
  const rows = (await page.locator('tbody tr').allInnerTexts()).map(t => t.split('\n')[0].trim());
  expect(rows).toEqual(['To review 2', 'Ana Pop', 'Dan Rusu', 'Approved 2', 'Bob', 'Zoe', 'Declined 1', 'Cleo']);
  await page.getByRole('button', { name: /Needs a look/ }).click();
  await expect(page.getByRole('row', { name: /Ana Pop/ })).toBeHidden();

  // Ana opens her link: no account, no password.
  const ana = (await ev.state()).people.find(p => p.email === 'ana.e2e@example.test');
  expect(ana.availStatus, JSON.stringify(ana)).toBe('ok');
  const phone = await (await browser.newContext()).newPage();
  await phone.goto(`/pass/${ana.token}`);
  await expect(phone.getByRole('heading', { name: 'Please check your details' })).toBeVisible();
  await expect(phone.getByText('You wrote: “toată ziua”. This is what we understood:')).toBeVisible();
  await phone.getByRole('button', { name: "That's right" }).click();
  await expect(phone.getByText('Please agree')).toBeHidden(); // the browser asks for the box first
  await phone.getByLabel(/may use my name/).check();
  await phone.getByRole('button', { name: "That's right" }).click();
  await expect(phone.getByRole('heading', { name: 'Thank you, your details are confirmed' })).toBeVisible();
  expect((await ev.state()).people.find(p => p.id === ana.id).availStatus).toBe('confirmed');
});

test('a messy list: columns in Russian, duplicates, a broken email and one phone for two people', async ({ page }) => {
  const ev = await makeEvent(page);
  await page.goto(`/e/${ev.id}/volunteers`);
  await page.getByText('Invite').click();
  await page.getByRole('button', { name: 'Import a list' }).click();
  const csv = ['Фамилия,Имя,Почта,Телефон,Когда вы можете помочь?,Einsatzwunsch', 'Попа,Анна,anna@example.test,069000001,весь день,Gate', 'Попа,Анна,anna.popa@example.test,+373 69 000 001,,', 'Попа,Ион,ion@example.test,069000001,утром,', 'Руссу,Олег,oleg@gmial.com,069000009,depinde,', 'Лунгу,Вера,vera@gmail,,весь день,'].join('\n');
  await page.getByLabel('CSV file').setInputFiles({ name: 'список.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('The AI matched 1 column from the name.')).toBeVisible();
  await expect(dialog.getByLabel('Einsatzwunsch')).toHaveValue('post');
  await expect(dialog.getByLabel('Фамилия')).toHaveValue('last');
  await expect(dialog.getByText('3 volunteers will be added. 1 row will be skipped. 1 duplicate row merged.')).toBeVisible();
  await expect(dialog.getByText('Please check (3)')).toBeVisible();
  await dialog.getByRole('button', { name: 'Same person' }).click();
  await expect(dialog.getByText('2 volunteers will be added. 1 row will be skipped. 2 duplicate rows merged.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Undo' }).click();
  await dialog.getByRole('button', { name: 'Use all 2 suggested emails' }).click();
  await expect(dialog.getByText('4 volunteers will be added. No rows will be skipped. 1 duplicate row merged.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Import 4 volunteers' }).click();
  await expect(page.getByRole('heading', { name: '4 volunteers imported' })).toBeVisible();
  const people = (await ev.state()).people;
  expect(people.map(p => p.email).sort()).toEqual(['anna.popa@example.test', 'ion@example.test', 'oleg@gmail.com', 'vera@gmail.com']);
  expect(people.find(p => p.email === 'anna.popa@example.test')).toMatchObject({ name: 'Анна Попа', availText: 'весь день', availStatus: 'ok' });

  // The same list again: it says that everyone is already here, not only that rows are skipped.
  await page.goto(`/e/${ev.id}/volunteers`);
  await page.getByText('Invite').first().click();
  await page.getByRole('button', { name: 'Import a list' }).click();
  await page.getByLabel('CSV file').setInputFiles({ name: 'again.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(dialog.getByText('Nobody new in this list. 3 people are already in this event and stay unchanged. 1 row will be skipped.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Nobody to import' })).toBeDisabled();
});
