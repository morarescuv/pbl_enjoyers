// First steps: a few simple browser tests that show how Playwright works.
// Each test opens a fresh browser tab, goes to a page, does what a person would do, and checks what appears.
import { test, expect } from '@playwright/test';
import { ORGANIZER, ORGANIZER_STATE, makeEvent, openDashboard, openPhone } from './helpers.js';

// Most tests start signed in (see auth.setup.js). These two are about signing in, so their page starts signed out.
test.describe('signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('the sign-in page refuses a wrong password', async ({ page }) => {
    await page.goto('/');

    // Find things the way a person does: by their label or their text, not by CSS classes.
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await page.getByLabel('Email').fill(ORGANIZER.email);
    await page.getByLabel('Password', { exact: true }).fill('not-the-password');
    await page.getByRole('button', { name: 'Sign in' }).click();

    await expect(page.getByRole('alert')).toHaveText('Email or password is incorrect');
  });

  test('an organizer signs in with the form and reaches the dashboard of their event', async ({ page, browser }) => {
    // Something to see once signed in: an event with one post. Made in a second, signed-in context,
    // because only the sign-in itself is tested here.
    const desk = await browser.newContext({ storageState: ORGANIZER_STATE });
    const ev = await makeEvent(await desk.newPage());
    await ev.post('Registration');
    await desk.close();

    await page.goto(`/e/${ev.id}/dashboard`);
    await page.getByLabel('Email').fill(ORGANIZER.email);
    await page.getByLabel('Password', { exact: true }).fill(ORGANIZER.password);
    await page.getByRole('button', { name: 'Sign in' }).click();

    await expect(page.locator('.d-posts')).toContainText('Registration');
  });
});

test('an organizer adds a post through the form', async ({ page }) => {
  const ev = await makeEvent(page);
  await ev.post('Registration'); // with no posts at all the dashboard shows a different, first-time screen
  await openDashboard(page, ev.id);

  await page.getByRole('button', { name: 'Add a post' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'New post' })).toBeVisible();
  await dialog.getByLabel('Name').fill('Water station');
  await dialog.getByRole('button', { name: 'Add post' }).click();
  await expect(dialog).toBeHidden();

  await expect(page.locator('.d-posts')).toContainText('Water station');
  // And it really was saved, not just drawn on the page.
  expect((await ev.state()).posts.map(p => p.name)).toContain('Water station');
});

test('a volunteer opens their personal link and sees their shift', async ({ page, browser }) => {
  const ev = await makeEvent(page);
  const gate = await ev.post('Gate');
  const shift = await ev.shift(gate, 2, 5);
  const ana = await ev.person('Ana');
  await ev.assign(shift, ana.id);

  // A separate browser context is like a different phone: no organizer cookies there.
  const { context: phone, page: vol } = await openPhone(browser, ana);
  await expect(vol.getByText('Ana', { exact: false }).first()).toBeVisible();
  await expect(vol.locator('main')).toContainText('Gate');

  // On that phone, the organizer's data stays closed.
  expect((await phone.request.get('/api/events')).status()).toBe(401);
  await phone.close();
});
