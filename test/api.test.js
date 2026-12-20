import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@libsql/client';
import { openDb } from '../db.js';
import { openShared } from '../cloud.js';
import { createApp } from '../server.js';
import { HOUR, MIN } from '../shared/rules.js';

let base, server, db, cookie = '', ev, post, shift, seq = 0;
const now = Date.now();
async function call(method, path, body, anon = false) {
  const r = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(anon ? {} : { cookie }) },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  const c = r.headers.get('set-cookie');
  if (c && !anon) cookie = c.split(';')[0];
  const d = await r.json();
  return Array.isArray(d) ? { code: r.status, list: d } : { ...d, code: r.status };
}
const state = () => call('GET', `/api/events/${ev}/state`);
const add = async (x = {}) => (await call('POST', `/api/events/${ev}/people`, { name: `Person ${++seq}`, email: `p${seq}@example.test`, ...x })).id;
const mkShift = async (start, end, needed) => {
  assert.equal((await call('POST', `/api/posts/${post}/shifts`, { start, end, needed })).code, 200);
  return Math.max(...(await state()).shifts.map(s => s.id));
};
const assign = (s, personId, x) => call('POST', `/api/shifts/${s}/assign`, { personId, ...x });

before(async () => {
  // test/cloud.test.js runs this whole file on the online kind of database.
  db = process.env.TEST_SHARED ? await openShared(createClient({ url: process.env.TEST_SHARED })) : openDb(':memory:');
  server = createApp(db);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await call('GET', '/api/me')).needsSetup, true);
  assert.equal((await call('POST', '/api/setup', { name: 'Olga', email: 'o@example.test', password: 'test-only-pass' })).code, 200);
  ev = (await call('POST', '/api/events', { name: 'Fair', start: now - 5 * HOUR, end: now + 48 * HOUR })).id;
  post = (await call('POST', `/api/events/${ev}/posts`, { name: 'Gate' })).id;
  shift = await mkShift(now - 30 * MIN, now + 3 * HOUR, 2);
});
after(() => { server.closeAllConnections(); server.close(); db.close(); });

test('everything but the public pages needs a session; setup only works once', async () => {
  for (const p of ['/api/events', `/api/events/${ev}/state`, '/api/team', `/api/events/${ev}/stream`]) {
    assert.equal((await call('GET', p, null, true)).code, 401, p);
  }
  assert.equal((await call('POST', '/api/setup', { name: 'X', email: 'x@example.test', password: 'test-only-pass' }, true)).code, 403);
  assert.equal((await call('POST', '/api/login', { email: 'o@example.test', password: 'wrong' }, true)).code, 401);
  assert.equal((await call('POST', '/api/login', { email: 'o@example.test', password: 'test-only-pass' }, true)).code, 200);
});
test('non-JSON writes are refused', async () => {
  const r = await fetch(`${base}/api/events`, { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(r.status, 415);
});
test('static files cannot escape the public folders', async () => {
  for (const p of ['/..%2fserver.js', '/shared/..%2fdb.js', '/%2e%2e%2fpackage.json', '/..%5cserver.js', '/shared/..%5cdb.js']) {
    const r = await fetch(base + p), t = await r.text();
    assert.ok(!t.includes('node:') && !t.includes('"dependencies"'), p);
  }
});
test('apply, approve, schedule, pass, cancel', async () => {
  const { slug } = (await state()).event;
  const a = await call('POST', `/api/public/apply/${slug}`, { name: 'Ana', email: 'ANA@example.test', preferredPostId: post }, true);
  assert.equal(a.code, 200);
  assert.equal((await call('POST', `/api/public/apply/${slug}`, { name: 'Ana', email: 'ana@example.test' }, true)).code, 409);
  const ana = (await state()).people.find(p => p.name === 'Ana');
  const s = await mkShift(now + 10 * HOUR, now + 12 * HOUR, 1);
  assert.equal((await assign(s, ana.id)).code, 409, 'pending people cannot be scheduled');
  await call('POST', `/api/events/${ev}/review`, { ids: [ana.id], status: 'approved' });
  assert.equal((await assign(s, ana.id)).code, 200);
  const pass = await call('GET', `/api/public/pass/${a.token}`, null, true);
  assert.equal(pass.shifts.length, 1);
  assert.equal(pass.email, undefined);
  assert.equal((await call('POST', `/api/public/pass/${a.token}/cancel`, { id: pass.shifts[0].id }, true)).code, 200);
  assert.ok(!(await state()).assignments.some(x => x.personId === ana.id));
  await call('PATCH', `/api/events/${ev}`, { applyOpen: false });
  assert.equal((await call('POST', `/api/public/apply/${slug}`, { name: 'B', email: 'b@example.test' }, true)).code, 403);
});
test('a pass cannot cancel somebody else', async () => {
  const p = await add(), q = await add(), s = await mkShift(now + 20 * HOUR, now + 21 * HOUR, 1);
  const { id } = await assign(s, p);
  const tok = (await state()).people.find(x => x.id === q).token;
  assert.equal((await call('POST', `/api/public/pass/${tok}/cancel`, { id }, true)).code, 404);
});
test('conflicts are refused and warnings need confirmation', async () => {
  const p = await add({ availStart: now, availEnd: now + 31 * HOUR });
  const a = await mkShift(now + 30 * HOUR, now + 32 * HOUR, 1), b = await mkShift(now + 31 * HOUR, now + 33 * HOUR, 1);
  const w = await assign(a, p);
  assert.equal(w.code, 409);
  assert.equal(w.confirm, true);
  assert.equal((await assign(a, p, { force: true })).code, 200);
  const c = await assign(b, p, { force: true });
  assert.equal(c.code, 409);
  assert.equal(c.confirm, undefined);
  assert.equal((await assign(a, await add())).code, 409, 'full');
  const later = await mkShift(now + 33 * HOUR, now + 34 * HOUR, 1), q = await add();
  assert.equal((await assign(b, q)).code, 200);
  assert.equal((await assign(later, q)).code, 200);
  assert.equal((await call('PATCH', `/api/shifts/${later}`, { start: now + 32 * HOUR, end: now + 34 * HOUR, needed: 1 })).code, 409);
});
test('moving frees the old spot', async () => {
  const p = await add(), a = await mkShift(now + 22 * HOUR, now + 24 * HOUR, 1), b = await mkShift(now + 23 * HOUR, now + 25 * HOUR, 1);
  const { id } = await assign(a, p);
  assert.equal((await assign(b, p, { moveId: id })).code, 200);
  const mine = (await state()).assignments.filter(x => x.personId === p);
  assert.deepEqual(mine.map(x => x.shiftId), [b]);
});
test('double bookings are caught across events', async () => {
  const p = await add(), s = await mkShift(now + 40 * HOUR, now + 41 * HOUR, 1);
  await assign(s, p);
  const mail = (await state()).people.find(x => x.id === p).email;
  const e2 = (await call('POST', '/api/events', { name: 'Other', start: now, end: now + 48 * HOUR })).id;
  const p2 = (await call('POST', `/api/events/${e2}/posts`, { name: 'Door' })).id;
  await call('POST', `/api/posts/${p2}/shifts`, { start: now + 40 * HOUR, end: now + 42 * HOUR, needed: 1 });
  const who = (await call('POST', `/api/events/${e2}/people`, { name: 'Same', email: mail })).id;
  const st = await call('GET', `/api/events/${e2}/state`);
  assert.equal((await assign(st.shifts[0].id, who)).code, 409);
});
test('attendance, live replacement and history', async () => {
  const p = await add({ name: 'Late Leo' }), q = await add(), r = await add({ name: 'Rita' });
  const a = (await assign(shift, p)).id, b = (await assign(shift, q)).id;
  const att = (id, action) => call('POST', `/api/assignments/${id}/attendance`, { action });
  assert.equal((await att(b, 'in')).code, 200);
  assert.equal((await att(b, 'in')).code, 409);
  assert.equal((await call('DELETE', `/api/assignments/${b}`)).code, 409);
  // Replacing is not the same as saying they did not come: the organizer says why. Leo was put on just now, so he
  // is not late, and nobody can say yet that he did not come.
  assert.equal((await assign(shift, r, { replaceId: a })).code, 400);
  assert.equal((await assign(shift, r, { replaceId: a, reason: 'noshow' })).code, 409);
  assert.equal((await assign(shift, r, { replaceId: a, reason: 'cant', note: 'ill' })).code, 200);
  const leo = (await state()).assignments.find(x => x.id === a);
  assert.equal(leo.noShow, true, 'his spot is free');
  assert.ok(leo.urgentAt, 'and the absence is excused, so it is not counted as a missed shift');
  assert.equal(leo.urgentReason, 'ill');
  assert.equal((await att(b, 'out')).code, 200);
  assert.equal((await att(b, 'undo')).code, 200);
  const h = (await call('GET', `/api/events/${ev}/activity?q=Rita&post=${post}`)).list;
  assert.match(h[0].text, /^replaced Late Leo, who cannot come \(ill\), with Rita at Gate/);
  assert.equal(h[0].actor, 'Olga');
});
test('a change of plans before the shift just frees the spot, and leaves no mark', async () => {
  const later = await mkShift(now + 20 * HOUR, now + 22 * HOUR, 1), p = await add({ name: 'Moved Mo' }), q = await add({ name: 'New Nia' });
  const a = (await assign(later, p)).id;
  assert.equal((await assign(later, q, { replaceId: a, reason: 'noshow' })).code, 409, 'the shift has not even started');
  assert.equal((await assign(later, q, { replaceId: a, reason: 'plan', note: 'needed at the bar' })).code, 200);
  const st = await state();
  assert.equal(st.assignments.some(x => x.personId === p), false, 'Mo has no record on it at all');
  assert.deepEqual(st.assignments.filter(x => x.shiftId === later).map(x => x.personId), [q]);
  const h = (await call('GET', `/api/events/${ev}/activity?q=Nia`)).list;
  assert.match(h[0].text, /^replaced Moved Mo, because of a change of plans \(needed at the bar\), with New Nia/);
});
test('fill uses free people and shifts can be split', async () => {
  const before = (await state()).shifts.length;
  const made = await call('POST', `/api/posts/${post}/shifts`, { start: now + 42 * HOUR, end: now + 47 * HOUR, needed: 2, splitHours: 2 });
  assert.equal(made.created, 3);
  await add(); await add();
  const st = await state();
  assert.equal(st.shifts.length, before + 3);
  const f = await call('POST', `/api/shifts/${st.shifts.at(-1).id}/fill`);
  assert.equal(f.added, 2);
  assert.equal(f.open, 0);
});
test('shifts stay inside the event', async () => {
  assert.equal((await call('POST', `/api/posts/${post}/shifts`, { start: now, end: now + 99 * HOUR, needed: 1 })).code, 400);
  assert.equal((await call('PATCH', `/api/events/${ev}`, { name: 'Fair', start: now, end: now + HOUR })).code, 409);
});
test('the audit trail cannot be rewritten', () => {
  assert.throws(() => db.run('DELETE FROM activity'), /append-only/);
  assert.throws(() => db.run("UPDATE activity SET text = 'x'"), /append-only/);
});
test('import previews, skips bad rows and keeps availability wording', async () => {
  const rows = [
    { line: 2, name: 'Old Entry', email: 'imp1@example.test' }, { line: 3, name: 'No Mail', email: '' },
    { line: 4, name: 'Știrbu Test', email: 'IMP1@example.test', post: 'gate', availability: 'sâmbătă 8-12' },
    { line: 5, name: 'Other Test', email: 'imp2@example.test', post: 'Nowhere' }];
  const go = dryRun => call('POST', `/api/events/${ev}/import`, { rows, status: 'approved', dryRun });
  const n = (await state()).people.length, dry = await go(true);
  assert.equal(dry.added, 2);
  assert.deepEqual(dry.skipped.map(s => s.line), [2, 3]);
  assert.deepEqual(dry.unknownPosts, ['Nowhere']);
  assert.equal((await state()).people.length, n, 'a preview saves nothing');
  assert.equal((await go(false)).added, 2);
  const p = (await state()).people.find(x => x.email === 'imp1@example.test');
  assert.equal(p.name, 'Știrbu Test');
  assert.equal(p.preferredPostId, post);
  const s = await mkShift(now + 26 * HOUR, now + 27 * HOUR, 1), r = await assign(s, p.id);
  assert.equal(r.confirm, true);
  assert.match(r.error, /sâmbătă 8-12/);
  const again = await go(false);
  assert.equal(again.code, 409, 'importing the same file twice adds nobody');
});

test('volunteers choose shifts, find a replacement and stay within their rights', async () => {
  const e2 = (await call('POST', '/api/events', { name: 'Picnic', start: now, end: now + 48 * HOUR, info: 'Bring water' })).id;
  const st = () => call('GET', `/api/events/${e2}/state`);
  const p2 = (await call('POST', `/api/events/${e2}/posts`, { name: 'Grill', notes: 'Aprons inside' })).id;
  for (const h of [10, 12]) await call('POST', `/api/posts/${p2}/shifts`, { start: now + h * HOUR, end: now + (h + 4) * HOUR, needed: 1 });
  const [s1, s2] = (await st()).shifts.map(s => s.id), { slug } = (await st()).event;
  const join = async (name, password) => {
    const x = await call('POST', `/api/public/apply/${slug}`, { name, email: `${name.split(' ')[0].toLowerCase()}@picnic.test`, phone: '555-0199', password }, true);
    return { t: x.token, code: x.code, do: (path, b) => call('POST', `/api/public/pass/${x.token}/${path}`, b, true), see: () => call('GET', `/api/public/pass/${x.token}`, null, true) };
  };
  assert.equal((await join('Weak One', 'short')).code, 400);
  const ana = await join('Ana Pop', 'volunteer-test'), bo = await join('Bo Lind');

  // Waiting for approval: nothing about the event's people or shifts, and nothing to take.
  assert.deepEqual((await ana.see()).calendar, []);
  assert.equal((await ana.do('take', { shiftId: s1 })).code, 403);
  await call('POST', `/api/events/${e2}/review`, { ids: (await st()).people.map(p => p.id), status: 'approved' });

  assert.equal((await ana.do('take', { shiftId: s1 })).code, 200);
  assert.equal((await ana.do('take', { shiftId: s1 })).code, 409);              // already on it
  assert.equal((await ana.do('take', { shiftId: s2 })).code, 409);              // overlaps
  assert.equal((await ana.do('take', { shiftId: shift })).code, 409);           // another event's shift
  const seen = await bo.see(), raw = JSON.stringify(seen);
  assert.equal(seen.event.info, 'Bring water');
  assert.equal(seen.calendar[0].team[0].name, 'Ana P.');
  for (const secret of ['Pop', 'ana@picnic.test', '555-0199', ana.t]) assert.ok(!raw.includes(secret), secret);
  assert.equal((await bo.do('take', { shiftId: s1 })).error, 'This shift is full');

  // Replacement: only once asked for, only by the owner, and only one person gets it.
  const a = (await st()).assignments[0].id;
  assert.equal((await bo.do('take', { takeOver: a })).code, 409);
  assert.equal((await bo.do('cover', { id: a, want: true })).code, 404);
  assert.equal((await ana.do('cover', { id: a, want: true })).code, 200);
  assert.equal((await st()).assignments[0].wantsCover, true);
  assert.equal((await bo.do('take', { takeOver: a })).code, 200);
  assert.equal((await bo.do('take', { takeOver: a })).code, 409);
  assert.equal((await ana.see()).shifts.length, 0);
  assert.match((await call('GET', `/api/events/${e2}/activity`)).list[0].text, /took over from Ana Pop at Grill/);

  // Organizers can switch self-service off.
  const ev2 = (await st()).event;
  await call('PATCH', `/api/events/${e2}`, { ...ev2, selfSignup: false });
  assert.equal((await st()).event.info, 'Bring water');
  assert.equal((await ana.do('take', { shiftId: s2 })).code, 403);

  // Signing in, changing the password and resetting access.
  const login = password => call('POST', '/api/login', { email: 'ana@picnic.test', password }, true);
  assert.equal((await login('wrong-password')).code, 401);
  assert.equal((await login('volunteer-test')).passes[0].token, ana.t);
  const signIn = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'ana@picnic.test', password: 'volunteer-test' }) });
  assert.equal(signIn.headers.get('set-cookie'), null);
  assert.equal((await signIn.json()).organizer, false);
  assert.equal((await ana.do('password', { password: 'another-test', current: 'nope' })).code, 403);
  assert.equal((await ana.do('password', { password: 'another-test', current: 'volunteer-test' })).code, 200);
  assert.equal((await bo.do('password', { password: 'bo-first-test' })).code, 200);
  const id = (await st()).people.find(p => p.name === 'Ana Pop').id;
  assert.equal((await call('POST', `/api/people/${id}/reset-access`, {}, true)).code, 401);
  assert.equal((await call('POST', `/api/people/${id}/reset-access`)).code, 200);
  assert.equal((await ana.see()).code, 404);
  assert.equal((await login('another-test')).code, 401);
  assert.ok(!JSON.stringify(await st()).includes('"pass"'));
});

test('when something comes up, the spot opens, organizers are alerted first and another volunteer can step in', async () => {
  const e3 = (await call('POST', '/api/events', { name: 'Concert', start: now - 2 * HOUR, end: now + 24 * HOUR })).id;
  const st = () => call('GET', `/api/events/${e3}/state`);
  const p3 = (await call('POST', `/api/events/${e3}/posts`, { name: 'Bar' })).id;
  await call('POST', `/api/posts/${p3}/shifts`, { start: now + HOUR, end: now + 4 * HOUR, needed: 1 });    // starts soon
  await call('POST', `/api/posts/${p3}/shifts`, { start: now - HOUR, end: now + 2 * HOUR, needed: 1 });    // under way
  const [soon, live] = (await st()).shifts.map(s => s.id), { slug } = (await st()).event;
  const join = async name => {
    const x = await call('POST', `/api/public/apply/${slug}`, { name, email: `${name.toLowerCase()}@concert.test` }, true);
    return { do: (path, b) => call('POST', `/api/public/pass/${x.token}/${path}`, b, true), see: () => call('GET', `/api/public/pass/${x.token}`, null, true) };
  };
  const cy = await join('Cy'), di = await join('Di'), ed = await join('Ed');
  await call('POST', `/api/events/${e3}/review`, { ids: (await st()).people.map(p => p.id), status: 'approved' });
  assert.equal((await cy.do('take', { shiftId: soon })).code, 200);
  assert.equal((await di.do('take', { shiftId: live })).code, 200);
  const mine = async v => (await v.see()).shifts[0].id;

  // Close to the start a quiet cancel is refused: it has to be an alert.
  assert.equal((await cy.do('cancel', { id: await mine(cy) })).code, 409);
  assert.equal((await cy.do('urgent', { id: await mine(cy), reason: 'Bored' })).code, 400);
  const cyId = await mine(cy);
  assert.equal((await cy.do('urgent', { id: cyId, reason: 'I am ill', note: 'Fever since this morning' })).code, 200);
  assert.equal((await cy.do('urgent', { id: cyId, reason: 'I am ill' })).code, 409, 'only once');
  assert.equal((await cy.see()).shifts.length, 0, 'it leaves their list');

  // Someone already at work has to leave: they are checked out at once.
  const diA = (await st()).assignments.find(a => a.shiftId === live);
  assert.equal((await call('POST', `/api/assignments/${diA.id}/attendance`, { action: 'in' })).code, 200);
  assert.equal((await di.do('urgent', { id: diA.id, reason: 'Family emergency' })).code, 200);

  const s = await st(), { buildAlerts } = await import('../shared/rules.js'), alerts = buildAlerts(s, Date.now());
  assert.deepEqual(alerts.slice(0, 2).map(a => [a.type, a.when, a.level]), [['urgent', 'now', 'red'], ['urgent', 'next', 'yellow']]);
  assert.ok(!alerts.some(a => a.type === 'gap'), 'the urgent alert stands in for the gap');
  assert.equal(alerts.find(a => a.shiftId === soon).reason, 'I am ill: Fever since this morning');
  assert.ok(alerts.find(a => a.shiftId === live).left);
  assert.equal(s.assignments.find(a => a.id === diA.id).urgentBy, 'Di');

  // Other volunteers see which shifts are urgent, but never why.
  const seen = await ed.see();
  assert.deepEqual(seen.calendar.filter(x => x.urgent).map(x => x.id).sort(), [soon, live].sort());
  assert.ok(!JSON.stringify(seen).includes('Fever'));
  assert.equal((await ed.do('take', { shiftId: soon })).code, 200);
  assert.ok(!buildAlerts(await st(), Date.now()).some(a => a.shiftId === soon), 'filled again, so the alert is gone');
  assert.equal((await ed.see()).calendar.find(x => x.id === soon).urgent, false);

  // Raised by mistake: undo puts the person back and takes the alert away.
  assert.equal((await call('POST', `/api/assignments/${diA.id}/attendance`, { action: 'undo' })).code, 200);
  assert.ok(!buildAlerts(await st(), Date.now()).some(a => a.type === 'urgent'));
});

test('problems on site: volunteers report, organizers take them on and solve them, reporters follow along', async () => {
  const e4 = (await call('POST', '/api/events', { name: 'Market', start: now - HOUR, end: now + 24 * HOUR })).id;
  const st = () => call('GET', `/api/events/${e4}/state`);
  const p4 = (await call('POST', `/api/events/${e4}/posts`, { name: 'Stalls' })).id, { slug } = (await st()).event;
  const join = async name => {
    const x = await call('POST', `/api/public/apply/${slug}`, { name, email: `${name.toLowerCase()}@market.test` }, true);
    return { do: (path, b) => call('POST', `/api/public/pass/${x.token}/${path}`, b, true), see: () => call('GET', `/api/public/pass/${x.token}`, null, true) };
  };
  const fay = await join('Fay'), gil = await join('Gil');
  assert.equal((await fay.do('incidents', { kind: 'safety', text: 'Loose cable' })).code, 403, 'only approved volunteers');
  await call('POST', `/api/events/${e4}/review`, { ids: (await st()).people.map(p => p.id), status: 'approved' });
  assert.equal((await fay.do('incidents', { kind: 'nonsense', text: 'Loose cable' })).code, 400);
  assert.equal((await fay.do('incidents', { kind: 'safety', text: '' })).code, 400);
  assert.equal((await fay.do('incidents', { kind: 'safety', text: 'Loose cable across the path', postId: p4, urgent: true })).code, 200);
  assert.equal((await call('POST', `/api/events/${e4}/incidents`, { kind: 'supplies', text: 'Bin bags almost gone' })).code, 200);

  const { buildAlerts } = await import('../shared/rules.js');
  let alerts = buildAlerts(await st(), Date.now()).filter(a => a.type === 'incident');
  assert.deepEqual(alerts.map(a => [a.level, a.incident.kind]), [['red', 'safety'], ['yellow', 'supplies']], 'urgent first');
  assert.equal(alerts[0].postName, 'Stalls');
  const cable = alerts[0].incident.id;

  // Each volunteer sees only what they reported.
  assert.equal((await fay.see()).reports.length, 1);
  assert.equal((await gil.see()).reports.length, 0);
  assert.equal((await call('POST', `/api/incidents/${cable}`, { action: 'take' })).code, 200);
  assert.deepEqual([(await fay.see()).reports[0].status, (await fay.see()).reports[0].handler], ['handling', 'Olga']);
  assert.equal((await call('POST', `/api/incidents/${cable}`, { action: 'solve', note: 'Taped down' })).code, 200);
  assert.equal((await call('POST', `/api/incidents/${cable}`, { action: 'solve' })).code, 409);
  const done = (await fay.see()).reports[0];
  assert.deepEqual([done.status, done.solution], ['solved', 'Taped down']);
  alerts = buildAlerts(await st(), Date.now()).filter(a => a.type === 'incident');
  assert.equal(alerts.length, 1, 'solved problems leave the dashboard');
  assert.equal((await call('POST', `/api/incidents/${cable}`, { action: 'reopen' })).code, 200);
  assert.equal((await fay.see()).reports[0].status, 'handling');
  assert.equal((await call('POST', `/api/incidents/${cable}`, { action: 'take' }, true)).code, 401, 'organizers only');
});

test('automatic filling: suggest, approve or ask for another, and in auto mode fill urgent gaps by itself', async () => {
  const { plan } = await import('../shared/planner.js');
  const e5 = (await call('POST', '/api/events', { name: 'Run', start: now - HOUR, end: now + 24 * HOUR })).id;
  const st = () => call('GET', `/api/events/${e5}/state`);
  assert.equal((await st()).event.fillMode, 'off');
  assert.equal((await call('PATCH', `/api/events/${e5}`, { ...(await st()).event, fillMode: 'nonsense' })).code, 400);
  const water = (await call('POST', `/api/events/${e5}/posts`, { name: 'Water' })).id;
  await call('POST', `/api/posts/${water}/shifts`, { start: now + HOUR, end: now + 3 * HOUR, needed: 1 });
  await call('POST', `/api/posts/${water}/shifts`, { start: now + 10 * HOUR, end: now + 12 * HOUR, needed: 1 });
  const [soon, later] = (await st()).shifts;
  const person = name => call('POST', `/api/events/${e5}/people`, { name, email: `${name.toLowerCase()}@run.test`, preferredPostId: name === 'Ivy' ? water : undefined });
  await person('Hal'); await person('Ivy');

  // Suggest: nothing changes by itself. The best change for the urgent gap is Ivy, who asked for Water.
  assert.equal((await call('PATCH', `/api/events/${e5}`, { ...(await st()).event, fillMode: 'suggest' })).code, 200);
  assert.equal((await call('POST', `/api/events/${e5}/autofill`)).code, 200);
  assert.equal((await st()).assignments.length, 0, 'suggest never changes anything by itself');
  let s = await st(), best = plan(s, Date.now()).find(r => r.shift.id === soon.id).option;
  assert.equal(s.people.find(p => p.id === best.steps[0].personId).name, 'Ivy');
  // Rejected: the next best is offered instead.
  assert.equal((await call('POST', `/api/events/${e5}/fill-plan`, { shiftId: soon.id, sig: best.sig, answer: 'reject' })).code, 200);
  s = await st();
  const next = plan(s, Date.now()).find(r => r.shift.id === soon.id).option;
  assert.equal(s.people.find(p => p.id === next.steps[0].personId).name, 'Hal');
  assert.equal((await call('POST', `/api/events/${e5}/fill-plan`, { shiftId: soon.id, sig: best.sig, answer: 'approve' })).code, 409, 'a rejected change cannot be approved');
  assert.equal((await call('POST', `/api/events/${e5}/fill-plan`, { shiftId: soon.id, sig: next.sig, answer: 'approve' })).code, 200);
  s = await st();
  const hal = s.people.find(p => p.name === 'Hal'), placed = s.assignments.find(a => a.personId === hal.id);
  assert.deepEqual([placed.shiftId, placed.placedBy, placed.ack], [soon.id, 'suggested', false]);

  // Hal sees it in his app and says no: the spot opens again and he is never proposed for it again.
  const pass = await call('GET', `/api/public/pass/${hal.token}`, null, true);
  assert.ok(pass.shifts.find(x => x.id === placed.id).placed);
  assert.equal((await call('POST', `/api/public/pass/${hal.token}/placed`, { id: placed.id, answer: 'no' }, true)).code, 200);
  s = await st();
  assert.ok(!s.assignments.some(a => a.personId === hal.id));
  // Ivy was rejected for this spot by the organizer and Hal said no himself, so nobody is left to propose.
  assert.equal(plan(s, Date.now()).find(r => r.shift.id === soon.id).option, null);
  await person('Jo');

  // Auto: the urgent gap is filled by itself, with Jo, the one left. The gap ten hours away is only suggested. Jo confirms.
  assert.equal((await call('PATCH', `/api/events/${e5}`, { ...(await st()).event, fillMode: 'auto' })).code, 200);
  s = await st();
  const jo = s.people.find(p => p.name === 'Jo'), auto = s.assignments.filter(a => a.placedBy === 'auto');
  assert.deepEqual(auto.map(a => [a.shiftId, a.personId]), [[soon.id, jo.id]]);
  assert.ok(!s.assignments.some(a => a.shiftId === later.id), 'gaps that are not urgent wait for approval');
  assert.match(s.autoNews[0].text, /Jo takes Water/);
  assert.equal((await call('POST', `/api/public/pass/${jo.token}/placed`, { id: auto[0].id, answer: 'yes' }, true)).code, 200);
  assert.equal((await st()).assignments.find(a => a.id === auto[0].id).ack, true);

  // Removed by an organizer: automatic filling does not put him straight back.
  assert.equal((await call('DELETE', `/api/assignments/${auto[0].id}`)).code, 200);
  assert.ok(!(await st()).assignments.some(a => a.personId === jo.id && a.shiftId === soon.id));
});

test('volunteers check themselves in, the end of the shift checks them out, and an extension moves that', async () => {
  const e6 = (await call('POST', '/api/events', { name: 'Parade', start: now - 10 * HOUR, end: now + 3 * HOUR })).id, t = Date.now();
  const st = () => call('GET', `/api/events/${e6}/state`), mk = async (name, ...shifts) => {
    const p = (await call('POST', `/api/events/${e6}/posts`, { name })).id;
    for (const [start, end, needed] of shifts) await call('POST', `/api/posts/${p}/shifts`, { start, end, needed });
  };
  await mk('Arch', [t - HOUR, t + HOUR, 2], [t + HOUR, t + 2 * HOUR, 1]);
  const [live, after] = (await st()).shifts.map(s => s.id);
  const who = async (name, status = 'approved') => { const id = (await call('POST', `/api/events/${e6}/people`, { name, email: `${name.toLowerCase()}@parade.test` })).id; if (status !== 'approved') await call('POST', `/api/events/${e6}/review`, { ids: [id], status }); return (await st()).people.find(p => p.id === id); };
  const door = async () => (await st()).event.door, code = await door();
  let at = (await st()).posts[0].id; // whose code is scanned
  const here = (code, ...passes) => call('POST', '/api/public/here', { code, post: at, passes }, true), scan = p => here(code, p.token), put = (s, p) => call('POST', `/api/shifts/${s}/assign`, { personId: p.id }), of = async (p, s) => (await st()).assignments.find(a => a.personId === p.id && a.shiftId === s);
  const [ann, bob, cat, dee] = [await who('Ann'), await who('Bob'), await who('Cat'), await who('Dee', 'declined')];
  await put(live, ann); await put(live, bob); await put(after, ann);
  assert.equal((await here('', ann.token)).code, 404);
  assert.equal((await here('wrong', ann.token)).code, 404);
  assert.deepEqual([(await here(code)).kind, (await here(code, 'nobody')).kind, (await here(code, ann.token, bob.token)).kind], ['who', 'who', 'choose']);
  assert.ok(!JSON.stringify(await call('GET', `/api/public/pass/${ann.token}`, null, true)).includes(code), 'volunteers only get the code by scanning it');
  assert.deepEqual([(await scan(ann)).kind, (await scan(ann)).kind, (await scan(cat)).kind, (await scan(dee)).kind], ['in', 'here', 'none', 'refused']);
  assert.ok((await of(ann, live)).checkedInAt);
  // The code of another post does not check anyone in, it sends them to their own.
  await mk('Stage');
  const arch = at;
  at = (await st()).posts.find(p => p.name === 'Stage').id;
  const lost = await scan(bob);
  assert.deepEqual([lost.kind, lost.post, (await of(bob, live)).checkedInAt], ['elsewhere', 'Arch', null]);
  at = 0;
  assert.equal((await scan(bob)).code, 404);
  at = arch;
  // Bob was marked as missing and came after all. Once an organizer takes him off, only they can put him back.
  const bobId = (await of(bob, live)).id, att = action => call('POST', `/api/assignments/${bobId}/attendance`, { action });
  assert.equal((await att('noshow')).code, 200);
  assert.equal((await scan(bob)).kind, 'back');
  assert.equal((await att('out')).code, 200);
  assert.equal((await st()).assignments.find(a => a.id === bobId).autoOut, 0);
  assert.equal((await scan(bob)).kind, 'off');
  assert.ok((await of(bob, live)).checkedOutAt);
  assert.equal((await att('undo')).code, 200);
  assert.equal((await of(bob, live)).checkedOutAt, null);
  // A new code makes photos of the old one useless.
  assert.equal((await call('POST', `/api/events/${e6}/door`, { renew: true }, true)).code, 401);
  assert.equal((await call('POST', `/api/events/${e6}/door`)).code, 200);
  assert.equal(await door(), code);
  assert.equal((await call('POST', `/api/events/${e6}/door`, { renew: true })).code, 200);
  assert.notEqual(await door(), code);
  assert.equal((await scan(bob)).code, 404);
  assert.equal((await here(await door(), bob.token)).kind, 'here');

  // Time passes: the shift began earlier and has just ended. Nobody presses anything.
  const back = () => db.run('UPDATE shifts SET start = start - ?, end = end - ? WHERE id IN (?, ?)', 1.2 * HOUR, 1.2 * HOUR, live, after);
  await (db.shared ? db.write(back) : back());
  const early = () => { db.run('UPDATE assignments SET checked_in_at = ?, created = ? WHERE shift_id = ?', t - 2.2 * HOUR, t - 9 * HOUR, live); db.run('UPDATE assignments SET created = ? WHERE shift_id = ?', t - 9 * HOUR, after); };
  await (db.shared ? db.write(early) : early());
  const s = await st(), end = s.shifts.find(x => x.id === live).end;
  assert.deepEqual(s.assignments.filter(a => a.shiftId === live).map(a => [a.checkedOutAt, a.autoOut]), [[end, 1], [end, 1]]);
  assert.equal((await of(ann, after)).checkedInAt, end, 'straight on to the next shift, without a second scan');
  assert.equal(db.verified('bob@parade.test').length, 1, 'the hours are recorded');
  assert.equal((await att('undo')).code, 409);
  assert.equal((await call('GET', `/api/events/${e6}/activity?q=checked out`)).list.length, 1);

  // It ran longer: Ann is needed at the next shift, so it only works once she is free of it.
  const longer = minutes => call('POST', `/api/shifts/${live}/extend`, { minutes });
  assert.equal((await longer(30)).code, 409);
  assert.equal((await call('POST', `/api/assignments/${(await of(ann, after)).id}/attendance`, { action: 'out' })).code, 200);
  assert.equal((await longer(1000)).code, 400);
  assert.equal((await longer(30)).code, 200);
  assert.equal((await of(bob, live)).checkedOutAt, null, 'back at work until the new end');
  assert.equal(db.verified('bob@parade.test').length, 0);
  assert.equal((await longer(200)).code, 200);
  assert.ok((await st()).event.end >= end + 230 * MIN, 'the event runs along');
});

test('rewards follow verified attendance, corrections and privacy', async () => {
  const e3 = (await call('POST', '/api/events', { name: 'Run', start: now - 10 * HOUR, end: now - HOUR })).id;
  const p3 = (await call('POST', `/api/events/${e3}/posts`, { name: 'Finish' })).id;
  await call('POST', `/api/posts/${p3}/shifts`, { start: now - 9 * HOUR, end: now - 5 * HOUR, needed: 2 });
  const st = () => call('GET', `/api/events/${e3}/state`), sh = (await st()).shifts[0].id, A = [];
  for (const n of ['Rita Vale', 'Sam Moss']) {
    const pid = (await call('POST', `/api/events/${e3}/people`, { name: n, email: `${n.split(' ')[0].toLowerCase()}@run.test`, phone: '555-0177' })).id;
    const add = () => db.insert('INSERT INTO assignments (shift_id, person_id, created) VALUES (?,?,?)', sh, pid, now - 20 * HOUR), id = db.shared ? await db.write(add) : add(); // assigned yesterday
    const t = (await st()).people.find(p => p.id === pid).token;
    A.push({ pid, id, att: action => call('POST', `/api/assignments/${id}/attendance`, { action }), see: async () => (await call('GET', `/api/public/pass/${t}`, null, true)).progress, do: (path, b) => call('POST', `/api/public/pass/${t}/${path}`, b, true), board: () => call('GET', `/api/public/pass/${t}/ranking`, null, true) });
  }
  const [rita, sam] = A;
  assert.equal((await rita.see()).xp, 0);                           // accepting a shift earns nothing
  assert.equal((await rita.att('confirm')).code, 200);
  assert.equal((await rita.att('confirm')).code, 409);              // and it cannot be given twice
  assert.equal((await rita.see()).xp, 200);                         // shift 50, event 100, first event 50
  await sam.att('noshow');
  assert.equal((await sam.see()).xp, 0);
  await sam.att('confirm');                                         // the no-show was a mistake
  assert.equal((await sam.see()).xp, 230);
  assert.equal((await rita.see()).xp, 230);                         // the whole team came: challenge met
  await sam.att('noshow');                                          // and that was wrong too
  assert.equal((await rita.see()).xp, 200);
  assert.equal((await sam.see()).xp, 0);
  await sam.att('confirm');
  assert.equal((await sam.see()).xp, 230);

  assert.equal((await rita.do('profile', { showcase: ['hero'] })).code, 400);
  assert.equal((await rita.do('profile', { showcase: ['first'] })).code, 200);
  // Stars come from organizers only, for finished shifts only, and decide the places together with the hours.
  const rate = (who, stars, anon) => call('POST', `/api/assignments/${who.id}/rating`, { stars }, anon);
  let b = await rita.board();
  assert.deepEqual(b.event.list.map(x => x.place), [1, 1]);
  assert.equal((await rate(sam, 5, true)).code, 401);
  assert.equal((await rate(sam, 6)).code, 400);
  assert.equal((await rate(sam, 5)).code, 200);
  b = await rita.board();
  assert.deepEqual(b.event.list.map(x => [x.name, x.place, x.points, x.rating]), [['Sam M.', 1, 20, 5], ['Rita Vale', 2, 12, null]]);
  await sam.att('noshow');
  assert.equal((await rate(sam, 4)).code, 409);
  await sam.att('confirm');
  assert.equal((await sam.see()).rating, 5);
  assert.ok(!/Moss|run\.test|555-0177/.test(JSON.stringify(b)));
  assert.equal((await sam.do('profile', { ranked: false })).code, 200);
  b = await rita.board();
  assert.deepEqual([b.event.list.length, b.event.rest.map(x => x.name), b.event.people], [1, ['Sam M.'], 2]);
  assert.deepEqual(Object.keys(b.event.rest[0]), ['me', 'name']); // opting out leaves the name only
  assert.deepEqual((await rita.see()).showcase, ['first']);

  // Deleting the event later takes nothing away.
  assert.equal((await call('GET', `/api/people/${rita.pid}/progress`, null, true)).code, 401);
  assert.equal((await call('GET', `/api/people/${rita.pid}/progress`)).xp, 230);
  await call('DELETE', `/api/events/${e3}`);
  assert.equal(db.verified('rita@run.test').length, 1);
});

test('QR codes use the address phones can reach when the app is open on localhost', async () => {
  const s2 = createApp(db, { publicUrl: 'http://192.0.2.7:3000' });
  await new Promise(r => s2.listen(0, '127.0.0.1', r));
  const me = await fetch(`http://127.0.0.1:${s2.address().port}/api/me`).then(r => r.json());
  assert.equal(me.base, 'http://192.0.2.7:3000');
  assert.equal((await call('GET', '/api/me')).base, undefined);
  s2.closeAllConnections(); s2.close();
});

test('sign-in limits count visitors behind a proxy, but ignore invented addresses without one', async () => {
  for (const [trustProxy, last] of [[true, 401], [false, 429]]) {
    const s3 = createApp(db, { trustProxy });
    await new Promise(r => s3.listen(0, '127.0.0.1', r));
    let code;
    for (let i = 0; i < 31; i++) code = (await fetch(`http://127.0.0.1:${s3.address().port}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${i}` }, body: JSON.stringify({ email: `n${i}@example.test`, password: 'x' }) })).status;
    assert.equal(code, last);
    s3.closeAllConnections(); s3.close();
  }
});
