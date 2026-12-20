// Shared by the browser tests: the test organizer, and quick ways to build an event through the API.
// The tests prepare their data through the API, which is fast, and then use the pages like a person would.
import { ORGANIZER } from './organizer.js';
import { expect } from '@playwright/test';

export { ORGANIZER };
export const MIN = 60_000, HOUR = 60 * MIN;
/** Where the signed-in organizer session is saved by auth.setup.js. */
export const ORGANIZER_STATE = 'e2e/.auth/organizer.json';

/** Signs the page in as the organizer. page.request shares its cookies with the page. */
export async function signIn(page) {
  const r = await page.request.post('/api/login', { data: { email: ORGANIZER.email, password: ORGANIZER.password } });
  expect(r.ok()).toBeTruthy();
}

/** Calls the API as whoever the page is signed in as, and fails the test on an error. */
export async function api(page, method, path, data) {
  // The app only accepts JSON for changes, so even an empty change sends {}.
  const r = await page.request.fetch(`/api${path}`, { method, data: method === 'GET' ? undefined : data ?? {} });
  const body = await r.json();
  expect(r.ok(), `${method} ${path}: ${body.error}`).toBeTruthy();
  return body;
}

let n = 0;
/**
 * An event under way: it started an hour ago and ends tomorrow, by the server's clock.
 * Each test makes its own, with a unique name, so tests never see each other's data.
 */
export async function makeEvent(page, { fillMode = 'off' } = {}) {
  const now = await serverNow(page), name = `Test event ${now.toString(36)}-${++n}`;
  const { id } = await api(page, 'POST', '/events', { name, start: now - HOUR, end: now + 24 * HOUR });
  if (fillMode !== 'off') await setFillMode(page, id, fillMode);
  const tag = `${id}-${n}`;
  return {
    /** `now` is the moment every shift time is counted from: use it for availability too, so the two line up. */
    id, name, now,
    post: async postName => (await api(page, 'POST', `/events/${id}/posts`, { name: postName })).id,
    /** A shift from `from` to `to` hours after the event was made (0.5 = half an hour). Returns its id. */
    shift: async (postId, from, to, needed = 1) => {
      await api(page, 'POST', `/posts/${postId}/shifts`, { start: now + from * HOUR, end: now + to * HOUR, needed });
      return Math.max(...(await state(page, id)).shifts.map(s => s.id));
    },
    /** An approved volunteer. Returns { id, token, name }; the token opens their personal page at /pass/<token>. */
    person: async (personName, extra = {}) => {
      const { id: personId } = await api(page, 'POST', `/events/${id}/people`, { name: personName, email: `${personName.toLowerCase()}.${tag}@example.test`, ...extra });
      return (await state(page, id)).people.find(p => p.id === personId);
    },
    /** Puts a volunteer on a shift, as an organizer would. `confirm` accepts warnings, such as a long day. */
    assign: (shiftId, personId, confirm = false) => api(page, 'POST', `/shifts/${shiftId}/assign`, { personId, confirm }),
    state: () => state(page, id),
  };
}

export const state = (page, eventId) => api(page, 'GET', `/events/${eventId}/state`);

export async function setFillMode(page, eventId, fillMode) {
  const { event } = await state(page, eventId);
  await api(page, 'PATCH', `/events/${eventId}`, { ...event, fillMode });
}

/** Opens the organizer dashboard of one event. */
export async function openDashboard(page, eventId) {
  await page.goto(`/e/${eventId}/dashboard`);
  await expect(page.locator('.dash')).toBeVisible();
}

/** The short message that pops up at the bottom after an action. */
export const toast = page => page.locator('#toast');

/**
 * A volunteer's phone: a separate, signed-out browser with its own cookies, open on their personal page.
 * (A plain browser.newContext() in a test would take over the organizer session from playwright.config.js.)
 */
export async function openPhone(browser, person) {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  await page.goto(`/pass/${person.token}`);
  return { context, page };
}

// ---- time ----
// The test server's clock can run ahead of real time (see e2e/server.js), so a test can jump
// "45 minutes later" instead of waiting. The browser gets the same clock with page.clock.

/** The time on the test server. */
export const serverNow = async page => (await (await page.request.get('/__test/clock')).json()).now;

/** Makes a page's clock match the server's. Call it before the page is opened. */
export async function useServerClock(page) {
  await page.clock.install({ time: await serverNow(page) });
}

let ahead = 0;
/**
 * Lets `ms` pass: on the server, in every page given, and then runs what the server does once a minute
 * (close ended shifts, fill urgent gaps in auto mode).
 */
export async function passTime(page, ms, pages = [page]) {
  ahead += ms;
  await page.request.post(`/__test/clock?offset=${ahead}`);
  for (const p of pages) await p.clock.fastForward(ms);
  await page.request.post('/__test/tick');
}

/** Back to real time, for the tests that come after. */
export async function resetClock(request) {
  ahead = 0;
  await request.post('/__test/clock?offset=0');
}

// ---- what volunteers do, quickly, when a test only needs it to have happened ----
/** "Something came up": the volunteer drops out and the organizers are alerted. */
export async function somethingCameUp(page, person, assignmentId) {
  const r = await page.request.post(`/api/public/pass/${person.token}/urgent`, { data: { id: assignmentId, reason: 'I am ill' } });
  expect(r.ok(), (await r.json()).error).toBeTruthy();
}
