// How the automatic replacement scores people, with the real numbers.
//
// Everyone starts at 100 points (W.base). Each reason then adds or takes away points (the W table in
// shared/planner.js). The free volunteer with the highest score is offered the spot. These tests build tiny
// events with one reason at a time, so each number can be traced back to one line of `fit`.
//
// Run them alone with: node --test test/scoring.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { HOUR } from '../shared/rules.js';
import { W, fit, options, plan } from '../shared/planner.js';

const now = Date.UTC(2026, 5, 6, 12);
const at = h => now + h * HOUR;
const GATE = 1, BAR = 2;

/** A small event. Shift ids are 1, 2, 3... in the order given; people the same; assignments 100, 101... */
function event({ shifts, people, assignments = [] }) {
  return {
    event: { id: 1, start: at(-24), end: at(40) },
    posts: [{ id: GATE, name: 'Gate' }, { id: BAR, name: 'Bar' }],
    shifts: shifts.map((s, i) => ({ id: i + 1, needed: 1, ...s })),
    people: people.map((p, i) => ({ id: i + 1, status: 'approved', availStart: null, availEnd: null, busy: [], ...p })),
    assignments: assignments.map((a, i) => ({ id: 100 + i, noShow: false, created: at(-48), ...a })),
    fillRejections: [],
  };
}
/** The score of the first person for the first shift. The other shifts and assignments are their history. */
const scoreOf = st => fit(st, st.people[0], st.shifts[0], now);

test('the weights, as they are today', () => {
  // If you retune the planner, this test reminds you to update the numbers in the tests below.
  assert.deepEqual(W, {
    base: 100, prefers: 40, onSite: 30, experience: 12, next: 10, perHour: 4, stretch: 25, longDay: 50,
    noShow: 30, star: 3, move: 25, gaveUpPost: 25, leaveOpen: 45, urgent: 1000, missed: 5000,
  });
});

test('one reason at a time', async t => {
  const gateLater = { postId: GATE, start: at(5), end: at(8) };   // 3 h at Gate, 5 hours from now: not urgent

  await t.test('nobody special: 100', () => {
    const r = scoreOf(event({ shifts: [gateLater], people: [{ name: 'Ann' }] }));
    assert.equal(r.score, 100);
    assert.deepEqual(r.why, ['No shifts yet']);
  });

  await t.test('asked for this post: 100 + 40 = 140', () => {
    const r = scoreOf(event({ shifts: [gateLater], people: [{ name: 'Ann', preferredPostId: GATE }] }));
    assert.equal(r.score, 140);
    assert.deepEqual(r.why, ['Asked for Gate', 'No shifts yet']);
  });

  await t.test('already has 6 hours elsewhere: 100 - 6 x 4 = 76', () => {
    const r = scoreOf(event({
      shifts: [gateLater, { postId: BAR, start: at(12), end: at(18) }],
      people: [{ name: 'Ann' }],
      assignments: [{ shiftId: 2, personId: 1 }],
    }));
    assert.equal(r.score, 76);
    assert.deepEqual(r.why, ['6 h so far']);
  });

  await t.test('on site today, for a gap starting soon: 100 + 30 - 3 h x 4 = 118', () => {
    const r = scoreOf(event({
      shifts: [{ postId: GATE, start: at(1), end: at(3) }, { postId: BAR, start: at(-4), end: at(-1) }],
      people: [{ name: 'Ann' }],
      assignments: [{ shiftId: 2, personId: 1, checkedInAt: at(-4) }],   // checked in at Bar this morning
    }));
    assert.equal(r.score, 118);
    assert.ok(r.why.includes('Already on site today'));
  });

  await t.test('has done this post before: 100 + 12 - 2 h x 4 = 104', () => {
    const r = scoreOf(event({
      shifts: [gateLater, { postId: GATE, start: at(-8), end: at(-6) }],
      people: [{ name: 'Ann' }],
      assignments: [{ shiftId: 2, personId: 1, checkedInAt: at(-8) }],
    }));
    assert.equal(r.score, 104);
    assert.ok(r.why.includes('Has done Gate before'));
  });

  await t.test('already at this post right before: 100 + 10 - 3 h x 4 = 98', () => {
    const r = scoreOf(event({
      shifts: [gateLater, { postId: GATE, start: at(2), end: at(5) }],
      people: [{ name: 'Ann' }],
      assignments: [{ shiftId: 2, personId: 1 }],
    }));
    assert.equal(r.score, 98);
    assert.ok(r.why.includes('Already at Gate right before or after'));
  });

  await t.test('would work more than 6 hours in a row: 100 + 10 - 4 h x 4 - 25 = 69', () => {
    const r = scoreOf(event({
      shifts: [gateLater, { postId: GATE, start: at(1), end: at(5) }],   // 4 h + 3 h = 7 h without a break
      people: [{ name: 'Ann' }],
      assignments: [{ shiftId: 2, personId: 1 }],
    }));
    assert.equal(r.score, 69);
    assert.ok(r.cons.includes('Would work 7 h in a row'));
  });

  await t.test('did not come to a shift earlier: 100 - 30 = 70', () => {
    const r = scoreOf(event({
      shifts: [gateLater, { postId: BAR, start: at(-8), end: at(-6) }],
      people: [{ name: 'Ann' }],
      assignments: [{ shiftId: 2, personId: 1, noShow: true }],          // a missed shift adds no hours
    }));
    assert.equal(r.score, 70);
    assert.ok(r.cons.includes('Missed 1 shift'));
  });

  await t.test('rated 5 stars: 100 - 2 h x 4 + (5 - 3) x 3 = 98', () => {
    const r = scoreOf(event({
      shifts: [gateLater, { postId: BAR, start: at(-8), end: at(-6) }],
      people: [{ name: 'Ann' }],
      assignments: [{ shiftId: 2, personId: 1, checkedInAt: at(-8), rating: 5 }],
    }));
    assert.equal(r.score, 98);
    assert.ok(r.why.includes('Rated 5.0 stars'));
  });
});

test('a wish is worth 10 hours of work: past that, fairness wins', () => {
  // Ann asked for Gate but has already worked; Ben has no wish and no hours (100 points).
  const withHours = hours => event({
    shifts: [{ postId: GATE, start: at(20), end: at(22) }, { postId: BAR, start: at(1), end: at(1 + hours) }],
    people: [{ name: 'Ann', preferredPostId: GATE }, { name: 'Ben' }],
    assignments: [{ shiftId: 2, personId: 1 }],
  });
  const first = st => st.people.find(p => p.id === options(st, st.shifts[0], now)[0].steps[0].personId).name;
  assert.equal(first(withHours(9)), 'Ann');    // 140 - 36 = 104 > 100
  assert.equal(first(withHours(11)), 'Ben');   // 140 - 44 = 96 < 100
});

test('a swap scores the average of both people, minus the cost of changing plans', () => {
  // Gate is urgent and nobody is free for it. Ned is planned for Bar later; Ola can only come later.
  const st = event({
    shifts: [{ postId: GATE, start: at(1), end: at(4) }, { postId: BAR, start: at(3), end: at(6) }],
    people: [{ name: 'Ned' }, { name: 'Ola', availStart: at(3) }],
    assignments: [{ shiftId: 2, personId: 1 }],
  });
  const [swap] = options(st, st.shifts[0], now);
  assert.equal(swap.kind, 'swap');
  // Ned at Gate: 100 (his Bar hours do not count, he leaves Bar). Ola at Bar: 100. Average 100, minus 25 for the move.
  assert.equal(swap.score, 100 - W.move);

  // If Ned had asked for Bar, moving him costs 25 more, and the organizer is told.
  const st2 = { ...st, people: [{ ...st.people[0], preferredPostId: BAR }, st.people[1]] };
  const [swap2] = options(st2, st2.shifts[0], now);
  assert.equal(swap2.score, 100 - W.move - W.gaveUpPost);
  assert.ok(swap2.cons.includes('Ned gives up Bar, which they asked for'));
});

test('an urgent gap always comes first, even against what the volunteer wants', () => {
  // Only Ann is free. She asked for Bar, but Gate starts in 1 hour and both overlap: she can do only one.
  const st = event({
    shifts: [{ postId: GATE, start: at(1), end: at(5) }, { postId: BAR, start: at(4), end: at(8) }],
    people: [{ name: 'Ann', preferredPostId: BAR }],
  });
  const rows = plan(st, now);
  const gate = rows.find(r => r.shift.id === 1), bar = rows.find(r => r.shift.id === 2);
  assert.equal(gate.urgent, true);
  assert.equal(gate.option.steps[0].personId, 1);   // urgent spots count x1000: worth far more than her wish
  assert.equal(bar.option, null);                   // Bar is left open, to fill in the hours that remain
});
