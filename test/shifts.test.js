// Importing a list of shifts, and cleaning up imported volunteers.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.js';
import { createApp } from '../server.js';
import { parseCsv } from '../shared/csv.js';
import { guessShiftFields, shiftsComplete, toShifts, fitEvent, hourOf, daysOf } from '../shared/shifts.js';

const t = (d, h, m = 0) => new Date(2027, 4, d, h, m).getTime(), event = { start: t(15, 8), end: t(16, 22) }; // Saturday and Sunday
const read = (csv, use, ev = event) => { const [h, ...rows] = parseCsv(csv); return toShifts(rows, guessShiftFields(h.cells), ev, use); };
const TURE = 'ID,Zi,Început,Sfârșit,Post,Minim,Maxim\nT01,Sâmbătă,08:00,12:00,Înregistrare,6,10\nT02,Duminică,16:00,20:00,Demontare,6,10';

test('columns in three languages', () => {
  assert.deepEqual(guessShiftFields(['ID', 'Zi', 'Început', 'Sfârșit', 'Post', 'Minim', 'Maxim']), ['', 'day', 'start', 'end', 'post', 'min', 'max']);
  assert.deepEqual(guessShiftFields(['Date', 'Start time', 'End time', 'Role', 'People needed']), ['day', 'start', 'end', 'post', 'min']);
  assert.deepEqual(guessShiftFields(['День', 'Начало', 'Конец', 'Пост', 'Количество']), ['day', 'start', 'end', 'post', 'min']);
  assert.ok(shiftsComplete(guessShiftFields(['Zi', 'Interval orar', 'Post'])));
  assert.ok(!shiftsComplete(guessShiftFields(['Nume complet', 'Email', 'Telefon', 'Post preferat'])));
});
test('hours and days', () => {
  for (const [s, h] of [['08:00', 8], ['8.30', 8.5], ['8', 8], ['2 pm', 14], ['12 am', 0], ['24:00', 24], ['20h', 20], ['08:00:00', 8], ['25', null], ['8:75', null], ['', null], ['seara', null]]) assert.equal(hourOf(s), h, s);
  assert.deepEqual(daysOf(event), ['2027-05-15', '2027-05-16']);
  assert.deepEqual(daysOf({ start: t(15, 8), end: t(16, 0) }), ['2027-05-15'], 'an event until midnight has one day');
});
test('rows become shifts, with the minimum or the maximum', () => {
  assert.deepEqual(read(TURE).ready, [{ line: 2, post: 'Înregistrare', start: t(15, 8), end: t(15, 12), needed: 6 }, { line: 3, post: 'Demontare', start: t(16, 16), end: t(16, 20), needed: 6 }]);
  assert.deepEqual(read(TURE, 'max').ready.map(s => s.needed), [10, 10]);
  const r = read('Zi,Interval,Post,Persoane\n15.05.2027,8-12,A,2\nSâmbătă și duminică,20:00 - 02:00,B,\nSunday,2 pm - 6 pm,C,3');
  assert.deepEqual(r.ready.map(s => [s.post, s.start, s.end, s.needed]), [['A', t(15, 8), t(15, 12), 2], ['B', t(15, 20), t(16, 2), 1], ['B', t(16, 20), t(17, 2), 1], ['C', t(16, 14), t(16, 18), 3]]);
});
test('what is not clear is skipped with a reason, never guessed', () => {
  const r = read('Zi,Start,End,Post,Minim\nVineri,8,12,A,1\nSâmbătă,8,,A,1\nSâmbătă,8,12,,1\nSâmbătă,8,12,A,multe\ncândva,8,12,A,1\n,8,12,A,1\nSâmbătă,8,12,A,0');
  assert.equal(r.ready.length, 0);
  assert.deepEqual(r.skipped.map(s => s.line), [2, 3, 4, 5, 6, 7, 8]);
  assert.match(r.skipped[0].reason, /Vineri is not a day/);
  assert.match(read('Zi,Start,End,Post\nSâmbătă,8,12,A', 'min', { start: t(15, 8), end: t(23, 20) }).skipped[0].reason, /more than once/);
  assert.equal(read('Start,End,Post\n10,12,A', 'min', { start: t(15, 8), end: t(15, 20) }).ready.length, 1, 'one day needs no day column');
});

test('an event on other days: it moves when nothing is planned, else it grows by as few days as possible', () => {
  const fit = (csv, ev, canMove = true) => { const [h, ...rows] = parseCsv(csv), f = fitEvent(rows, guessShiftFields(h.cells), ev, canMove); return f && [f.start, f.end, f.move]; };
  const days = (...list) => `Zi,Start,End,Post\n${list.map(d => `${d},8,12,A`).join('\n')}`, SS = days('Sâmbătă', 'Duminică');
  assert.equal(fit(SS, event), null, 'nothing to change');
  assert.deepEqual(fit(SS, { start: t(10, 9), end: t(10, 18) }), [t(15, 9), t(16, 18), true], 'Monday: to the next weekend');
  assert.deepEqual(fit(SS, { start: t(10, 9), end: t(10, 18) }, false), [t(8, 9), t(10, 18), false], 'two days back is shorter than six ahead');
  assert.deepEqual(fit(SS, { start: t(16, 9), end: t(16, 18) }), [t(15, 9), t(16, 18), false], 'Sunday only: the day before is added');
  assert.deepEqual(fit(SS, { start: t(14, 9), end: t(14, 18) }, false), [t(14, 9), t(16, 18), false]);
  assert.deepEqual(fit(SS, { start: t(10, 13), end: t(11, 1) }), [t(15, 13), t(16, 1), true], 'an end after midnight stays so');
  assert.deepEqual(fit(days('22.05.2027'), event), [t(22, 8), t(22, 22), true]);
  assert.equal(fit(days('cândva', 'every day'), event), null);
});

let base, server, db, cookie = '', ev;
async function call(method, path, body) {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
  const c = r.headers.get('set-cookie');
  if (c) cookie = c.split(';')[0];
  return { ...(await r.json()), code: r.status };
}
before(async () => {
  db = openDb(':memory:');
  server = createApp(db, { readAvailability: null });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  await call('POST', '/api/setup', { name: 'Olga', email: 'o@example.test', password: 'test-only-pass' });
  ev = (await call('POST', '/api/events', { name: 'Fair', ...event })).id;
  await call('POST', `/api/events/${ev}/posts`, { name: 'Inregistrare' });
});
after(() => { server.closeAllConnections(); server.close(); db.close(); });
const state = () => call('GET', `/api/events/${ev}/state`), send = (rows, more) => call('POST', `/api/events/${ev}/shifts/import`, { rows, ...more });
const approved = async name => (await call('POST', `/api/events/${ev}/people`, { name, email: `${name}@example.test` })).id;

test('import: existing posts are used, new ones made, nothing twice, and it can be undone', async () => {
  const rows = read(TURE).ready, dry = await send(rows);
  assert.deepEqual([dry.added, dry.newPosts], [2, ['Demontare']]);
  assert.equal((await state()).shifts.length, 0, 'a check saves nothing');
  const done = await send([...rows, rows[0]], { dryRun: false });
  assert.deepEqual([done.added, done.skipped.length], [2, 1]);
  assert.equal((await state()).posts.length, 2);
  const again = await send(rows);
  assert.deepEqual([again.added, again.already], [0, 2]);
  assert.equal((await send(rows, { dryRun: false })).code, 409);
  const a = await call('POST', `/api/shifts/${done.ids[0]}/assign`, { personId: await approved('ana'), confirm: true });
  assert.equal(a.code, 200, a.error);
  const undo = await call('POST', `/api/events/${ev}/shifts/import/undo`, { ids: done.ids, postIds: done.postIds });
  assert.deepEqual([undo.removed, undo.kept], [1, 1]);
  assert.equal((await state()).posts.length, 1, 'the empty new post goes too');
});
test('shifts outside the event wait until the organizer makes it longer; bad input is refused', async () => {
  const late = [{ line: 2, post: 'Night', start: t(16, 21), end: t(16, 23), needed: 2 }], a = await send(late);
  assert.deepEqual([a.added, a.outside, a.to], [0, 1, t(16, 23)]);
  assert.equal((await send(late, { dryRun: false, extend: true })).added, 1);
  assert.equal((await state()).event.end, t(16, 23));
  for (const bad of [null, { post: 'A', start: 5, end: 1, needed: 1 }, { post: 'A', start: t(15, 9), end: t(15, 10), needed: '2' }, { post: 'A', start: t(25, 9), end: t(25, 10), needed: 1 }]) assert.equal((await send([bad], { extend: true })).added, 0);
  assert.equal((await send([])).code, 400);
});
test('new dates for the event are saved only with the shifts, and never leave planned shifts outside', async () => {
  const id = (await call('POST', '/api/events', { name: 'Monday', start: t(10, 9), end: t(10, 18) })).id, rows = read(TURE).ready, times = { start: t(15, 8), end: t(16, 22) };
  const post = more => call('POST', `/api/events/${id}/shifts/import`, { rows, ...more }), ev2 = async () => (await call('GET', `/api/events/${id}/state`)).event;
  assert.equal((await post()).added, 0);
  assert.equal((await post({ times })).added, 2);
  assert.equal((await ev2()).start, t(10, 9), 'a check changes nothing');
  assert.equal((await post({ times, dryRun: false })).added, 2);
  assert.deepEqual([(await ev2()).start, (await ev2()).end], [t(15, 8), t(16, 22)]);
  assert.equal((await post({ times: { start: t(20, 8), end: t(21, 8) } })).code, 400);
  assert.equal((await post({ times: 'x' })).code, 400);
});
test('cleaning up imports keeps people with a login, with shifts, confirmed or added by hand', async () => {
  const rows = ['plain', 'login', 'busy', 'confirmed'].map((n, i) => ({ line: i + 2, name: `Imported ${n}`, email: `${n}@example.test` }));
  await call('POST', `/api/events/${ev}/import`, { rows, status: 'approved', dryRun: false, tz: 'UTC' });
  const st = await state(), by = n => st.people.find(p => p.email === `${n}@example.test`), clear = count => call('POST', `/api/events/${ev}/import/clear`, { count });
  db.run("UPDATE people SET pass = 'x' WHERE id = ?", by('login').id);
  db.run('UPDATE people SET confirmed_at = 1 WHERE id = ?', by('confirmed').id);
  const a = await call('POST', `/api/shifts/${st.shifts.at(-1).id}/assign`, { personId: by('busy').id, confirm: true });
  assert.equal(a.code, 200, a.error);
  assert.equal((await clear(4)).code, 409, 'only the number the organizer saw');
  assert.equal((await clear(1)).removed, 1);
  assert.deepEqual((await state()).people.map(p => p.email).sort(), ['ana', 'busy', 'confirmed', 'login'].map(n => `${n}@example.test`));
});
