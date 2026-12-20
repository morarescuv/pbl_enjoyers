import test from 'node:test';
import assert from 'node:assert/strict';
import { HOUR, MIN, shiftStatus, postStatus, buildAlerts, checkAssign, candidates, relevantAssignment, deskCheck, isMissed, labelOf, urgentShifts, replaceReasons, GRACE } from '../shared/rules.js';

const T = 1_800_000_000_000;
const person = (id, x = {}) => ({ id, name: `P${id}`, status: 'approved', preferredPostId: null, availStart: null, availEnd: null, busy: [], ...x });
const asg = (id, shiftId, personId, x = {}) => ({ id, shiftId, personId, checkedInAt: null, checkedOutAt: null, noShow: false, ...x });
const make = (assignments = []) => ({
  event: { start: T - 10 * HOUR, end: T + 50 * HOUR }, posts: [{ id: 1, name: 'Gate' }, { id: 2, name: 'Bar' }],
  shifts: [{ id: 1, postId: 1, start: T, end: T + 4 * HOUR, needed: 4 }, { id: 2, postId: 2, start: T + 3 * HOUR, end: T + 6 * HOUR, needed: 1 }],
  people: [1, 2, 3, 4, 5].map(i => person(i)), assignments,
});
const four = (x = () => ({})) => [1, 2, 3, 4].map(i => asg(i, 1, i, x(i)));
const level = (a, now) => { const s = make(a); return shiftStatus(s.shifts[0], s.assignments, now).level; };

test('a shift ahead is ready or needs people, and never critical', () => {
  const early = T - 5 * HOUR;
  assert.equal(level(four(), early), 'green');
  assert.equal(level(four().slice(0, 2), early), 'yellow');
  assert.equal(level([], T - MIN), 'yellow', 'not even a minute before the start');
  const s = make(four().slice(0, 3)), row = now => shiftStatus(s.shifts[0], s.assignments, now);
  assert.deepEqual([labelOf(row(early)), labelOf(row(T + HOUR)), labelOf(row(T + 9 * HOUR))], ['Needs people', 'Waiting', 'Ended']);
  assert.deepEqual(urgentShifts(s, T - 2 * HOUR).map(x => x.id), [1], 'but volunteers are asked to step in');
  assert.deepEqual(urgentShifts(s, early), []);
});
test('live colour follows who is actually present after the grace period', () => {
  const here = n => four(i => (i <= n ? { checkedInAt: T } : {}));
  assert.equal(level(here(0), T + 9 * MIN), 'green');
  assert.equal(level(here(0), T + 10 * MIN), 'yellow', 'a thin shift is never an alarm');
  assert.equal(level(here(2), T + HOUR), 'yellow');
  const one = make(here(1));
  assert.equal(labelOf(shiftStatus(one.shifts[0], one.assignments, T + HOUR)), 'Filling up', 'one check-in is enough to leave Waiting');
  assert.equal(level(here(4), T + HOUR), 'green');
  assert.equal(level(here(4), T + 4 * HOUR), 'none');
});
test('no-shows and early leavers open a spot', () => {
  const s = make(four(i => (i === 1 ? { noShow: true } : i === 2 ? { checkedInAt: T, checkedOutAt: T + HOUR } : { checkedInAt: T })));
  assert.equal(shiftStatus(s.shifts[0], s.assignments, T + 2 * HOUR).open, 2);
});
test('a post keeps now and next apart', () => {
  const s = make([...four(() => ({ checkedInAt: T }))]);
  s.shifts.push({ id: 3, postId: 1, start: T + 4 * HOUR, end: T + 8 * HOUR, needed: 2 });
  const p = postStatus(s.posts[0], s, T + 3.5 * HOUR);
  assert.deepEqual([p.level, p.now.level, p.next.level, p.next.open], ['green', 'green', 'yellow', 2], 'everyone is here, the next shift is two short');
  assert.deepEqual(buildAlerts(s, T + 2 * HOUR).map(a => [a.when, a.level, a.shiftId]), [['next', 'yellow', 2], ['next', 'yellow', 3]]);
  assert.equal(postStatus(s.posts[0], s, T - HOUR).now, null);
  assert.equal(postStatus({ id: 9 }, s, T).level, 'none');
});
test('alerts appear, rank by severity and clear themselves', () => {
  const s = make([...four(i => (i < 4 ? { checkedInAt: T } : {})), asg(9, 2, 5)]);
  assert.deepEqual(buildAlerts(s, T + 20 * MIN).map(a => a.type), ['late']);
  s.assignments[3].checkedInAt = T;
  assert.deepEqual(buildAlerts(s, T + 20 * MIN), []);
  s.people[0].status = 'pending'; s.assignments = [];
  const a = buildAlerts(s, T - HOUR);
  assert.deepEqual([a[0].when, a[0].level], ['next', 'yellow']);
  assert.deepEqual([a.at(-1).when, a.at(-1).type], ['desk', 'pending']);
});
test('someone called in mid-shift is expected, not late', () => {
  const s = make(four(i => (i < 4 ? { checkedInAt: T } : { created: T + HOUR })));
  const late = now => buildAlerts(s, now).filter(a => a.type === 'late');
  assert.equal(late(T + HOUR + 5 * MIN).length, 0);
  assert.equal(level(s.assignments, T + HOUR + 5 * MIN), 'yellow', 'the post still shows they are not here yet');
  assert.equal(late(T + HOUR + 15 * MIN)[0].minutes, 15);
});
test('a shift that ended raises nothing, and whoever never checked in has missed it', () => {
  const s = make([asg(1, 1, 1, { checkedInAt: T }), asg(2, 1, 2)]), [gate] = s.shifts, end = gate.end;
  assert.ok(!buildAlerts(s, end).some(a => a.shiftId === 1));
  assert.deepEqual(s.assignments.map(a => isMissed(a, gate, end)), [false, true]);
  assert.equal(isMissed(s.assignments[1], gate, end - MIN), false, 'until then they are late');
});
test('a scanned pass says what to do', () => {
  const s = make([asg(1, 1, 1), asg(2, 1, 2, { noShow: true }), asg(3, 2, 5), asg(4, 1, 3, { checkedInAt: T, checkedOutAt: T + HOUR })]);
  const ask = (id, now) => deskCheck(s, s.people[id - 1], now).kind;
  assert.deepEqual([ask(1, T - 2 * HOUR), ask(1, T - 30 * MIN), ask(1, T + HOUR)], ['early', 'in', 'in']);
  assert.equal(ask(2, T + HOUR), 'back', 'marked as missing, came after all');
  assert.equal(ask(3, T + 2 * HOUR), 'off', 'an organizer took them off: a scan does not overrule that');
  s.shifts[0].needed = 1;
  assert.equal(ask(2, T + HOUR), 'replaced', 'the spot is taken');
  assert.equal(ask(4, T), 'none');
  s.assignments[0].checkedInAt = T;
  assert.equal(ask(1, T + HOUR), 'here');
  assert.equal(deskCheck(s, person(9, { status: 'pending' }), T).kind, 'refused');
});
test('assignment conflicts', () => {
  const s = make([asg(1, 1, 1)]), now = T - HOUR, [gate, bar] = s.shifts;
  const blocks = (p, sh, ig) => checkAssign(s, p, sh, now, ig).blocks.length;
  assert.equal(blocks(s.people[0], bar), 1, 'overlap');
  assert.equal(blocks(s.people[0], bar, 1), 0, 'moving ignores the old slot');
  assert.equal(blocks(s.people[0], gate), 1, 'duplicate');
  assert.equal(blocks(person(8, { status: 'pending' }), gate), 1);
  assert.equal(blocks(person(8, { busy: [{ start: T, end: T + HOUR, label: 'x' }] }), gate), 1, 'other event');
  assert.equal(checkAssign(s, person(8, { availEnd: T + HOUR }), gate, now).warnings.length, 1);
  assert.equal(checkAssign(s, s.people[1], gate, T + 5 * HOUR).blocks.length, 1, 'ended');
  s.assignments.push(asg(2, 2, 2));
  assert.equal(blocks(s.people[2], bar), 1, 'full');
});
test('back-to-back shifts are not a conflict', () => {
  const s = make([asg(1, 1, 1)]);
  assert.equal(checkAssign(s, s.people[0], { ...s.shifts[1], start: T + 4 * HOUR }, T - HOUR).blocks.length, 0);
});
test('candidates rank by availability, preference, then workload', () => {
  const s = make([asg(1, 1, 1)]);
  s.people = [person(1), person(2), person(3, { preferredPostId: 2 }), person(4, { availEnd: T })];
  const late = { id: 2, postId: 2, start: T + 5 * HOUR, end: T + 6 * HOUR, needed: 2 };
  assert.deepEqual(candidates(s, late, T).map(c => c.person.id), [3, 2, 1, 4]);
});
test('the desk sees the right shift', () => {
  const s = make([asg(1, 1, 1)]);
  assert.equal(relevantAssignment(s, 1, T - 2 * HOUR), null);
  assert.equal(relevantAssignment(s, 1, T - 30 * MIN).a.id, 1);
});

test('why someone is replaced depends on the time: "did not come" only once they are late', () => {
  const start = 10 * HOUR, shift = { start, end: start + 4 * HOUR }, a = { created: start - HOUR };
  const keys = now => replaceReasons(a, shift, now).map(r => r[0]);
  assert.deepEqual(keys(start - HOUR), ['cant', 'plan'], 'before the shift');
  assert.deepEqual(keys(start + 5 * MIN), ['cant', 'plan'], 'just started: they may be on their way');
  assert.deepEqual(keys(start + GRACE + MIN), ['noshow', 'cant', 'plan'], 'late: did not come comes first');
  assert.match(replaceReasons(a, shift, start + 25 * MIN)[0][2], /^25 min late/);
  // Called in mid-shift: late counts from when they were put on, not from the start.
  assert.deepEqual(replaceReasons({ created: start + 2 * HOUR }, shift, start + 2 * HOUR + 5 * MIN).map(r => r[0]), ['cant', 'plan']);
  assert.deepEqual(keys(start + MIN).length, 2);
  assert.deepEqual(replaceReasons({ ...a, checkedInAt: start }, shift, start + HOUR).map(r => r[0]), ['cant', 'plan'], 'here, so never "did not come"');
});

test('someone who said they cannot do a shift is not put back on it without a question', async () => {
  const { pairKey } = await import('../shared/rules.js');
  const shift = { id: 7, postId: 1, start: 10 * HOUR, end: 12 * HOUR, needed: 1 }, person = { id: 3, name: 'Kim', status: 'approved' };
  const state = { shifts: [shift], posts: [{ id: 1, name: 'Gate' }], people: [person], assignments: [], fillRejections: [pairKey(3, 7)] };
  const { blocks, warnings } = checkAssign(state, person, shift, 0);
  assert.deepEqual(blocks, []);
  assert.match(warnings.join(), /Kim said they cannot do this shift/);
});

test('an urgent alert is answered once someone is put on the shift after it', () => {
  const shift = { id: 1, postId: 1, start: 0, end: 4 * HOUR, needed: 2 }, now = HOUR;
  const base = { shifts: [shift], posts: [{ id: 1, name: 'Gate' }], people: [{ id: 1, name: 'Kim' }, { id: 2, name: 'Lea' }], incidents: [], event: { start: 0, end: 5 * HOUR } };
  const kim = { id: 1, shiftId: 1, personId: 1, noShow: true, urgentAt: HOUR - MIN, urgentReason: 'I am ill', created: -HOUR };
  const types = st => buildAlerts(st, now).map(a => a.type);
  assert.ok(types({ ...base, assignments: [kim] }).includes('urgent'));
  assert.ok(!types({ ...base, assignments: [kim, { id: 2, shiftId: 1, personId: 2, created: HOUR - MIN }] }).includes('urgent'));
});
