// Browser tests: npm run test:e2e (or test:e2e:ui to watch them step by step).
import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.E2E_PORT) || 3210;

export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.spec.js',
  // One app and one database for all tests, so they run one after another.
  workers: 1,
  fullyParallel: false,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    // Recorded for every test: open it with npx playwright show-trace, or in the HTML report.
    trace: 'on',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'setup', testMatch: 'auth.setup.js' },
    // Every test starts signed in as the organizer. A test that needs a signed-out page says so itself.
    { name: 'chromium', use: { ...devices['Desktop Chrome'], storageState: 'e2e/.auth/organizer.json' }, dependencies: ['setup'] },
  ],
  webServer: {
    command: 'node e2e/server.js',
    url: `http://127.0.0.1:${port}/api/me`,
    env: { E2E_PORT: String(port) },
    reuseExistingServer: false,
  },
});
