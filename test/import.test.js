// Importing a list with free-text availability: reading it (a stand-in for Claude), the import, undo, and the
// volunteer checking their own details. test/cloud-import.test.js runs it again on the online kind of database.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@libsql/client';
import { openDb } from '../db.js';
import { openShared } from '../cloud.js';
import { createApp } from '../server.js';
import { keyOf } from '../availability.js';
import { checkAssign, unclear } from '../shared/rules.js';

// A Saturday and Sunday, in UTC so the hours below are the hours stored.
const SAT = '2027-05-15', SUN = '2027-05-16', at = (d, h) => Date.parse(`${d}T00:00Z`) + h * 3600e3;
const answers = {
  'sâmbătă 12-16': { status: 'ok', note: '', slots: [{ day: SAT, start: 12, end: 16 }] },
  'sambata 8-12, duminica 8-12': { status: 'ok', note: '', slots: [{ day: SAT, start: 8, end: 12 }, { day: SUN, start: 8, end: 12 }] },
  'from 2 pm': { status: 'assumed', note: 'No day given: every day.', slots: [{ day: SAT, start: 14, end: 22 }, { day: SUN, start: 14, end: 22 }] },
  depinde: { status: 'needs_review', note: 'Says it depends.', slots: [] },
  'vineri seara': { status: 'ok', note: '', slots: [{ day: '2027-05-14', start: 17, end: 22 }] }, // Friday: not an event day
};
const asked = [];
let seen;
let columns = null, columnsAsked = null;
const readAvailability = async (text, window) => { asked.push(text); seen = window.about; return answers[keyOf(text)]; };
readAvailability.json = async q => { columnsAsked = q; return columns; };

let base, server, db, cookie = '', ev, satShift;
async function call(method, path, body, anon = false) {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(anon ? {} : { cookie }) }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
  const c = r.headers.get('set-cookie');
  if (c && !anon) cookie = c.split(';')[0];
  return { ...(await r.json()), code: r.status };
}
const state = () => call('GET', `/api/events/${ev}/state`);
const byEmail = async mail => (await state()).people.find(p => p.email === mail);
const rows = [
  { line: 2, name: 'Ana Pop', email: 'ana@example.test', phone: '+373 69 000 001', availability: 'sâmbătă 12-16' },
  { line: 3, name: 'Ion Rusu', email: 'ion@example.test', availability: 'Sambata 8-12,  duminica 8-12' },
  { line: 4, name: 'Eva Lungu', email: 'eva@example.test', availability: 'from 2 pm' },
  { line: 5, name: 'Dan Cojocaru', email: 'dan@example.test', availability: 'depinde' },
  { line: 6, name: 'Mia Ceban', email: 'mia@example.test', availability: 'vineri seara' },
  { line: 7, name: 'Leo Rotaru', email: 'leo@example.test', availability: '' },
];
const texts = [...new Set(rows.map(r => r.availability).filter(Boolean))];

before(async () => {
  db = process.env.TEST_SHARED ? await openShared(createClient({ url: process.env.TEST_SHARED })) : openDb(':memory:');
  server = createApp(db, { readAvailability });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  await call('POST', '/api/setup', { name: 'Olga', email: 'o@example.test', password: 'test-only-pass' });
  ev = (await call('POST', '/api/events', { name: 'Fair', start: at(SAT, 8), end: at(SUN, 22) })).id;
  const post = (await call('POST', `/api/events/${ev}/posts`, { name: 'Gate' })).id;
  await call('POST', `/api/posts/${post}/shifts`, { start: at(SAT, 12), end: at(SAT, 16), needed: 3 });
  satShift = (await state()).shifts[0];
});
after(() => { server.closeAllConnections(); server.close(); db.close(); });

test('availability texts are read a few at a time, into moments of the event, and each text only once', async () => {
  assert.equal((await call('POST', `/api/events/${ev}/availability`, { texts: ['x'], tz: 'UTC' }, true)).code, 401);
  assert.equal((await call('POST', `/api/events/${ev}/availability`, { texts: Array(7).fill('x'), tz: 'UTC' })).code, 400);
  const r = await call('POST', `/api/events/${ev}/availability`, { texts: texts.slice(0, 5), tz: 'UTC' });
  assert.equal(r.reader, true);
  const of = t => r.results.find(x => x.text === t);
  assert.deepEqual(of('sâmbătă 12-16'), { text: 'sâmbătă 12-16', status: 'ok', note: '', slots: [{ start: at(SAT, 12), end: at(SAT, 16) }] });
  assert.equal(of('depinde').status, 'needs_review');
  assert.equal(of('vineri seara').status, 'needs_review', 'Friday is outside the event');
  // Spelled differently, it is the same text: no second call.
  const n = asked.length;
  const again = await call('POST', `/api/events/${ev}/availability`, { texts: ['  Sâmbătă 12-16 ', 'sambata 8-12, duminica 8-12'], tz: 'UTC' });
  assert.equal(asked.length, n);
  assert.equal(again.results[0].slots.length, 1);
});

test('the import uses what was read: slots, how sure, and a batch that can be undone', async () => {
  const preview = await call('POST', `/api/events/${ev}/import`, { rows, status: 'approved', dryRun: true, tz: 'UTC' });
  assert.equal(preview.added, 6);
  assert.deepEqual(preview.times, { ok: 2, assumed: 1, needs_review: 2, unread: 0 });
  const r = await call('POST', `/api/events/${ev}/import`, { rows, status: 'approved', dryRun: false, tz: 'UTC' });
  assert.equal(r.code, 200);
  assert.ok(r.batch);
  const ion = await byEmail('ion@example.test'), dan = await byEmail('dan@example.test'), leo = await byEmail('leo@example.test');
  assert.deepEqual(ion.availSlots, [{ start: at(SAT, 8), end: at(SAT, 12) }, { start: at(SUN, 8), end: at(SUN, 12) }]);
  assert.equal(ion.availStatus, 'ok');
  assert.equal(ion.importBatch, r.batch);
  // Needs a look: their words stay and the app asks before scheduling them, as before.
  assert.deepEqual(dan.availSlots, []);
  assert.equal(dan.availStatus, 'needs_review');
  assert.equal(unclear(dan), true);
  assert.equal(leo.availStatus, '');
});

test('slots decide who is free: the gap between two slots is not available', async () => {
  const st = await state(), now = Date.now(), check = mail => checkAssign(st, st.people.find(p => p.email === mail), satShift, now).warnings;
  assert.deepEqual(check('ana@example.test'), []);
  assert.match(check('ion@example.test')[0], /not available/);
  assert.match(check('eva@example.test')[0], /not available/, 'from 2 pm does not cover 12–16');
  assert.match(check('dan@example.test')[0], /wrote “depinde”/);
});

test('times set by hand replace the slots that were read', async () => {
  const ion = await byEmail('ion@example.test');
  assert.equal((await call('PATCH', `/api/people/${ion.id}`, { name: ion.name, email: ion.email, availStart: at(SAT, 10), availEnd: at(SAT, 18) })).code, 200);
  const after = await byEmail('ion@example.test');
  assert.deepEqual(after.availSlots, []);
  assert.equal(after.availStart, at(SAT, 10));
  const st = await state();
  assert.deepEqual(checkAssign(st, after, satShift, Date.now()).warnings, []);
});

test('the personal link shows what was understood; the volunteer corrects it and agrees, without an account', async () => {
  const eva = await byEmail('eva@example.test'), page = await call('GET', `/api/public/pass/${eva.token}`, null, true);
  assert.equal(page.imported.confirmed, false);
  assert.equal(page.imported.text, 'from 2 pm');
  assert.equal(page.imported.slots.length, 2);
  const confirm = b => call('POST', `/api/public/pass/${eva.token}/confirm`, b, true);
  assert.equal((await confirm({ slots: [{ start: at(SAT, 12), end: at(SAT, 18) }] })).code, 400, 'has to agree');
  assert.equal((await confirm({ agree: true, slots: [] })).code, 400);
  assert.equal((await confirm({ agree: true, slots: [{ start: at(SAT, 16), end: at(SAT, 12) }] })).code, 400);
  // Outside the event is cut off, touching times are joined.
  assert.equal((await confirm({ agree: true, phone: '+373 69 000 003', slots: [{ start: at(SAT, 12), end: at(SAT, 15) }, { start: at(SAT, 15), end: at(SAT, 18) }, { start: at(SUN, 20), end: at(SUN, 23) }] })).code, 200);
  const after = await byEmail('eva@example.test');
  assert.deepEqual(after.availSlots, [{ start: at(SAT, 12), end: at(SAT, 18) }, { start: at(SUN, 20), end: at(SUN, 22) }]);
  assert.equal(after.availStatus, 'confirmed');
  assert.equal(after.phone, '+373 69 000 003');
  assert.ok(after.confirmedAt);
  assert.equal((await call('GET', `/api/public/pass/${eva.token}`, null, true)).imported.confirmed, true);
  // People who applied themselves have nothing to confirm.
  const self = (await call('POST', `/api/events/${ev}/people`, { name: 'Self', email: 'self@example.test' })).id;
  const token = (await state()).people.find(p => p.id === self).token;
  assert.equal((await call('GET', `/api/public/pass/${token}`, null, true)).imported, undefined);
  assert.equal((await call('POST', `/api/public/pass/${token}/confirm`, { agree: true, slots: [{ start: at(SAT, 12), end: at(SAT, 13) }] }, true)).code, 404);
});

test('someone who does not want to take part can say so from the link', async () => {
  const mia = await byEmail('mia@example.test');
  assert.equal((await call('POST', `/api/public/pass/${mia.token}/optout`, {}, true)).code, 200);
  assert.equal((await byEmail('mia@example.test')).status, 'declined');
  assert.equal((await call('POST', `/api/public/pass/${mia.token}/optout`, {}, true)).code, 409);
  assert.equal((await call('POST', `/api/public/pass/${mia.token}/confirm`, { agree: true, slots: [{ start: at(SAT, 12), end: at(SAT, 13) }] }, true)).code, 409);
});

test('undo removes the import, except people with shifts or who confirmed', async () => {
  const st = await state(), batch = st.people.find(p => p.email === 'ana@example.test').importBatch, ana = st.people.find(p => p.email === 'ana@example.test');
  assert.equal((await call('POST', `/api/shifts/${satShift.id}/assign`, { personId: ana.id })).code, 200);
  const r = await call('POST', `/api/events/${ev}/import/undo`, { batch });
  assert.deepEqual([r.removed, r.kept], [4, 2]);
  const left = (await state()).people.map(p => p.email).sort();
  assert.deepEqual(left, ['ana@example.test', 'eva@example.test', 'self@example.test']);
  assert.equal((await call('POST', `/api/events/${ev}/import/undo`, { batch: 'nope' })).code, 404);
});

test('notes for the AI and the question are used, and the import keeps the reading the organizer saw', async () => {
  const texts = ['depinde'], question = 'Când poți veni?', read = () => call('POST', `/api/events/${ev}/availability`, { texts, question, tz: 'UTC' });
  assert.equal((await call('POST', `/api/events/${ev}/ai-notes`, { notes: 'x' }, true)).code, 401);
  assert.equal((await call('POST', `/api/events/${ev}/ai-notes`, { notes: 'x'.repeat(1501) })).code, 400);
  assert.equal((await call('POST', `/api/events/${ev}/ai-notes`, { notes: ' "Depinde" means all Saturday. ' })).code, 200);
  assert.equal((await state()).event.aiNotes, '"Depinde" means all Saturday.');
  const old = answers.depinde;
  answers.depinde = { status: 'ok', note: '', slots: [{ day: SAT, start: 8, end: 22 }] };
  const n = asked.length, r = await read();
  answers.depinde = old;
  assert.equal(asked.length, n + 1, 'new notes: read again');
  assert.deepEqual([seen.question, seen.notes, seen.shifts], [question, '"Depinde" means all Saturday.', [`Saturday ${SAT}: 12:00–16:00`]]);
  assert.equal(r.results[0].status, 'ok');
  await read();
  assert.equal(asked.length, n + 1, 'same notes: kept');
  // Someone changes the notes before the import is confirmed.
  await call('POST', `/api/events/${ev}/ai-notes`, { notes: '' });
  const send = extra => call('POST', `/api/events/${ev}/import`, { rows: [{ line: 2, name: 'Nou', email: 'nou@example.test', availability: 'depinde' }], status: 'pending', dryRun: true, tz: 'UTC', question, ...extra });
  assert.equal((await send({ reading: r.reading })).times.ok, 1);
  assert.equal((await send({})).times.unread, 1);
});

test('rules read first: the AI is not asked about what they are sure of, but is when the question is turned around', async () => {
  const read = (text, question) => call('POST', `/api/events/${ev}/availability`, { texts: [text], question, tz: 'UTC' });
  let n = asked.length;
  const r = (await read('duminică după 18', 'Când poți veni?')).results[0];
  assert.deepEqual([r.status, r.slots], ['ok', [{ start: at(SUN, 18), end: at(SUN, 22) }]]);
  assert.equal(asked.length, n);
  answers['duminică'] = { status: 'ok', note: '', slots: [{ day: SAT, start: 8, end: 22 }] };
  assert.equal((await read('duminică', 'Când NU poți veni?')).results[0].slots[0].start, at(SAT, 8));
  assert.equal(asked.length, n + 1);
});

test('columns: the AI gets the names of the columns, never a person, and odd answers are dropped', async () => {
  const ask = headers => call('POST', `/api/events/${ev}/columns`, { headers });
  columns = { columns: [{ index: 0, field: 'name' }, { index: 1, field: 'name' }, { index: 2, field: 'password' }, { index: 9, field: 'email' }, { index: 3, field: 'email' }] };
  assert.deepEqual((await ask(['Wer?', 'B', 'C', 'Kontakt'])).fields, ['name', '', '', 'email']);
  assert.ok(columnsAsked.user.includes('Kontakt'));
  columnsAsked = null;
  assert.deepEqual((await ask(['Ana Pop', 'ana@example.test'])).fields, ['', '']);
  assert.equal(columnsAsked, null, 'a first row with a person is not sent');
  assert.equal((await ask([])).code, 400);
  assert.equal((await call('POST', `/api/events/${ev}/columns`, { headers: ['x'] }, true)).code, 401);
});

test('duplicates are merged, also with people already in the event, and suggestions wait for the organizer', async () => {
  const list = [
    { line: 2, name: 'Vera Munteanu', email: 'vera@example.test', phone: '069 111 222', availability: 'duminică' },
    { line: 3, name: 'Munteanu Vera', email: 'vera.m@example.test', phone: '+373 69 111 222' },
    { line: 4, name: 'Radu Munteanu', email: 'radu@example.test', phone: '069111222' },
    { line: 5, name: 'Oleg Lungu', email: 'oleg@gmail' }, { line: 6, name: 'Ana Pop', email: 'ana.new@example.test', phone: '069000001' }];
  const send = (fixes, dryRun = true) => call('POST', `/api/events/${ev}/import`, { rows: list, status: 'pending', dryRun, tz: 'UTC', fixes });
  const a = await send();
  assert.deepEqual([a.added, a.merged.map(m => m.line), a.skipped.map(s => s.line), a.check.map(c => c.kind)], [2, [2], [5, 6], ['email', 'same']]);
  assert.equal(a.already, 1, 'the row without a valid email is skipped for another reason');
  assert.match(a.skipped[1].reason, /same phone number, as ana@example\.test/);
  const b = await send({ emails: { 5: 'oleg@gmail.com' }, same: [a.check[1].pair] });
  assert.deepEqual([b.added, b.noPhone, b.check.every(c => c.done)], [2, 1, true]);
  for (const odd of ['x', { emails: 'x', same: 'x' }, { emails: { 5: { a: 1 } }, same: [1] }]) assert.equal((await send(odd)).added, 2);
  assert.equal((await send({ emails: { 5: 'oleg@gmail.com' } }, false)).added, 3);
  const vera = await byEmail('vera.m@example.test');
  assert.match(vera.notes, /Other email: vera@example\.test/);
  assert.equal(vera.availText, 'duminică');
});

test('a long answer is read and imported; only a far too long one is refused', async () => {
  answers['x'.repeat(900)] = answers.depinde;
  assert.equal((await call('POST', `/api/events/${ev}/availability`, { texts: ['x'.repeat(900)], tz: 'UTC' })).code, 200);
  assert.equal((await call('POST', `/api/events/${ev}/availability`, { texts: ['x'.repeat(1001)], tz: 'UTC' })).code, 400);
});

test('without an API key the rules still read what they can, and the rest stays in their own words', async () => {
  const plain = createApp(db, { readAvailability: null });
  await new Promise(r => plain.listen(0, '127.0.0.1', r));
  try {
    const r = await fetch(`http://127.0.0.1:${plain.address().port}/api/events/${ev}/availability`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ texts: ['oricând', 'luni sau marți', 'duminică 2-6'], tz: 'UTC' }) });
    const d = await r.json();
    assert.equal(d.reader, false);
    assert.match(d.why, /no API key/);
    assert.deepEqual(d.results.map(r => r.status), ['ok', '', 'assumed']);
    assert.ok(d.reading);
    const c = await fetch(`http://127.0.0.1:${plain.address().port}/api/events/${ev}/columns`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ headers: ['Wer?'] }) });
    assert.deepEqual((await c.json()).fields, ['']);
  } finally { plain.closeAllConnections(); plain.close(); }
});
