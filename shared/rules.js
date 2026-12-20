// The single source of truth for staffing status, alerts and scheduling
// conflicts. Imported by BOTH the server and the browser. All times are epoch ms.

import { verified } from './rewards.js';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const GRACE = 10 * MIN;        // how late someone may be before we flag it
export const SOON = 2 * HOUR;         // a gap this close to the start is urgent: volunteers are asked to step in
export const EARLY = HOUR;            // how early check-in opens
export const ON_TO_NEXT = 15 * MIN;   // the next shift of someone on site starts this soon: no second scan needed

const RANK = { red: 3, yellow: 2, green: 1, none: 0 };
/**
 * Two separate questions, never mixed. A shift under way: is everyone here? A shift ahead: will it be covered?
 * A shift that is short is never an alarm: it waits for its people, then fills up with every check-in.
 * Red is kept for someone asking for help: an urgent alert or a reported problem that needs help now.
 */
export const LABEL = {
  live: { yellow: 'Filling up', green: 'Running' },
  upcoming: { yellow: 'Needs people', green: 'Ready' },
  ended: { none: 'Ended' },
};
export const labelOf = st => (st?.phase === 'live' && st.level === 'yellow' && !st.present ? 'Waiting' : '') || LABEL[st?.phase]?.[st.level] || 'Nothing scheduled';

export const overlaps = (a, b) => a.start < b.end && b.start < a.end;

export function phase(shift, now) {
  if (now >= shift.end) return 'ended';
  return now >= shift.start ? 'live' : 'upcoming';
}

/** Does this assignment still fill a spot? No-shows and people who left early do not. */
export function covers(a, shift, now) {
  if (a.noShow) return false;
  return !(a.checkedOutAt && now < shift.end);
}

export const isPresent = a => !!a.checkedInAt && !a.checkedOutAt && !a.noShow;

/** Reasons offered when something comes up. Shown to organizers only, never to other volunteers. */
export const URGENT_REASONS = ['I am ill', 'Family emergency', 'Transport problem', 'Something else'];
/** Problems on site that an organizer has to solve. [key, label, icon] */
export const INCIDENT_KINDS = [
  ['injury', 'Injury or first aid', 'heart'], ['safety', 'Safety risk', 'triangle-alert'], ['supplies', 'Supplies running out', 'inbox'],
  ['broken', 'Something broken', 'settings-2'], ['lost', 'Lost person or item', 'search'], ['other', 'Something else', 'flag'],
];
export const kindOfIncident = key => INCIDENT_KINDS.find(k => k[0] === key) || INCIDENT_KINDS.at(-1);

/** Someone raised an urgent alert for this assignment, so its spot is open again. */
export const isUrgent = a => !!a.urgentAt;
/** Shifts volunteers are asked to step in for: short, and under way, about to start or opened by an urgent alert. */
export function urgentShifts(state, now) {
  return state.shifts.filter(s => phase(s, now) !== 'ended' && shiftStatus(s, state.assignments, now).open > 0
    && (s.start - now <= SOON || state.assignments.some(a => a.shiftId === s.id && isUrgent(a))));
}

/** When this person should have arrived. Someone called in mid-shift is not late from the start. */
export const dueAt = (a, shift) => Math.max(shift.start, a.created || 0);

export function isLate(a, shift, now) {
  return !a.checkedInAt && !a.noShow && phase(shift, now) === 'live' && now >= dueAt(a, shift) + GRACE;
}

/**
 * Why an organizer replaces someone, as it can honestly be said at this moment: [key, label, what it means].
 * The first is the likely one. Only "did not come" counts against the person, and only once they are late:
 * before that nobody can know they will not come.
 */
export function replaceReasons(a, shift, now) {
  const late = isLate(a, shift, now), mins = Math.floor((now - dueAt(a, shift)) / MIN);
  const reasons = [
    ['cant', 'They told us they cannot come', 'Ill, an emergency, a travel problem. It is not held against them.'],
    ['plan', 'Change of plans', 'Your decision, for example they are needed elsewhere. It is not held against them.'],
  ];
  return late ? [['noshow', 'Did not come', `${mins} min late and not checked in. It counts as a missed shift.`], ...reasons] : reasons;
}

/** Did not come: an organizer said so, or the shift ended without a check-in. */
export const isMissed = (a, shift, now) => a.noShow || (!a.checkedInAt && phase(shift, now) === 'ended');

const spots = n => `${n} open ${n === 1 ? 'spot' : 'spots'}`;

export function shiftStatus(shift, assignments, now) {
  const mine = assignments.filter(a => a.shiftId === shift.id);
  const filled = mine.filter(a => covers(a, shift, now)).length;
  const present = mine.filter(isPresent).length;
  const late = mine.filter(a => isLate(a, shift, now)).length;
  const open = Math.max(0, shift.needed - filled);
  const ph = phase(shift, now);
  const out = { phase: ph, needed: shift.needed, filled, present, late, open };
  if (ph === 'ended') return { ...out, open: 0, level: 'none', reason: 'Ended' };

  if (ph === 'live' && now >= shift.start + GRACE) {
    const missing = shift.needed - present;
    if (missing <= 0) return { ...out, level: 'green', reason: 'Everyone is here' };
    return {
      ...out,
      level: 'yellow',
      reason: present ? `${present} of ${shift.needed} here now` : 'Waiting for the first person',
    };
  }
  if (!open) return { ...out, level: 'green', reason: ph === 'live' ? 'Just started, people are arriving' : 'Everyone is assigned' };
  if (ph === 'live') return { ...out, level: 'yellow', reason: `${spots(open)}, just started` };
  return { ...out, level: 'yellow', reason: spots(open) };
}

/** A post right now (`now`, the worst shift under way) and what comes after it (`next`), each with its own status. */
export function postStatus(post, state, now) {
  const shifts = state.shifts.filter(s => s.postId === post.id).sort((a, b) => a.start - b.start);
  const rows = shifts.map(shift => ({ shift, ...shiftStatus(shift, state.assignments, now) }));
  const active = rows.filter(r => r.phase !== 'ended');
  const worst = list => list.reduce((w, r) => (w && RANK[w.level] >= RANK[r.level] ? w : r), null);
  const live = worst(active.filter(r => r.phase === 'live')), ahead = active.filter(r => r.phase === 'upcoming');
  const next = worst(ahead.filter(r => r.shift.start === ahead[0].shift.start));
  return { rows, now: live, next, focus: live || next, level: (live || next)?.level || 'none', open: active.reduce((n, r) => n + r.open, 0),
    reason: (live || next)?.reason || (shifts.length ? 'All shifts have ended' : 'No shifts yet') };
}

export const byUrgency = (a, b) => RANK[b.level] - RANK[a.level];

/** Finished shifts that still need stars from an organizer, oldest first. */
export const toRate = state => state.assignments.filter(a => !a.rating && a.checkedOutAt && verified(a, state.shifts.find(s => s.id === a.shiftId))).sort((a, b) => a.checkedOutAt - b.checkedOutAt);

/**
 * Alerts are derived, never stored, so each one clears itself once the problem is fixed.
 * `when` says where it belongs: 'now' is a problem in the current operation, 'next' a warning about a shift
 * that has not started, 'desk' is paperwork that can wait.
 */
export function buildAlerts(state, now) {
  const out = [];
  const person = new Map(state.people.map(p => [p.id, p]));
  const post = new Map(state.posts.map(p => [p.id, p]));
  for (const shift of state.shifts) {
    const st = shiftStatus(shift, state.assignments, now);
    if (st.phase === 'ended') continue;
    const base = { when: st.phase === 'live' ? 'now' : 'next', shiftId: shift.id, postId: shift.postId, postName: post.get(shift.postId)?.name, at: shift.start };
    // An urgent alert stands in for the gap it opened, until the spot is filled again or the shift ends.
    // Once someone has been given the spot (put on this shift at or after the alert), the alert has been answered.
    const answered = x => state.assignments.some(y => y.shiftId === shift.id && y.id !== x.id && !y.noShow && (y.created || 0) >= x.urgentAt);
    const urgent = st.open ? state.assignments.filter(x => x.shiftId === shift.id && isUrgent(x) && !answered(x)) : [];
    if (st.open && !urgent.length) out.push({ ...base, key: `gap-${shift.id}`, type: 'gap', level: 'yellow', open: st.open, phase: st.phase });
    for (const a of state.assignments.filter(x => x.shiftId === shift.id)) {
      const p = person.get(a.personId);
      if (urgent.includes(a)) {
        out.push({ ...base, key: `urgent-${a.id}`, type: 'urgent', level: st.phase === 'live' ? 'red' : 'yellow', assignmentId: a.id, person: p, reason: a.urgentReason, by: a.urgentBy, raisedAt: a.urgentAt, left: !!a.checkedInAt, open: st.open, phase: st.phase });
      }
      if (isLate(a, shift, now)) {
        out.push({ ...base, key: `late-${a.id}`, type: 'late', level: 'yellow', assignmentId: a.id, person: p, minutes: Math.floor((now - dueAt(a, shift)) / MIN) });
      }
      if (a.wantsCover && !a.checkedInAt && !a.noShow && st.phase === 'upcoming') {
        out.push({ ...base, key: `cover-${a.id}`, type: 'cover', level: 'yellow', assignmentId: a.id, person: p });
      }
    }
  }
  // Reported problems stay until an organizer marks them solved. "Needs help now" is red.
  for (const i of state.incidents || []) {
    if (i.status === 'solved') continue;
    out.push({ when: 'now', key: `incident-${i.id}`, type: 'incident', level: i.urgent ? 'red' : 'yellow', incident: i, postId: i.postId, postName: state.posts.find(p => p.id === i.postId)?.name, at: i.at });
  }
  if (now < state.event.end) {
    for (const p of state.posts) {
      if (!state.shifts.some(s => s.postId === p.id)) {
        out.push({ when: 'desk', key: `empty-${p.id}`, type: 'empty', level: 'none', postId: p.id, postName: p.name, at: state.event.start });
      }
    }
    const pending = state.people.filter(p => p.status === 'pending').length;
    if (pending) out.push({ when: 'desk', key: 'pending', type: 'pending', level: 'none', count: pending, at: Infinity });
  }
  // The current operation first. In each group, a person who just dropped out or a problem marked "needs help now" leads.
  const ORDER = { now: 0, next: 1, desk: 2 }, first = a => a.type === 'urgent' || (a.type === 'incident' && a.level === 'red');
  return out.sort((a, b) => ORDER[a.when] - ORDER[b.when] || first(b) - first(a) || byUrgency(a, b) || a.at - b.at);
}

/**
 * Can `person` work `shift`? `blocks` can never be overridden, `warnings` need a confirmation.
 * `ignoreId` is an assignment being moved or replaced by this one.
 */
export function checkAssign(state, person, shift, now, ignoreId = null) {
  const blocks = [], warnings = [];
  const others = state.assignments.filter(a => a.id !== ignoreId);
  if (person.status !== 'approved') blocks.push(`${person.name} is not approved yet`);
  if (phase(shift, now) === 'ended') blocks.push('This shift has ended');
  if (others.some(a => a.shiftId === shift.id && a.personId === person.id)) {
    blocks.push(`${person.name} is already on this shift`);
  } else {
    const clash = findClash(state, person, shift, now, ignoreId);
    if (clash) blocks.push(`${person.name} is already at ${clash} at that time`);
  }
  if (others.filter(a => a.shiftId === shift.id && covers(a, shift, now)).length >= shift.needed) {
    blocks.push('This shift is already full');
  }
  if (!available(person, shift)) warnings.push(`${person.name} said they are not available for this whole shift`);
  else if (unclear(person)) warnings.push(`${person.name} wrote “${person.availText}” about when they are available`);
  if ((state.fillRejections || []).includes(pairKey(person.id, shift.id))) warnings.push(`${person.name} said they cannot do this shift`);
  else if (guessed(person)) warnings.push(`${person.name}'s times were read from “${person.availText}” with a guess, and they have not confirmed them yet`);
  return { blocks, warnings };
}

/** A person who said no to one shift: kept in fill_rejections, so they are not offered it again. */
export const pairKey = (personId, shiftId) => `pair:${personId}:${shiftId}`;
/** Imported availability is in the person's own words, so someone has to read it until times are set. */
export const unclear = p => !!p.availText && !p.availSlots?.length && p.availStart == null && p.availEnd == null;
/** Imported volunteers that a clean-up may remove: no login, no shifts, and they never confirmed their details. */
export const removable = state => {
  const busy = new Set(state.assignments.map(a => a.personId));
  return state.people.filter(p => (p.importBatch || p.availText) && !p.hasLogin && !p.confirmedAt && !busy.has(p.id));
};
/** Times read from what they wrote, where the reader had to fill something in, and nobody has confirmed them. */
export const guessed = p => p.availStatus === 'assumed' && !!p.availSlots?.length;

export function findClash(state, person, shift, now, ignoreId = null) {
  for (const a of state.assignments) {
    if (a.personId !== person.id || a.id === ignoreId || a.shiftId === shift.id) continue;
    const s = state.shifts.find(x => x.id === a.shiftId);
    if (s && covers(a, s, now) && overlaps(s, shift)) return state.posts.find(p => p.id === s.postId).name;
  }
  return (person.busy || []).find(b => overlaps(b, shift))?.label || null;
}

/** Free for the whole shift: inside one of their time slots when they have several, else inside their from/until. */
export const available = (p, shift) => (p.availSlots?.length
  ? p.availSlots.some(s => s.start <= shift.start && s.end >= shift.end)
  : (p.availStart == null || p.availStart <= shift.start) && (p.availEnd == null || p.availEnd >= shift.end));

export function assignedHours(state, personId) {
  return state.assignments
    .filter(a => a.personId === personId && !a.noShow)
    .reduce((h, a) => {
      const s = state.shifts.find(x => x.id === a.shiftId);
      return h + (s ? (s.end - s.start) / HOUR : 0);
    }, 0);
}

/** People who could take this shift: available first, then those who asked for this post, then least loaded. */
export function candidates(state, shift, now, ignoreId = null) {
  return state.people
    .map(person => ({
      person,
      ...checkAssign(state, person, shift, now, ignoreId),
      prefers: person.preferredPostId === shift.postId,
      hours: assignedHours(state, person.id),
    }))
    .filter(c => !c.blocks.length)
    .sort((a, b) => a.warnings.length - b.warnings.length || b.prefers - a.prefers || a.hours - b.hours || a.person.name.localeCompare(b.person.name));
}

/** The shift a person standing at the desk is here for. */
export function relevantAssignment(state, personId, now) {
  const mine = state.assignments
    .filter(a => a.personId === personId && !a.noShow)
    .map(a => ({ a, shift: state.shifts.find(s => s.id === a.shiftId) }))
    .sort((x, y) => x.shift.start - y.shift.start);
  return mine.find(m => isPresent(m.a))
    || mine.find(m => !m.a.checkedInAt && now >= m.shift.start - EARLY && now < m.shift.end)
    || null;
}

/**
 * What it means when this volunteer scans the check-in code right now, so the scan can do the rest by itself.
 * in: check them in. back: they were marked as missing but came after all, and the spot is still free.
 * here: already checked in. replaced: the spot was given away. early: `shift` has not opened yet. refused, none.
 * off: an organizer took them off after they had checked in. A scan never overrules that, only an organizer puts them back.
 */
export function deskCheck(state, person, now) {
  if (person.status !== 'approved') return { kind: 'refused' };
  const m = relevantAssignment(state, person.id, now);
  if (m) return { kind: isPresent(m.a) ? 'here' : 'in', ...m };
  const mine = state.assignments.filter(a => a.personId === person.id).map(a => ({ a, shift: state.shifts.find(s => s.id === a.shiftId) }))
    .filter(x => now < x.shift.end).sort((x, y) => x.shift.start - y.shift.start);
  const off = mine.find(x => (x.a.noShow || x.a.checkedOutAt) && now >= x.shift.start - EARLY);
  if (off?.a.checkedOutAt && !off.a.urgentAt) return { kind: 'off', ...off };
  if (off) return { kind: shiftStatus(off.shift, state.assignments, now).open && !findClash(state, person, off.shift, now) ? 'back' : 'replaced', ...off };
  const next = mine.find(x => !x.a.noShow && !x.a.checkedInAt);
  return next ? { kind: 'early', ...next } : { kind: 'none' };
}
