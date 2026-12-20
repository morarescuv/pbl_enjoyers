// Runs once before the tests: signs the organizer in and saves the session cookie.
// Every test starts with that cookie (storageState in playwright.config.js), so the app's sign-in limit
// of 30 tries per 10 minutes is never reached, however many tests there are.
import { test as setup } from '@playwright/test';
import { signIn, ORGANIZER_STATE } from './helpers.js';

setup('sign in as the organizer', async ({ page }) => {
  await signIn(page);
  await page.context().storageState({ path: ORGANIZER_STATE });
});
