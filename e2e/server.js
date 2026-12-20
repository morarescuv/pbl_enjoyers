// The app as the browser tests see it: a fresh database in memory, so every run starts empty.
// Playwright starts this file before the tests (playwright.config.js) and stops it afterwards.
import { openDb } from '../db.js';
import { createApp } from '../server.js';
import { ORGANIZER } from './organizer.js';

// A clock the tests can move forward. The app reads the time only through Date.now(), so shifting it here
// lets a test say "45 minutes later" instead of waiting 45 minutes. Only this test server has it.
let offset = 0;
const realNow = Date.now;
Date.now = () => realNow() + offset;

const port = Number(process.env.E2E_PORT) || 3210;
// A stand-in for the AI, so browser tests never call one: "depinde" needs a look unless the notes explain it, anything else is every event day.
const readAvailability = async (text, ev) => (/depinde/i.test(text) && !/depinde/i.test(ev.about?.notes)
  ? { status: 'needs_review', slots: [], note: 'Says it depends.' }
  : { status: 'ok', note: '', slots: ev.days.map(day => ({ day, start: ev.open[0], end: ev.open[1] })) });
// And for the columns: the AI knows one German word.
readAvailability.json = async q => ({ columns: JSON.parse(q.user).filter(c => c.name === 'Einsatzwunsch').map(c => ({ index: c.index, field: 'post' })) });
const server = createApp(openDb(':memory:'), { readAvailability });
const listen = p => new Promise(r => server.listen(p, '127.0.0.1', r));

// Test-only addresses, answered before the app sees the request:
//   GET  /__test/clock             -> { now }   the server's time
//   POST /__test/clock?offset=<ms> -> { now }   how far the clock runs ahead of real time (0 = real time)
//   POST /__test/tick              -> { now }   what the server does once a minute: close ended shifts, fill urgent gaps
const app = server.listeners('request')[0];
server.removeAllListeners('request');
server.on('request', async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/__test/')) return app(req, res);
  try {
    if (url.pathname === '/__test/clock' && req.method === 'POST') offset = Number(url.searchParams.get('offset')) || 0;
    else if (url.pathname === '/__test/tick') await server.tick();
    else if (url.pathname !== '/__test/clock') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ now: Date.now() }));
  } catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: e.message }));
  }
});

// Create the first organizer on a hidden port first. Playwright only starts the tests once the real port answers,
// so they never find the app without its organizer.
await listen(0);
const r = await fetch(`http://127.0.0.1:${server.address().port}/api/setup`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ORGANIZER),
});
if (!r.ok) throw new Error(`Could not create the organizer: ${r.status}`);
server.closeAllConnections(); // the setup request may keep its connection open
await new Promise(r => server.close(r));
await listen(port);
console.log(`Test app running at http://127.0.0.1:${port}`);
