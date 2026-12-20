// Automatic filling: finds the best way to fill open spots, as a small constraint satisfaction problem.
//
// Model
//   Variables  one per open spot (a shift with 2 open spots gives 2 variables).
//   Domains    the volunteers who may take that spot. Hard constraints remove everyone else:
//              approved, not already on the shift, no clash with their other shifts (in any event),
//              available for the whole shift, not out sick today, not refused for this spot before.
//   Constraints a volunteer takes at most one spot per shift and never two shifts that overlap.
//   Objective  maximise the total score of the chosen pairs, urgent spots counting far more.
//              The score weighs what volunteers want (their post, a fair share, rest) against what
//              the organizers need (urgency, someone on site, experience, reliability). See `fit`.
//
// Search
//   Depth first with the classic constraint programming heuristics: the spot with the fewest
//   candidates first (fail first), best candidates first, forward checking (a volunteer leaves the
//   domains of overlapping spots once used) and branch and bound on the objective. A node limit
//   keeps it instant; the first answer is the greedy one, so a cut search still returns a good plan.
//
// When a spot has no candidate at all, a swap may still fill it: someone already planned elsewhere moves
// over, and either a free volunteer takes their old place or that place, far less urgent, is left to fill later.
import { HOUR, MIN, SOON, phase, covers, overlaps, shiftStatus, checkAssign, isLate, isMissed, dueAt, pairKey } from './rules.js';


export const FILL_MODES = { off: 'Off', suggest: 'Suggest changes for me to approve', auto: 'Fill urgent gaps by itself, suggest the rest' };

// What each consideration is worth. Tuned so that one strong reason beats several weak ones.
export const W = {
  base: 100, prefers: 40, onSite: 30, experience: 12, next: 10, perHour: 4, stretch: 25, longDay: 50,
  noShow: 30, star: 3, move: 25, gaveUpPost: 25, leaveOpen: 45, urgent: 1000, missed: 5000,
};
const STRETCH = 6 * HOUR, DAY = 10 * HOUR, NEAR = 15 * MIN;
/** Someone this late to a shift under way is probably not coming: their spot may be given to someone else. */
export const GIVE_UP = 30 * MIN;

const byId = (list, id) => list.find(x => x.id === id);
const postName = (st, shift) => byId(st.posts, shift.postId)?.name || 'that post';
/** The same plan always has the same signature, so a rejected one is never offered again. */
export const signature = steps => steps.map(s => `${s.kind}:${s.personId}:${s.fromShiftId || s.replaceId || ''}>${s.shiftId}`).sort().join('|');
export { pairKey };

/** Assignments in a shift under way whose volunteer is more than `GIVE_UP` late. */
export const overdue = (state, shift, now) => state.assignments.filter(a => a.shiftId === shift.id && isLate(a, shift, now) && now - dueAt(a, shift) >= GIVE_UP);

/**
 * Spots to fill in shifts that have not ended: open spots, and spots of people long overdue (`late`).
 * Urgent: under way, or starting within two hours.
 */
export function gaps(state, now) {
  return state.shifts
    .map(shift => ({ shift, st: shiftStatus(shift, state.assignments, now), late: overdue(state, shift, now) }))
    .filter(x => x.st.phase !== 'ended' && (x.st.open > 0 || x.late.length))
    .map(x => ({ shift: x.shift, open: x.st.open, late: x.late, urgent: x.st.phase === 'live' || x.shift.start - now <= SOON }))
    .sort((a, b) => b.urgent - a.urgent || a.shift.start - b.shift.start);
}

/** Hard constraints: may this person take this shift without anybody confirming anything? */
export function allowed(state, person, shift, now, ignoreId = null) {
  const { blocks, warnings } = checkAssign(state, person, shift, now, ignoreId);
  if (blocks.length || warnings.length) return false;
  if ((state.fillRejections || []).includes(pairKey(person.id, shift.id))) return false;
  // Someone who dropped out or did not come today is not asked again the same day.
  return !state.assignments.some(a => a.personId === person.id && (a.urgentAt || isMissed(a, byId(state.shifts, a.shiftId), now)) && Math.abs(byId(state.shifts, a.shiftId).start - shift.start) < 18 * HOUR);
}

/** Their shifts that still count, as [start, end] pairs, optionally without one assignment and with one extra shift. */
function workload(state, personId, now, ignoreId, extra) {
  const out = state.assignments
    .filter(a => a.personId === personId && a.id !== ignoreId && !a.noShow)
    .map(a => byId(state.shifts, a.shiftId))
    .filter(Boolean);
  return extra ? [...out, extra] : out;
}

/** Soft constraints: how good is this person for this shift, and why, in words an organizer can check. */
export function fit(state, person, shift, now, ignoreId = null) {
  let score = W.base;
  const why = [], cons = [], post = postName(state, shift), mine = state.assignments.filter(a => a.personId === person.id && a.id !== ignoreId);
  // Reasons for go to `why`, reasons against to `cons`, so organizers see both sides.
  const plus = (n, text) => { score += n; if (text) (n < 0 ? cons : why).push(text); };
  if (person.preferredPostId === shift.postId) plus(W.prefers, `Asked for ${post}`);
  // For a gap that is open now, someone already at the event today can be there in minutes.
  if (shift.start - now <= SOON && mine.some(a => a.checkedInAt && now - a.checkedInAt < 12 * HOUR)) plus(W.onSite, 'Already on site today');
  if (mine.some(a => a.checkedInAt && byId(state.shifts, a.shiftId)?.postId === shift.postId)) plus(W.experience, `Has done ${post} before`);
  const own = workload(state, person.id, now, ignoreId, null);
  if (own.some(s => s.postId === shift.postId && (Math.abs(s.end - shift.start) <= NEAR || Math.abs(shift.end - s.start) <= NEAR))) plus(W.next, `Already at ${post} right before or after`);
  // Fairness: the fewer hours someone has, the more they get the next one.
  const hours = own.reduce((h, s) => h + (s.end - s.start) / HOUR, 0);
  plus(-W.perHour * hours, hours ? null : 'No shifts yet');
  // Rest: no long stretch without a break, no very long day.
  const all = [...own, shift].sort((a, b) => a.start - b.start);
  let from = shift.start, to = shift.end;
  for (let pass = 0; pass < 2; pass++) for (const s of all) if (s.end >= from - NEAR && s.start <= to + NEAR) { from = Math.min(from, s.start); to = Math.max(to, s.end); }
  if (to - from > STRETCH) plus(-W.stretch, `Would work ${Math.round((to - from) / HOUR)} h in a row`);
  const day = new Date(shift.start).toDateString(), sameDay = all.filter(s => new Date(s.start).toDateString() === day).reduce((n, s) => n + s.end - s.start, 0);
  if (sameDay > DAY) plus(-W.longDay, `Would work ${Math.round(sameDay / HOUR)} h that day`);
  // Reliability in this event so far.
  const missed = mine.filter(a => !a.urgentAt && isMissed(a, byId(state.shifts, a.shiftId), now)).length;
  if (missed) plus(-W.noShow * missed, `Missed ${missed} ${missed === 1 ? 'shift' : 'shifts'}`);
  const stars = mine.filter(a => a.rating).map(a => a.rating);
  if (stars.length) { const avg = stars.reduce((a, b) => a + b, 0) / stars.length; plus(W.star * (avg - 3), avg >= 4 ? `Rated ${avg.toFixed(1)} stars` : null); }
  if (hours) why.push(`${+hours.toFixed(1)} h so far`);
  return { score: Math.round(score), why, cons };
}

/**
 * Every way to fill one spot of `shift`, best first, rejected ones left out. Swaps change someone else's plans,
 * so by default they are only looked for when no free volunteer is left: `swaps` true forces them, false skips them.
 */
export function options(state, shift, now, { swaps = 'needed', replace = null } = {}) {
  const urgent = phase(shift, now) === 'live' || shift.start - now <= SOON, rejected = new Set(state.fillRejections || []);
  const ready = list => list.map(o => ({ ...o, sig: signature(o.steps) })).filter(o => !rejected.has(o.sig)).sort((a, b) => b.score - a.score);
  // Replacing someone long overdue: their spot counts as free, and they are marked as not having come.
  const late = replace && state.assignments.find(a => a.id === replace), lateName = late && byId(state.people, late.personId)?.name;
  const mins = late && Math.round((now - dueAt(late, shift)) / MIN);
  const fills = [];
  for (const person of state.people) {
    if ((late && person.id === late.personId) || !allowed(state, person, shift, now, replace)) continue;
    const f = fit(state, person, shift, now);
    fills.push(late
      ? { steps: [{ kind: 'replace', personId: person.id, shiftId: shift.id, replaceId: late.id }], score: f.score, why: [`${lateName} is ${mins} min late`, ...f.why], cons: f.cons, kind: 'replace' }
      : { steps: [{ kind: 'add', personId: person.id, shiftId: shift.id }], score: f.score, why: f.why, cons: f.cons, kind: 'fill' });
  }
  const out = ready(fills);
  if (!late && (swaps === true || (swaps === 'needed' && !out.length))) out.push(...ready(swapOptions(state, shift, now, urgent)));
  return out;
}

/** Every option for a shift: its open spots, and a replacement for each volunteer long overdue. */
export const allOptions = (state, shift, now) => [
  ...options(state, shift, now, { swaps: true }),
  ...overdue(state, shift, now).flatMap(a => options(state, shift, now, { replace: a.id })),
];

/**
 * Someone planned for a later, unstarted shift moves to this one. Their old spot is then filled by a free volunteer,
 * or, when this gap is urgent and the old one is hours away, left open to be filled in the time that remains.
 */
function swapOptions(state, shift, now, urgent) {
  const out = [];
  for (const a of state.assignments) {
    const from = byId(state.shifts, a.shiftId), person = byId(state.people, a.personId);
    if (!from || !person || from.id === shift.id || phase(from, now) !== 'upcoming' || a.checkedInAt || a.noShow || a.urgentAt || !covers(a, from, now)) continue;
    if (!allowed(state, person, shift, now, a.id)) continue;
    const moved = fit(state, person, shift, now, a.id);
    const cost = W.move + (person.preferredPostId === from.postId ? W.gaveUpPost : 0);
    const note = `Moves from ${postName(state, from)}`;
    // The state after the move, so whoever takes the old spot is checked against it.
    const after = { ...state, assignments: [...state.assignments.filter(x => x.id !== a.id), { id: -1, shiftId: shift.id, personId: person.id, created: now }] };
    let refill = null;
    for (const other of state.people) {
      if (other.id === person.id || !allowed(after, other, from, now)) continue;
      const f = fit(after, other, from, now);
      if (!refill || f.score > refill.f.score) refill = { other, f };
    }
    const move = { kind: 'move', personId: person.id, fromShiftId: from.id, shiftId: shift.id, assignmentId: a.id };
    if (refill) {
      out.push({
        kind: 'swap', steps: [move, { kind: 'add', personId: refill.other.id, shiftId: from.id }],
        score: Math.round((moved.score + refill.f.score) / 2 - cost),
        why: [note, ...moved.why, `${refill.other.name} takes their place${refill.f.why.length ? `: ${refill.f.why.slice(0, 2).join(', ')}` : ''}`],
        cons: [...(person.preferredPostId === from.postId ? [`${person.name} gives up ${postName(state, from)}, which they asked for`] : []), ...moved.cons, ...refill.f.cons],
      });
    } else if (urgent && from.start - now > SOON + HOUR) {
      out.push({
        kind: 'shift-gap', steps: [move], score: Math.round(moved.score - cost - W.leaveOpen),
        why: [note, ...moved.why],
        cons: [`Leaves ${postName(state, from)} open, ${Math.round((from.start - now) / HOUR)} h ahead, to fill later`, ...moved.cons],
      });
    }
  }
  return out;
}

/**
 * The best plan for all gaps together. Each open spot gets at most one change; no volunteer is promised twice.
 * `urgentOnly` limits it to gaps that are urgent, which is what automatic filling acts on by itself.
 */
export function plan(state, now, { urgentOnly = false, nodeLimit = 20000 } = {}) {
  const want = gaps(state, now).filter(g => !urgentOnly || g.urgent);
  const vars = [];
  for (const g of want) {
    const fills = options(state, g.shift, now, { swaps: false });
    for (let k = 0; k < g.open; k++) vars.push({ gap: g, k, domain: fills, weight: g.urgent ? W.urgent : 1 });
    // Someone long overdue: worth less than a spot nobody holds, since they may still arrive.
    for (const a of g.late) vars.push({ gap: g, k: `late-${a.id}`, late: a, domain: options(state, g.shift, now, { replace: a.id }), weight: W.urgent / 2 });
  }
  const n = vars.length, chosen = new Array(n).fill(undefined); // undefined = not decided yet, null = left open
  let best = { value: -Infinity, picks: new Array(n).fill(null) }, nodes = 0;
  // Who is already used, and for which shifts: forward checking looks up a candidate in constant time.
  const used = new Map();
  const free = (o, shift) => !(used.get(o.steps[0].personId) || []).some(u => u.id === shift.id || overlaps(u, shift));
  const take = (o, shift, on) => { const id = o.steps[0].personId, list = used.get(id) || []; used.set(id, on ? [...list, shift] : list.filter(u => u !== shift)); };
  const live = i => vars[i].domain.filter(o => free(o, vars[i].gap.shift));
  function search(value) {
    if (++nodes > nodeLimit) return;
    // Fail first: decide the spot with the fewest candidates left. The same pass gives the bound.
    let at = -1, dom = null, bound = value;
    for (let i = 0; i < n; i++) {
      if (chosen[i] !== undefined) continue;
      const d = live(i);
      bound += vars[i].weight * (d.length ? d[0].score : -W.missed);
      if (!dom || d.length < dom.length) { at = i; dom = d; }
    }
    if (at < 0) { if (value > best.value) best = { value, picks: [...chosen] }; return; }
    // Bound: even the best remaining choices cannot beat the best plan found.
    if (bound <= best.value) return;
    const shift = vars[at].gap.shift;
    for (const o of [...dom.slice(0, 6), null]) {
      chosen[at] = o;
      if (o) take(o, shift, true);
      search(value + vars[at].weight * (o ? o.score : -W.missed));
      if (o) take(o, shift, false);
      chosen[at] = undefined;
      if (nodes > nodeLimit) break;
    }
  }
  search(0);
  const picks = best.picks;
  // Spots the search could not fill: try one swap each, against the plan so far.
  const out = vars.map((v, i) => ({ shift: v.gap.shift, urgent: v.gap.urgent, late: v.late || null, option: picks[i] || null }));
  for (const row of out) {
    if (row.option || row.late) continue;
    const taken = new Set(out.filter(r => r.option).flatMap(r => r.option.steps.map(s => s.personId)));
    row.option = options(state, row.shift, now, { swaps: true }).find(o => o.kind !== 'fill' && o.steps.every(s => !taken.has(s.personId))) || null;
  }
  return out;
}

/** One sentence for each step, for the organizers and the activity log. */
export function describe(state, option) {
  return option.steps.map(s => {
    const p = byId(state.people, s.personId)?.name || 'Someone', to = byId(state.shifts, s.shiftId);
    if (s.kind === 'move') return `${p} moves from ${postName(state, byId(state.shifts, s.fromShiftId))} to ${postName(state, to)}`;
    if (s.kind === 'replace') return `${p} replaces ${byId(state.people, state.assignments.find(a => a.id === s.replaceId)?.personId)?.name || 'someone'} at ${postName(state, to)}`;
    return `${p} takes ${postName(state, to)}`;
  });
}
