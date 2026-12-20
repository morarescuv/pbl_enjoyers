import { $, html, api, clock, day, span, when, duration, toInput, fromInput, withTimes, toast, openDialog, ask, onSubmit, drawQr, copy, mark, face, gateArt, wireCrowd, cheer, passwordField, wirePassword, address, setBase } from './lib.js';
import { HOUR, MIN, EARLY, labelOf, shiftStatus, postStatus, byUrgency, buildAlerts, kindOfIncident, checkAssign, candidates, covers, phase, isPresent, isLate, isMissed, isUrgent, dueAt, assignedHours, unclear, toRate, replaceReasons, removable } from '/shared/rules.js';
import { verified } from '/shared/rewards.js';
import { decode, parseCsv, guessFields, toPeople, complete, looksLikePerson, FIELDS } from '/shared/csv.js';
import { guessShiftFields, shiftsComplete, toShifts, fitEvent, SHIFT_FIELDS } from '/shared/shifts.js';
import { applyPage, herePage, passPage, remember } from './volunteer.js';
import { icon } from './icons.js';
import { scene, settle, thing } from './art.js';
import { reportDialog, solveDialog } from './incident.js';
import { FILL_MODES, plan } from '/shared/planner.js';
import { calendar, daySwitch, eventDays, onDay, tile as tileOf } from './calendar.js';
import { badgeOf, levelCard, medal, star, stats } from './rewards.js';

const app = $('#app');
const VIEWS = { dashboard: 'Dashboard', schedule: 'Schedule', volunteers: 'Volunteers', history: 'History' };
const S = { user: null, events: [], ev: null, view: 'dashboard', open: new Set(), allAlerts: false, day: null, only: false, bench: false, picked: null, pq: '', vq: '', vf: 'all', dash: null, rating: [], allNext: false, allFree: false, hq: '', hk: '', hp: '', log: [], more: false, offline: false };
let panel = null;      // the open shift/person dialog, re-rendered when data changes
let dragging = null;
let stream = null;

// ---- small lookups ----
const byId = (list, id) => list.find(x => x.id === Number(id));
const postOf = shift => byId(S.ev.posts, shift.postId);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const SIGN = { red: 'octagon-alert', yellow: 'triangle-alert', green: 'circle-check', none: 'circle-minus' };
const badge = (level, label, sign = SIGN[level]) => html`<span class="badge ${level}">${icon(sign, 15)}${label}</span>`;
/** The chip of a shift. Its words say whether it is about now or about later. */
const signOf = st => (st.phase === 'live' && st.level === 'yellow' ? 'clock' : SIGN[st.level]);
const chip = st => badge(st.level, labelOf(st), signOf(st));
const MOOD = { here: 'happy', done: 'happy', late: 'worried', gone: 'away', left: 'away' };
const avatar = (name, kind = '') => html`<span class="av ${kind}" aria-hidden="true">${face(name, MOOD[kind])}</span>`;
/** Each post keeps one colour on every screen. */
const tile = post => tileOf(post.name, S.ev.posts.findIndex(p => p.id === post.id));
const kindOf = (a, shift) => (isUrgent(a) || isMissed(a, shift, Date.now()) ? 'gone' : isPresent(a) ? 'here' : a.checkedOutAt ? (a.checkedOutAt >= shift.end ? 'done' : 'left') : isLate(a, shift, Date.now()) ? 'late' : 'due');

/** One face per spot: smiling with a tick = here, plain = expected, worried = late, dashed and empty = open. */
function spots(shift, st) {
  const order = ['here', 'left', 'due', 'late'];
  const mine = S.ev.assignments.filter(a => a.shiftId === shift.id && covers(a, shift, Date.now()))
    .map(a => ({ kind: kindOf(a, shift), name: byId(S.ev.people, a.personId).name })).sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const all = [...mine.map(m => avatar(m.name, m.kind)), ...Array.from({ length: Math.max(0, shift.needed - mine.length) }, () => html`<span class="av open"></span>`)];
  const label = `${st.filled} of ${shift.needed} spots filled, ${st.present} here now${st.late ? `, ${st.late} late` : ''}`;
  return html`<span class="spots" role="img" aria-label="${label}" title="${mine.map(m => m.name).join(', ') || 'Nobody assigned'}">${all.slice(0, 8)}${all.length > 8 ? html`<span class="more">+${all.length - 8}</span>` : ''}</span>`;
}

// ---- people on a shift ----
const MODE_HINT = {
  off: 'You fill gaps yourself, with Find people',
  suggest: 'The best change for each gap waits on the dashboard. Approve it, or ask for another',
  auto: 'Gaps under way or starting within 2 hours are filled at once and you are told. Later gaps wait for your approval',
};
function attendance(a, shift) {
  const now = Date.now();
  if (isUrgent(a)) return { text: a.checkedInAt ? `Had to leave ${clock(a.checkedOutAt)}: ${a.urgentReason}` : `Can't come: ${a.urgentReason}`, cls: 'bad' };
  if (a.noShow) return { text: 'Did not come', cls: 'bad' };
  if (a.checkedOutAt) return a.checkedOutAt >= shift.end ? { text: `Worked ${span(a.checkedInAt, a.checkedOutAt)}`, cls: 'ok' } : { text: `Left at ${clock(a.checkedOutAt)}`, cls: '' };
  if (a.checkedInAt) return { text: `Here since ${clock(a.checkedInAt)}`, cls: 'ok' };
  if (isLate(a, shift, now)) return { text: `${duration(now - dueAt(a, shift))} late`, cls: 'bad' };
  if (a.wantsCover && phase(shift, now) === 'upcoming') return { text: 'Wants a replacement', cls: 'warn' };
  if (!a.ack && a.placedBy) return { text: 'Placed for you, asked to confirm', cls: 'warn' };
  return phase(shift, now) === 'ended' ? { text: 'Did not check in', cls: 'bad' } : { text: 'Expected', cls: '' };
}
/** Five stars for a finished shift. Tapping the same star again removes them. */
const rateStars = (a, shift) => verified(a, shift) && html`<span class="stars" role="group" aria-label="Stars for this shift">${[1, 2, 3, 4, 5].map(n => html`<button data-act="rate" data-id="${a.id}" data-n="${n}" class="${n <= (a.rating || 0) ? 'on' : ''}" aria-pressed="${a.rating === n}" aria-label="${n} of 5 stars">${star(22)}</button>`)}</span>`;
/** A small menu for what is rarely needed. `id` keeps it open while the page refreshes. */
const more = (id, label, items, { text = '', cls = '' } = {}) => (items.some(Boolean) ? html`<details class="pop ${cls}" id="${id}"><summary class="btn sm ${text ? '' : 'dots'}" ${text ? '' : html`aria-label="${label}" title="${label}"`}>${text || icon('ellipsis', 20)}</summary><div>${items}</div></details>` : '');
/** Routine is automatic: volunteers check themselves in, the end of the shift checks them out. What is left is taking someone off, and corrections. */
function personActions(a, shift) {
  const now = Date.now(), ph = phase(shift, now), name = byId(S.ev.people, a.personId).name, b = (act, label, cls = '') => html`<button class="sm ${cls}" data-act="${act}" data-id="${a.id}">${label}</button>`;
  const menu = (...items) => more(`more-${a.id}`, `More for ${name}`, items);
  if (ph === 'ended') return isMissed(a, shift, now) ? [b('confirm', 'Was here')] : [rateStars(a, shift), menu(a.checkedOutAt < shift.end && b('undo', 'Stayed until the end'), b('noshow', 'Was not here'))];
  if (isPresent(a)) return [b('out', 'Remove')];
  if (a.checkedOutAt || a.noShow) return [b('undo', 'Put back')];
  const hand = now >= shift.start - EARLY && b('in', 'Check in by hand'), off = b(ph === 'upcoming' ? 'unassign' : 'noshow', 'Remove');
  return isLate(a, shift, now) ? [b('replace', 'Replace', 'primary'), menu(hand, off)] : [off, menu(b('replace', 'Replace'), hand)];
}
function personRow(a, shift, actions, big = false) {
  const p = byId(S.ev.people, a.personId), st = attendance(a, shift);
  return html`<li>${avatar(p.name, kindOf(a, shift))}<div class="who">${big ? html`<b>${p.name}</b>` : html`<button class="link" data-act="person" data-id="${p.id}">${p.name}</button>`}
    <span class="state ${st.cls}">${st.text}</span>${st.cls === 'bad' && p.phone ? html`<a class="tel" href="tel:${p.phone}">${icon('phone', 14)}${p.phone}</a>` : ''}</div><div class="row">${actions}</div></li>`;
}
function roster(shift) {
  const mine = S.ev.assignments.filter(a => a.shiftId === shift.id);
  return mine.length ? html`<ul class="roster">${mine.map(a => personRow(a, shift, personActions(a, shift)))}</ul>` : html`<p class="hint">Nobody assigned yet.</p>`;
}

// ---- dashboard ----
const empty = (name, title, text, action = '') => html`<section class="empty">${thing(name, 128)}<h1>${title}</h1><p>${text}</p>${action}</section>`;
const setUp = () => html`<div class="row setup"><button class="primary big" data-act="new-post">${icon('plus')}Add a post</button><button class="big" data-act="import-shifts">${icon('upload')}Import shifts</button></div>`;
function dashboard() {
  const now = Date.now(), { posts } = S.ev;
  if (!posts.length) return empty('tent', 'Set up your first post', 'A post is a place that needs people, such as Registration or Parking.', setUp());
  const rows = posts.map(post => ({ post, ...postStatus(post, S.ev, now) }));
  const live = rows.filter(r => r.now), cards = [...rows].sort((a, b) => !!b.now - !!a.now || byUrgency(a, b) || (a.focus?.shift.start ?? Infinity) - (b.focus?.shift.start ?? Infinity));
  const ahead = rows.filter(r => r.next).sort((a, b) => a.next.shift.start - b.next.shift.start || byUrgency(a.next, b.next));
  const alerts = buildAlerts(S.ev, now), of = w => alerts.filter(a => a.when === w), problems = of('now'), desk = of('desk');
  // One screen: the posts, and next to them one list at a time. On a phone the posts are the third tab.
  const tab = S.dash || (live.length || problems.length || !ahead.length ? 'now' : 'next'), short = ahead.reduce((n, r) => n + r.next.open, 0);
  const tabs = [['now', 'Now', problems.length, toneOf(problems)], ['next', 'Next', short, short ? 'yellow' : 'green'], ['posts', 'Posts', posts.length, 'none']];
  return html`${hero(now, live, ahead, problems)}
  ${filledNews()}
  <div class="dash on-${tab}">
    <div class="seg" role="group" aria-label="What to show">${tabs.map(([k, l, n, tone]) => html`<button class="t-${k}" data-act="dash" data-id="${k}" aria-pressed="${tab === k}">${l}${n ? html`<span class="n ${{ red: 'alarm', yellow: 'heed' }[tone] || ''}">${n}<span class="sr">${{ now: ' to look at', next: ' people missing', posts: '' }[k]}</span></span>` : ''}</button>`)}</div>
    <section class="d-posts" aria-labelledby="z-posts"><div class="head"><h2 id="z-posts">Posts<span class="count">${posts.length}</span></h2><div class="row"><button class="sm quiet" data-act="import-shifts">${icon('upload', 18)}Import shifts</button><button class="sm" data-act="new-post">${icon('plus', 18)}Add a post</button></div></div>
      <div class="posts">${cards.map(postCard)}</div></section>
    <section class="d-now" aria-label="Current shift">${queue(problems, 'allAlerts', 'now') || html`<p class="calm good">${face(S.ev.event.name, 'happy')}${live.length ? 'All quiet. Nothing needs you right now.' : 'No shift is running.'}</p>`}
      <button class="sm quiet report" data-act="report">${icon('flag', 16)}Report a problem</button></section>
    <section class="d-next" aria-label="Next shift">${ahead.length ? upcoming(now, ahead, of('next')) : html`<p class="calm">${thing('moon', 52)}Nothing more is planned.</p>`}</section>
    ${desk.length ? html`<section class="desk" aria-label="When you have a minute">${desk.map(deskItem)}</section>` : ''}
  </div>`;
}
const toneOf = problems => (problems.some(a => a.level === 'red') ? 'red' : problems.length ? 'yellow' : 'green');
/** The state of the operation right now, in one sentence. What comes next has its own line and can never turn it red. */
function hero(now, live, ahead, problems) {
  const { event } = S.ev, over = now >= event.end, tone = live.length || problems.length ? toneOf(problems) : 'none', next = ahead[0]?.next;
  const short = ahead.reduce((n, r) => n + r.next.open, 0);
  const head = tone === 'red' ? 'Someone needs help now' : tone === 'yellow' ? `Running, ${plural(problems.length, 'thing')} to look at`
    : tone === 'green' ? 'Everything is running' : over ? 'All done, thank you all' : now < event.start ? `Starts in ${duration(event.start - now)}` : next ? `A break until ${clock(next.shift.start)}` : 'Nothing more is planned';
  const running = live.flatMap(r => r.rows).filter(x => x.phase === 'live'), here = running.reduce((n, x) => n + x.present, 0), due = running.reduce((n, x) => n + x.needed, 0);
  // The people who are here play on: a ball while shifts run, a nap while nothing does, and they stop when someone needs help.
  const crew = [...new Set(S.ev.assignments.filter(a => isPresent(a) && phase(byId(S.ev.shifts, a.shiftId), now) === 'live').map(a => byId(S.ev.people, a.personId).name))];
  return html`<section class="hero play"><div class="say"><div><p class="when">${over ? 'This event has ended' : now < event.start ? when(event.start, event.end) : `Event ends at ${clock(event.end)}`}</p><h1>${head}</h1></div>
    <div class="pair">${due ? html`<div><span>Now</span><b>${here} of ${due} here</b><div class="meter" aria-hidden="true"><i style="width:${Math.min(100, (here / due) * 100)}%"></i></div></div>` : ''}
      ${next ? html`<div><span>Next, ${next.shift.start - now < 18 * HOUR ? clock(next.shift.start) : day(next.shift.start)}</span><b>${short ? `${plural(short, 'person', 'people')} missing` : 'Ready'}</b><small class="${short ? 'warn' : 'ok-text'}">${icon(SIGN[short ? 'yellow' : 'green'], 15)}${short ? 'Time to plan' : 'Everyone is assigned'}</small></div>` : ''}</div></div>${scene({ red: 'wait', yellow: 'ball', green: 'ball', none: over ? 'sway' : 'doze' }[tone], crew)}</section>`;
}
/** Problems or warnings as cards, with a ready suggestion in place of a bare gap where there is one. */
function queue(alerts, flag, zone) {
  const plans = proposals().map((r, i) => ({ r, i })).filter(({ r }) => r.option && (phase(r.shift, Date.now()) === 'live') === (zone === 'now'));
  const cards = [...alerts.filter(a => !plans.some(({ r }) => (a.type === 'gap' && !r.late && r.shift.id === a.shiftId) || (a.type === 'late' && r.late?.id === a.assignmentId))).map(alertRow), ...plans.map(({ r, i }) => planRow(r, i))];
  if (!cards.length) return '';
  return html`<ul class="queue">${S[flag] ? cards : cards.slice(0, 3)}</ul>${cards.length > 3 ? html`<button class="quiet sm showall" data-act="flip" data-id="${flag}">${S[flag] ? 'Show fewer' : `Show ${cards.length - 3} more`}</button>` : ''}`;
}
/** The next shift at every post: who is planned and where people are missing. A warning, never an alarm. */
function upcoming(now, ahead, warnings) {
  const first = ahead[0].next.shift.start, shown = S.allNext ? ahead : ahead.slice(0, 5), listed = new Set(ahead.map(r => r.next.shift.id));
  const later = ahead.flatMap(r => r.rows).filter(x => x.phase === 'upcoming' && !listed.has(x.shift.id)).reduce((n, x) => n + x.open, 0);
  return html`<p class="starts">${icon('clock', 18)}Next shift in ${duration(first - now)}</p>
    <ul class="ahead panel">${shown.map(({ post, next: st }) => html`<li><time>${st.shift.start - now < 18 * HOUR ? '' : html`<small>${day(st.shift.start)}</small>`}${clock(st.shift.start)}</time>${tile(post)}<button class="link" data-act="shift" data-id="${st.shift.id}">${post.name}</button>${spots(st.shift, st)}
      ${st.open ? html`<button class="sm need" data-act="shift" data-id="${st.shift.id}" aria-label="Find ${plural(st.open, 'person', 'people')} for ${post.name}">${icon('user-plus', 16)}Find ${st.open}</button>` : chip(st)}</li>`)}</ul>
    ${ahead.length > 5 ? html`<button class="quiet sm showall" data-act="flip" data-id="allNext">${S.allNext ? 'Show fewer' : `Show all ${ahead.length}`}</button>` : ''}
    ${queue(warnings.filter(a => a.type !== 'gap'), 'allPlans', 'next')}
    ${later ? html`<p class="hint later">${plural(later, 'more spot')} to fill later on. <button class="link" data-act="gaps">Open the schedule</button></p>` : ''}`;
}
function deskItem(a) {
  const [art, text, act, id] = { empty: () => ['calendar', `${a.postName} has no shifts`, 'new-shift', a.postId], pending: () => ['letter', `${plural(a.count, 'application')} to review`, 'review-pending', ''] }[a.type]();
  return html`<button data-act="${act}" data-id="${id}">${thing(art, 44)}<b>${text}</b>${icon('arrow-right', 18)}</button>`;
}
// ---- automatic filling: the best change for each gap, and what was done by itself ----
let planned = { ev: null, rows: [] };
const proposals = () => {
  // A late volunteer nobody can replace stays in the Action center as late; only real proposals are listed for them.
  if (planned.ev !== S.ev) planned = { ev: S.ev, rows: S.ev.event.fillMode === 'off' ? [] : plan(S.ev, Date.now()).filter(r => r.option || !r.late) };
  return planned.rows;
};
function filledNews() {
  const seen = +localStorage.getItem(`auto-seen:${S.ev.event.id}`) || 0, news = (S.ev.autoNews || []).filter(n => n.id > seen);
  return news.length ? html`<div class="done-auto"><span class="disc">${icon('user-check', 20)}</span><div class="txt"><b>Filled automatically</b><ul>${news.map(n => html`<li><time>${clock(n.at)}</time>${withTimes(n.text.replace(/^filled a gap: /, '').replace(/\. Why: .*$/, ''))}</li>`)}</ul></div><button class="sm" data-act="auto-seen" data-id="${news[0].id}">Got it</button></div>` : '';
}
function planRow(r, i) {
  const s = r.shift, where = `${byId(S.ev.posts, s.postId).name}, ${when(s.start, s.end)}`, soon = s.start <= Date.now() ? 'under way' : `starts in ${duration(s.start - Date.now())}`;
  const o = r.option, who = id => byId(S.ev.people, id);
  const steps = o.steps.map(x => {
    const p = who(x.personId), to = byId(S.ev.shifts, x.shiftId), from = x.fromShiftId && byId(S.ev.shifts, x.fromShiftId);
    const late = x.replaceId && byId(S.ev.people, byId(S.ev.assignments, x.replaceId).personId);
    if (late) return html`<li>${face(p.name, 'happy')}<span><b>${p.name}</b> replaces ${late.name} at ${byId(S.ev.posts, to.postId).name} ${span(to.start, to.end)}</span></li>`;
    return html`<li>${face(p.name, 'happy')}<span>${from ? html`<b>${p.name}</b> moves from ${byId(S.ev.posts, from.postId).name} ${span(from.start, from.end)} to ${byId(S.ev.posts, to.postId).name}` : html`<b>${p.name}</b> takes ${byId(S.ev.posts, to.postId).name} ${span(to.start, to.end)}`}</span></li>`;
  });
  const label = { fill: 'Best match', swap: 'Swap', 'shift-gap': 'Move the gap later', replace: 'Replace late' }[o.kind];
  return html`<li class="plan"><div class="plan-head"><span class="disc">${icon(o.kind === 'fill' ? 'user-plus' : 'repeat-2', 20)}</span><div class="txt"><b>${where}</b><span>${soon[0].toUpperCase()}${soon.slice(1)}</span></div><span class="tag">${label}</span></div>
    <ul class="moves">${steps}</ul><details id="why-${o.sig}"><summary>Why</summary><ul class="reasons">${o.why.slice(0, 5).map(w => html`<li>${w}</li>`)}${(o.cons || []).map(w => html`<li class="con">${w}</li>`)}</ul></details>
    <div class="row"><button class="sm primary" data-act="fp-approve" data-id="${i}">${icon('check', 16)}Approve</button><button class="sm" data-act="fp-reject" data-id="${i}">Another option</button></div></li>`;
}
function alertRow(a) {
  const shift = a.shiftId && byId(S.ev.shifts, a.shiftId), where = shift && `${a.postName}, ${when(shift.start, shift.end)}`;
  const b = (act, id, label, cls = '') => html`<button class="sm ${cls}" data-act="${act}" data-id="${id}">${label}</button>`;
  const tel = a.person?.phone ? html`<a class="btn sm" href="tel:${a.person.phone}" aria-label="Call ${a.person.name}, ${a.person.phone}">${icon('phone', 16)}${a.person.phone}</a>` : '';
  const v = {
    gap: () => ['user-plus', `${a.postName} needs ${plural(a.open, 'more person', 'more people')}`, `${when(shift.start, shift.end)}, ${a.phase === 'live' ? 'under way' : `starts in ${duration(shift.start - Date.now())}`}`, b('shift', a.shiftId, 'Find people', 'primary')],
    late: () => ['clock', `${a.person.name} is ${duration(a.minutes * MIN)} late`, where, [b('replace', a.assignmentId, 'Replace', 'primary'), tel]],
    cover: () => ['repeat-2', `${a.person.name} wants a replacement`, where, [b('replace', a.assignmentId, 'Replace', 'primary'), tel]],
    incident: () => {
      const i = a.incident, k = kindOfIncident(i.kind), by = byId(S.ev.people, i.personId), call = by?.phone ? html`<a class="btn sm" href="tel:${by.phone}" aria-label="Call ${by.name}, ${by.phone}">${icon('phone', 16)}${by.phone}</a>` : '';
      return [k[2], `${k[1]}${a.postName ? ` at ${a.postName}` : ''}`, `${/[.!?]$/.test(i.text) ? i.text : `${i.text}.`} Reported by ${i.reporter} at ${clock(i.at)}.${i.status === 'handling' ? ` ${i.handler} is on it.` : ''}`,
        [i.status === 'open' ? b('inc-take', i.id, "I'm on it", 'primary') : b('inc-solve', i.id, 'Solved', 'primary'), i.status === 'open' && b('inc-solve', i.id, 'Solved'), call]];
    },
    urgent: () => ['octagon-alert', `${a.person.name} ${a.left ? 'had to leave' : 'can\'t come'}: ${a.reason}`, `${where}, ${a.phase === 'live' ? 'under way' : `starts in ${duration(shift.start - Date.now())}`}. ${a.by === a.person.name ? 'Sent by them' : `Raised by ${a.by}`} at ${clock(a.raisedAt)}`, [b('shift', a.shiftId, 'Find people', 'primary'), tel]],
  }[a.type]();
  return html`<li class="alert ${a.level} ${a.type}"><span class="disc">${icon(v[0], 20)}</span><div class="txt"><b>${v[1]}</b><span>${v[2]}</span></div><div class="row">${v[3]}</div></li>`;
}
function postCard(r) {
  const { post, focus } = r, open = S.open.has(post.id), now = Date.now(), live = focus?.phase === 'live';
  return html`<article class="post ${r.level} ${open ? 'open' : ''}">
    <button class="face" data-act="toggle" data-id="${post.id}" aria-expanded="${open}">
      <span class="title">${tile(post)}<span><b>${post.name}</b>${post.location && html`<span>${icon('map-pin', 14)}${post.location}</span>`}</span></span>${focus ? chip(focus) : badge('none', 'No shifts')}
      ${focus ? html`${spots(focus.shift, focus)}<span class="num"><b>${live ? focus.present : focus.filled}<small>/${focus.needed}</small></b>${live ? 'here' : 'filled'}</span>` : ''}
      <span class="why">${r.reason}</span>
      ${focus ? html`<span class="slot">${icon('clock', 14)}${live ? `Now, ${span(focus.shift.start, focus.shift.end)}` : `Next, ${focus.shift.start - now < 18 * HOUR ? span(focus.shift.start, focus.shift.end) : when(focus.shift.start, focus.shift.end)}`}</span>` : ''}
      <span class="chev">${icon('chevron-down')}</span>
    </button>
    ${open ? html`<div class="body">${now < S.ev.event.end ? postCode(post) : ''}${post.notes && html`<p class="note">${post.notes}</p>`}
      <div class="shifts">${r.rows.map(x => html`<section class="shift ${x.level}"><header><button class="link" data-act="shift" data-id="${x.shift.id}">${when(x.shift.start, x.shift.end)}</button>
        <span class="state">${x.phase === 'ended' ? 'Ended' : x.reason}</span>${x.open ? html`<button class="sm primary" data-act="shift" data-id="${x.shift.id}">Fill ${plural(x.open, 'spot')}</button>` : ''}</header>
        ${x.phase === 'ended' && now - x.shift.end > HOUR ? '' : roster(x.shift)}</section>`)}</div>
      <footer class="row"><button data-act="new-shift" data-id="${post.id}">${icon('calendar-plus', 18)}Add shifts</button><button data-act="edit-post" data-id="${post.id}">${icon('pencil', 18)}Edit post</button><button data-act="post-history" data-id="${post.id}">${icon('history', 18)}History</button></footer></div>` : ''}
  </article>`;
}

// ---- schedule ----
// A day calendar: time runs down, one column per post, one face per person. Names appear on hover and in the panel.
function schedule() {
  const { event, posts, shifts, people } = S.ev, now = Date.now();
  if (!posts.length) return empty('calendar', 'No posts to schedule yet', 'Add a post and its shifts first, then choose who works on them.', setUp());
  const { days, key } = eventDays(event, shifts, S.day, now);
  const all = onDay(shifts, key), gaps = all.filter(s => shiftStatus(s, S.ev.assignments, now).open), shown = S.only ? gaps : all;
  const cols = S.only ? posts.filter(p => gaps.some(s => s.postId === p.id)) : posts;
  const picked = S.picked && byId(people, S.picked);
  const list = !S.bench ? [] : people.filter(p => p.status === 'approved' && p.name.toLowerCase().includes(S.pq.toLowerCase()))
    .map(p => ({ p, h: assignedHours(S.ev, p.id) })).sort((a, b) => a.h - b.h || a.p.name.localeCompare(b.p.name));
  return html`<div class="head page"><h1>Schedule</h1>
    ${daySwitch(days, key, now, day, (d, on, label) => html`<button data-act="day" data-id="${d}" aria-pressed="${on}">${label}</button>`)}
    <div class="calbar"><button class="tog" data-act="import-shifts">${icon('upload', 18)}Import shifts</button><button class="tog" data-act="only" data-id="${S.only ? 0 : 1}" aria-pressed="${S.only}"><i class="av open" aria-hidden="true"></i>Needs people<b>${gaps.length}</b></button><button class="tog people" data-act="bench" aria-pressed="${!!S.bench}">${icon('users', 18)}People</button></div></div>
  ${picked ? html`<p class="tip on">${avatar(picked.name)}<b>Where should ${picked.name.split(' ')[0]} go?</b><button class="sm" data-act="pick" data-id="${picked.id}">Cancel</button></p>` : ''}
  <div class="sched ${S.bench ? 'with' : ''}">
    ${S.only && !gaps.length ? html`<p class="calm good">${face(event.name, 'happy')}Every spot has someone.</p>` : calendar({ event, key, all, shown, posts: cols, now, block: (s, style) => calBlock(s, picked, style),
      head: p => html`${tile(p)}<b>${p.name}</b><button class="quiet" data-act="new-shift" data-id="${p.id}" aria-label="Add a shift to ${p.name}" title="Add a shift">${icon('plus', 16)}</button>` })}
    ${S.bench ? html`<aside class="panel bench"><label><span class="sr">Search people</span><span class="search">${icon('search', 18)}<input id="pq" type="search" placeholder="Drag someone in" value="${S.pq}" data-input="pq"></span></label>
      <ul class="plain">${list.map(({ p, h }) => html`<li><button class="chip" draggable="true" data-act="pick" data-id="${p.id}" data-person="${p.id}" aria-pressed="${S.picked === p.id}" title="${h ? `${+h.toFixed(1)} h scheduled` : 'No shifts yet'}">${avatar(p.name)}<b>${p.name}</b>${h ? '' : html`<span>Free</span>`}</button></li>`)}</ul>
      ${list.length ? '' : html`<p class="hint">${S.pq ? 'No match.' : 'No approved volunteers yet.'}</p>`}</aside>` : ''}</div>
  <ul class="key" aria-hidden="true">${[['yellow', 'Needs people'], ['green', 'All set']].map(([l, t]) => html`<li><span class="sig ${l}">${icon(SIGN[l], 14)}</span>${t}</li>`)}<li class="gap"></li><li><i class="av here"></i>Here</li><li><i class="av late"></i>Late</li><li><i class="av open"></i>Free spot</li></ul>`;
}
function calBlock(s, picked, style) {
  const now = Date.now(), st = shiftStatus(s, S.ev.assignments, now), post = postOf(s), ended = st.phase === 'ended';
  const why = picked && checkAssign(S.ev, picked, s, now).blocks;
  const mine = S.ev.assignments.filter(a => a.shiftId === s.id).map(a => ({ a, p: byId(S.ev.people, a.personId) }));
  const open = ended ? 0 : st.open, label = `${post.name}, ${when(s.start, s.end)}. ${st.reason}. ${mine.map(({ a, p }) => `${p.name}, ${attendance(a, s).text}`).join('. ')}`;
  return html`<div class="block c${S.ev.posts.indexOf(post) % 6} ${st.level} ${ended ? 'ended' : ''} ${why ? (why.length ? 'no' : 'yes') : ''}" style="${style}" data-shift="${s.id}"><div class="in">
    <button class="hit" data-act="block" data-id="${s.id}" aria-label="${label}" title="${why?.length ? why[0] : `${span(s.start, s.end)}, ${st.reason}`}"></button>
    <span class="top"><small>${span(s.start, s.end)}</small>${ended ? '' : html`<span class="sig ${st.level}">${icon(signOf(st), 14)}${st.level === 'green' ? '' : html`<span class="w">${labelOf(st)}</span>`}</span>`}</span>
    <span class="faces">${mine.map(({ a, p }) => html`<span data-act="block" data-id="${s.id}" draggable="${!(a.checkedInAt || a.noShow || ended)}" data-person="${p.id}" data-from="${a.id}" title="${p.name}, ${attendance(a, s).text}">${avatar(p.name, kindOf(a, s))}</span>`)}${Array.from({ length: Math.min(open, 12) }, () => html`<i class="av open">${icon('plus', 15)}</i>`)}</span></div></div>`;
}
async function assign(shiftId, personId, extra = {}) {
  const person = byId(S.ev.people, personId), shift = byId(S.ev.shifts, shiftId);
  const send = force => api('POST', `/shifts/${shiftId}/assign`, { personId: Number(personId), ...extra, force });
  try { await send(false); } catch (e) {
    if (!e.confirm) throw e;
    if (!await ask('Check their availability', `${e.message}. Assign them anyway?`, 'Assign anyway')) return false;
    await send(true);
  }
  toast(`${person.name} is on ${postOf(shift).name}, ${when(shift.start, shift.end)}`);
  return true;
}

/**
 * Replacing someone is not saying they did not come. The organizer says why, choosing from what can be true now:
 * "did not come" is only offered once they are late. Resolves to { reason, note }, or null when cancelled.
 */
function replaceReason(a, shift, next) {
  const was = byId(S.ev.people, a.personId), list = replaceReasons(a, shift, Date.now());
  return new Promise(done => {
    let answer = null;
    const d = openDialog(html`<h2>Why is ${was.name} replaced?</h2>
      <p class="hint">${next.name} takes the spot at ${postOf(shift).name}, ${when(shift.start, shift.end)}.</p>
      <form class="why-form"><fieldset><legend class="sr">Reason</legend>${list.map(([k, label, hint], i) => html`<label class="check choice"><input type="radio" name="reason" value="${k}" ${i ? '' : 'checked'}><span>${label}<span class="opt">${hint}</span></span></label>`)}</fieldset>
        <label>What happened <span class="opt">optional, kept in the history</span><input name="note" maxlength="120" placeholder="For example: ill, train cancelled"></label>
        <div class="row end"><button type="button" data-no>Cancel</button><button class="primary" type="submit">Replace ${was.name.split(/\s+/)[0]}</button></div></form>`, { cls: 'small', onClose: () => done(answer) });
    $('[data-no]', d).onclick = () => d.close();
    $('form', d).onsubmit = e => { e.preventDefault(); const f = new FormData(e.target); answer = { reason: f.get('reason'), note: f.get('note').trim() }; d.close(); };
  });
}

// ---- volunteers ----
const prefName = p => byId(S.ev.posts, p.preferredPostId)?.name || 'Anywhere';
/** Read from what people wrote (availability.js on the server): how sure it is. */
const READ = { ok: ['green', 'Read from what they wrote'], assumed: ['yellow', 'Read with a guess'], needs_review: ['red', 'Needs a look'], confirmed: ['green', 'Confirmed by them'] };
const slotText = slots => slots.map(s => `${day(s.start)} ${span(s.start, s.end)}`).join(', ');
const unconfirmed = p => !!p.importBatch && !p.confirmedAt && p.status !== 'declined';
/** Someone has to read what they wrote before scheduling them: unclear, or never read. */
const needsLook = p => p.status !== 'declined' && (p.availStatus === 'needs_review' || unclear(p));
/** The short badge next to a name in the list: how sure their times are. */
const SHORT = { needs_review: ['red', 'Needs a look'], assumed: ['yellow', 'Times guessed'], ok: ['green', 'Times read'], confirmed: ['green', 'Confirmed'] };
/** The volunteer list is grouped by how good their times are, best first. */
const GROUPS = [['pending', 'To review'], ['approved', 'Approved'], ['declined', 'Declined']];
/** Inside a group, people with the same badge stay together, best first: confirmed, set by hand (no badge), read, guessed, needs a look. */
const timesRank = p => (needsLook(p) ? 4 : p.availStatus === 'confirmed' ? 0 : p.availStatus === 'assumed' ? 3 : p.availStatus === 'ok' ? 2 : 1);
const availBadge = p => { const b = needsLook(p) ? SHORT.needs_review : p.availText && SHORT[p.availStatus]; return b ? badge(...b) : ''; };
function availability(p) {
  if (unclear(p)) return `“${p.availText}”`;
  if (p.availSlots?.length) return slotText(p.availSlots);
  const { start, end } = S.ev.event, a = p.availStart > start ? p.availStart : null, b = p.availEnd && p.availEnd < end ? p.availEnd : null;
  const f = t => `${day(t)} ${clock(t)}`;
  return a && b ? `${f(a)} to ${f(b)}` : a ? `From ${f(a)}` : b ? `Until ${f(b)}` : 'Whole event';
}
const STATUS = { pending: ['yellow', 'To review'], approved: ['green', 'Approved'], declined: ['none', 'Declined'] };
/** Finished shifts waiting for stars, rated right in the list. */
function rateList(q) {
  const rows = [...new Set([...S.rating, ...toRate(S.ev).map(a => a.id)])].map(id => byId(S.ev.assignments, id)).filter(Boolean).map(a => ({ a, p: byId(S.ev.people, a.personId), s: byId(S.ev.shifts, a.shiftId) })).filter(r => `${r.p.name} ${r.p.email} ${r.p.phone}`.toLowerCase().includes(q));
  return rows.length ? html`<ul class="panel rating">${rows.map(({ a, p, s }) => html`<li>${avatar(p.name, a.rating ? 'done' : '')}<div class="who col"><button class="link" data-act="person" data-id="${p.id}">${p.name}</button><span class="hint">${postOf(s).name}, ${when(s.start, s.end)}</span></div>${rateStars(a, s)}</li>`)}</ul><p class="hint">Volunteers see their average, not who rated them.</p>`
    : html`<p class="calm good">${thing('star', 52)}${q ? 'Nobody matches.' : 'Every finished shift has its stars.'}</p>`;
}
function volunteers() {
  const { people, event } = S.ev, c = s => people.filter(p => p.status === s).length;
  const q = S.vq.toLowerCase();
  const list = people.filter(p => (S.vf === 'all' || (S.vf === 'look' ? needsLook(p) : p.status === S.vf)) && `${p.name} ${p.email} ${p.phone}`.toLowerCase().includes(q))
    .sort((a, b) => timesRank(a) - timesRank(b) || a.name.localeCompare(b.name));
  const groups = GROUPS.map(([k, label]) => [k, label, list.filter(p => p.status === k)]).filter(([, , ps]) => ps.length);
  const rate = toRate(S.ev).length, pend = list.filter(p => p.status === 'pending'), b = (act, i, label) => html`<button data-act="${act}">${icon(i, 18)}${label}</button>`;
  return html`<div class="head page"><h1>Volunteers</h1><div class="row">${more('v-more', '', [event.applyOpen && b('copy-apply', 'copy', 'Copy application link'), b('import', 'upload', 'Import a list'), people.some(unconfirmed) && b('invite-list', 'download', 'Invitation links'), b('apply-open', event.applyOpen ? 'lock' : 'link', event.applyOpen ? 'Close applications' : 'Open applications'), removable(S.ev).length && b('clear-import', 'trash-2', 'Remove imported')], { text: html`Invite${icon('chevron-down', 16)}` })}<button class="primary" data-act="new-person">${icon('user-plus', 18)}<span>Add<span class="wide-only"> a volunteer</span></span></button></div></div>
  <div class="tools"><div class="search">${icon('search', 18)}<input id="vq" type="search" aria-label="Search volunteers" placeholder="Search name, email or phone" value="${S.vq}" data-input="vq"></div>
    <div class="filters" role="group" aria-label="Show">${[['all', 'All', people.length], ['pending', 'To review', c('pending')], ['approved', 'Approved', c('approved')], ['declined', 'Declined', c('declined')], ['look', 'Needs a look', people.filter(needsLook).length], ['rate', 'To rate', rate]].filter(([k, , n]) => n || k === 'all' || k === S.vf).map(([k, l, n]) => html`<button class="f-${k}" data-act="vf" data-id="${k}" aria-pressed="${S.vf === k}"><b>${n}</b><span>${l}</span></button>`)}</div>
    ${S.vf === 'pending' && pend.length > 1 ? html`<button data-act="approve-all">${icon('check', 18)}Approve all ${pend.length}</button>` : ''}</div>
  ${event.applyOpen ? '' : html`<p class="hint closed">${icon('lock', 16)} Applications are closed.</p>`}
  ${S.vf === 'rate' ? rateList(q) : list.length ? html`<div class="scroll"><table><thead><tr><th>Name</th><th>Prefers</th><th>Scheduled</th><th>Status</th></tr></thead><tbody>${groups.map(([k, label, ps]) => html`${groups.length > 1 ? html`<tr class="group g-${k}"><th colspan="4" scope="rowgroup">${label} <span class="count">${ps.length}</span></th></tr>` : ''}${ps.map(p => {
    const h = assignedHours(S.ev, p.id), [lvl, label] = STATUS[p.status];
    return html`<tr><td><div class="cell">${avatar(p.name)}<div><div class="name-line"><button class="link" data-act="person" data-id="${p.id}">${p.name}</button>${availBadge(p)}</div><div class="hint">${unconfirmed(p) ? 'Not confirmed yet, ' : ''}${p.phone || p.email}</div></div></div></td><td data-l="Prefers">${prefName(p)}</td><td data-l="Scheduled" class="numc">${h ? `${+h.toFixed(1)} h` : '–'}</td>
      <td>${p.status === 'pending' ? html`<div class="row"><button class="sm primary" data-act="approve" data-id="${p.id}">Approve</button><button class="sm" data-act="decline" data-id="${p.id}">Decline</button></div>` : badge(lvl, label)}</td></tr>`;
  })}`)}</tbody></table></div>` : people.length ? html`<p class="calm">${thing('cup', 52)}Nobody matches.</p>` : html`<section class="empty">${thing('letter', 128)}<h1>No volunteers yet</h1><p>Share the application link, or import a list.</p><button class="primary big" data-act="copy-apply">${icon('copy', 20)}Copy application link</button></section>`}`;
}

// ---- the check-in code: volunteers scan it themselves, so organizers only have to put it on display ----
const isLocal = url => /^https?:\/\/(localhost|127\.|\[::1\])/.test(url);
const codePath = post => (S.ev.event.door ? `/here/${S.ev.event.door}/${post.id}` : '');
/** The codes need a secret. Events from before self check-in get theirs when a code is first looked at. */
const needDoor = () => { if (!S.ev.event.door) api('POST', `/events/${S.ev.event.id}/door`).then(refresh).catch(x => toast(x.message, true)); };
const qr = post => html`<div class="qr" data-qr="${codePath(post)}" role="img" aria-label="Check-in code for ${post.name}"></div>`;
const postCode = post => html`<section class="post-code">${qr(post)}<div><h3>Check-in code</h3><p class="hint">Volunteers scan it when they arrive at ${post.name}.</p><div class="row"><button class="primary" data-act="poster" data-id="${post.id}">${icon('printer', 18)}Show or print</button></div></div></section>`;
function posterPanel(id) {
  openPanel(() => {
    const post = byId(S.ev.posts, id);
    if (!post) return html`${closeBtn}<p>This post was deleted.</p>`;
    return html`${closeBtn}<div class="poster"><p class="brand">${mark()}<span>${S.ev.event.name}</span></p><h2>${post.name}</h2>${qr(post)}<p class="lead">Scan to check in</p></div>
      ${isLocal(address('/')) ? html`<p class="note">Phones cannot open this code, because the app runs only on this computer. Open the app at its public address first.</p>` : ''}
      <footer class="row"><button class="primary" data-act="print">${icon('printer', 18)}Print</button><button data-act="new-door">${icon('repeat-2', 18)}New codes</button></footer>`;
  }, 'door');
  paintQr();
}

// ---- history ----
const KINDS = { auto: 'Automatic filling', incident: 'Problems', attendance: 'Attendance', schedule: 'Scheduling', volunteer: 'Volunteers', shift: 'Shifts', post: 'Posts', event: 'Event' };
async function loadLog(append = false) {
  const q = new URLSearchParams({ q: S.hq, kind: S.hk, post: S.hp, before: append ? S.log.at(-1).id : '' });
  const asked = S.logAsk = {};
  const rows = await api('GET', `/events/${S.ev.event.id}/activity?${q}`);
  if (asked !== S.logAsk) return; // a newer search has started
  S.log = append ? [...S.log, ...rows] : rows;
  S.more = rows.length === 50;
  render();
}
const KIND_ICON = { auto: 'user-check', incident: 'flag', attendance: 'qr-code', schedule: 'calendar-range', volunteer: 'users', shift: 'clock', post: 'map-pin', event: 'settings-2' };
function history_() {
  let last = '';
  return html`<div class="head page"><h1>History</h1></div><div class="tools"><div class="search">${icon('search', 18)}<input id="hq" type="search" aria-label="Search history" placeholder="Search by person, post or action" value="${S.hq}" data-input="hq"></div>
    <select aria-label="Type" id="hk" data-change="hk"><option value="">All types</option>${Object.entries(KINDS).map(([k, l]) => html`<option value="${k}" ${S.hk === k ? 'selected' : ''}>${l}</option>`)}</select>
    <select aria-label="Post" id="hp" data-change="hp"><option value="">All posts</option>${S.ev.posts.map(p => html`<option value="${p.id}" ${String(p.id) === S.hp ? 'selected' : ''}>${p.name}</option>`)}</select></div>
  ${S.log.length ? html`<ol class="log">${S.log.map(l => {
    const d = day(l.at), h = d !== last ? html`<li class="day">${d}</li>` : '';
    last = d;
    return html`${h}<li><span class="disc" title="${KINDS[l.kind]}">${icon(KIND_ICON[l.kind], 16)}</span><span><b>${l.actor}</b> ${withTimes(l.text)}</span><time>${clock(l.at)}</time></li>`;
  })}</ol>${S.more ? html`<button class="wide" data-act="more-log">Show older</button>` : ''}` : html`<p class="calm">${thing('moon', 52)}Nothing recorded that matches.</p>`}`;
}

// ---- panels: shift and person ----
function openPanel(fn, cls = 'sheet') {
  panel?.el.close();
  const me = { fn };
  me.el = openDialog(fn(), { onClose: () => { if (panel === me) panel = null; }, cls });
  panel = me;
  me.after?.();
}
const closeBtn = html`<button class="x" data-act="close" aria-label="Close">${icon('x')}</button>`;
function shiftPanel(id, replacing = null) {
  let q = '';
  const draw = () => {
    const shift = byId(S.ev.shifts, id), now = Date.now();
    if (!shift) return html`${closeBtn}<p>This shift was deleted.</p>`;
    const post = postOf(shift), st = shiftStatus(shift, S.ev.assignments, now);
    const old = replacing && byId(S.ev.assignments, replacing);
    const oldP = old && !old.noShow && !old.checkedInAt && byId(S.ev.people, old.personId);
    const show = st.phase !== 'ended' && (oldP || st.open);
    const list = show ? candidates(S.ev, shift, now, oldP ? old.id : null).filter(c => c.person.id !== oldP?.id) : [];
    const free = list.filter(c => !c.warnings.length).length;
    return html`${closeBtn}<h2 class="named">${tile(post)}${post.name}</h2><p>${when(shift.start, shift.end)}${post.location && `, ${post.location}`}</p><p class="stat">${chip(st)} ${st.phase === 'ended' ? '' : st.reason}</p>
      ${roster(shift)}
      ${show ? html`<div class="head"><h3>${oldP ? `Replace ${oldP.name} with` : `Fill ${plural(st.open, 'open spot')}`}</h3>
        ${!oldP && free ? html`<button class="primary sm" data-act="fill" data-id="${id}">Assign best ${Math.min(free, st.open)}</button>` : ''}${oldP ? html`<button class="sm" data-act="shift" data-id="${id}">Cancel</button>` : ''}</div>
        ${list.length ? html`<ul class="roster cand">${(S.allFree ? list : list.slice(0, 5)).map(c => html`<li>${avatar(c.person.name)}<div class="who col"><b>${c.person.name}</b><span class="hint">${c.warnings.length ? html`<span class="warn">${unclear(c.person) ? `“${c.person.availText}”` : 'Not available for all of it'}</span>` : c.prefers ? 'Asked for this post' : 'Free'}, ${c.hours ? `${+c.hours.toFixed(1)} h scheduled` : 'no shifts yet'}</span></div>
          <button class="sm" data-act="choose" data-id="${c.person.id}" data-shift-id="${id}" data-old="${oldP ? old.id : ''}">${oldP ? 'Replace' : 'Assign'}</button></li>`)}</ul>${list.length > 5 ? html`<button class="quiet sm" data-act="flip" data-id="allFree">${S.allFree ? 'Show fewer' : `Show all ${list.length}`}</button>` : ''}` : html`<p class="hint">No approved volunteer is free at this time.</p>`}` : ''}
      <footer class="row">${now >= shift.start && now < shift.end + HOUR ? more('longer', '', [15, 30, 60, 120].map(m => html`<button data-act="extend" data-id="${id}" data-min="${m}">${m < 60 ? `${m} min` : plural(m / 60, 'hour')} longer</button>`), { text: html`${icon('clock', 18)}Runs longer`, cls: 'up' }) : ''}<button class="sm" data-act="edit-shift" data-id="${id}">${icon('pencil', 16)}Edit shift</button>${more('s-more', 'More for this shift', [html`<button class="danger" data-act="del-shift" data-id="${id}">Delete shift</button>`], { cls: 'up' })}</footer>`;
  };
  openPanel(draw);
}
function personPanel(id) {
  let g = null;
  if (byId(S.ev.people, id).status === 'approved') api('GET', `/people/${id}/progress`).then(x => { g = x; render(); }).catch(() => {});
  openPanel(() => {
    const p = byId(S.ev.people, id), [lvl, label] = STATUS[p.status];
    const mine = S.ev.assignments.filter(a => a.personId === p.id).map(a => ({ a, s: byId(S.ev.shifts, a.shiftId) })).sort((x, y) => x.s.start - y.s.start);
    return html`${closeBtn}<div class="cell lead-in">${avatar(p.name)}<div><h2>${p.name}</h2>${badge(lvl, label)}</div></div>
      <p><a href="mailto:${p.email}">${p.email}</a>${p.phone && html`<br><a href="tel:${p.phone}">${p.phone}</a>`}</p>
      <p>Prefers: ${prefName(p)}<br>Available: ${availability(p)}</p>
      ${p.availText && READ[p.availStatus] ? html`<p class="hint">${badge(...READ[p.availStatus])} They wrote “${p.availText}”.${p.availNote && p.availStatus !== 'confirmed' ? ` ${p.availNote}` : ''}</p>` : ''}
      ${unconfirmed(p) ? html`<p class="hint">${icon('clock', 16)} Added from a list. They have not opened their personal link to confirm their details yet.</p>` : ''}${p.notes && html`<p class="note">${p.notes}</p>`}
      <h3>Shifts</h3>${mine.length ? html`<ul class="roster">${mine.map(({ a, s }) => html`<li><div class="who col"><button class="link" data-act="shift" data-id="${s.id}">${postOf(s).name}</button><span class="hint">${when(s.start, s.end)}, ${attendance(a, s).text}</span></div>${rateStars(a, s) || ''}</li>`)}</ul>` : html`<p class="hint">Not scheduled yet.</p>`}
      <div class="folds">${g?.shifts ? html`<details id="p-con"><summary>Contribution<span class="count">${g.level.name}</span></summary><div class="vcard contrib">${levelCard(g)}${stats(g)}<div class="minis">${g.badges.filter(b => b.at).map(b => medal(b.key, { size: 44, label: badgeOf(b.key).name }))}</div></div></details>` : ''}
      ${p.status === 'approved' || unconfirmed(p) ? html`<details id="p-pass"><summary>Personal link</summary><button data-act="copy-pass" data-id="${p.id}">${icon('copy', 18)}Copy personal link</button><button class="quiet" data-act="reset-access" data-id="${p.id}">New link</button><p class="hint">The link opens ${p.name}'s own volunteer page. ${p.hasLogin ? 'They can also sign in with their email and password.' : 'They can set a password there to sign in without the link.'}</p></details>` : ''}</div>
      <footer class="row"><button data-act="edit-person" data-id="${p.id}">Edit</button>${p.status !== 'approved' ? html`<button class="primary" data-act="approve" data-id="${p.id}">Approve</button>` : ''}${p.status !== 'declined' ? html`<button class="danger" data-act="decline" data-id="${p.id}">Decline</button>` : ''}</footer>`;
  });
}
function paintQr() {
  for (const el of document.querySelectorAll('[data-qr]')) if (el.dataset.qr && !el.firstChild) drawQr(el, address(el.dataset.qr)).catch(e => toast(e.message, true));
}

// ---- forms ----
function form(title, fields, submit, save, extra = '') {
  let dirty = false;
  const d = openDialog(html`<button class="x" data-x aria-label="Close">${icon('x')}</button><h2>${title}</h2><form>${fields}<p class="error" role="alert"></p><div class="row end">${extra}<button class="primary" type="submit">${submit}</button></div></form>`, { guard: () => dirty });
  d.addEventListener('input', () => { dirty = true; });
  $('[data-x]', d).onclick = () => d.leave();
  onSubmit($('form', d), async f => { await save(f); d.close(); await refresh(); });
  return d;
}
const times = (s, e) => html`<div class="two"><label>Starts<input type="datetime-local" name="start" required value="${toInput(s)}"></label><label>Ends<input type="datetime-local" name="end" required value="${toInput(e)}"></label></div>`;
function eventForm(e) {
  const t = new Date(); t.setDate(t.getDate() + 7); t.setHours(9, 0, 0, 0);
  form(e ? 'Edit event' : 'New event', html`<label>Name<input name="name" required maxlength="120" value="${e?.name}"></label><label>Location<input name="location" maxlength="120" value="${e?.location}"></label>${times(e?.start ?? t.getTime(), e?.end ?? t.getTime() + 8 * HOUR)}
    <div class="folds"><details><summary>For the volunteers' Info page</summary><div class="fields"><label>Where to go first<input name="meet" maxlength="200" value="${e?.meet}" placeholder="Registration desk at the main gate"></label>
    <div class="two"><label>Contact person<input name="contact" maxlength="120" value="${e?.contact}"></label><label>Phone<input name="contactPhone" type="tel" maxlength="40" value="${e?.contactPhone}"></label></div>
    <label>What to bring <span class="opt">separate with commas</span><input name="bring" maxlength="500" value="${e?.bring}" placeholder="Water bottle, warm clothes"></label>
    <label>Good to know<textarea name="info" rows="3" maxlength="4000" placeholder="Parking, food, dress code">${e?.info}</textarea></label></div></details>
    <details><summary>Choosing shifts and filling gaps</summary><div class="fields">
    <label class="check"><input type="checkbox" name="selfSignup" ${!e || e.selfSignup ? 'checked' : ''}><span>Volunteers can choose their own shifts<span class="opt">Approved volunteers take free spots and replace each other. You can still change everything.</span></span></label>
    <fieldset class="modes"><legend>Automatic filling<span class="opt">When a spot is open, the app looks for the best volunteer: free at that time, a fair share of hours, the post they asked for</span></legend>
      ${Object.entries(FILL_MODES).map(([k, l]) => html`<label class="mode"><input type="radio" name="fillMode" value="${k}" ${(e?.fillMode || 'off') === k ? 'checked' : ''}><span><b>${l}</b><span class="opt">${MODE_HINT[k]}</span></span></label>`)}</fieldset></div></details></div>`,
    e ? 'Save' : 'Create event', async f => {
      const r = await api(e ? 'PATCH' : 'POST', e ? `/events/${e.id}` : '/events', { ...f, start: fromInput(f.start), end: fromInput(f.end), selfSignup: f.selfSignup === 'on' });
      S.events = await api('GET', '/events');
      if (!e) { await selectEvent(r.id); go('dashboard'); }
    }, e ? html`<button type="button" class="danger" data-act="del-event">Delete event</button>` : '');
}
function postForm(p) {
  form(p ? 'Edit post' : 'New post', html`<label>Name<input name="name" required maxlength="120" value="${p?.name}" placeholder="Registration"></label><label>Location<input name="location" maxlength="120" value="${p?.location}" placeholder="Main gate"></label>
    <label>Notes for volunteers <span class="opt">shown on their pass</span><textarea name="notes" rows="3" maxlength="1000">${p?.notes}</textarea></label>`, p ? 'Save' : 'Add post', async f => {
    const r = await api(p ? 'PATCH' : 'POST', p ? `/posts/${p.id}` : `/events/${S.ev.event.id}/posts`, f);
    if (!p) S.open.add(r.id);
  }, p ? html`<button type="button" class="danger" data-act="del-post" data-id="${p.id}">Delete post</button>` : '');
}
function shiftForm(post, s) {
  const last = S.ev.shifts.filter(x => x.postId === post.id).at(-1), { start, end } = S.ev.event;
  const from = s?.start ?? (last && last.end < end ? last.end : start);
  form(s ? `Edit shift at ${post.name}` : `Add shifts at ${post.name}`, html`${times(from, s?.end ?? end)}
    <div class="two"><label>People needed<input name="needed" type="number" min="1" max="500" required value="${s?.needed ?? last?.needed ?? 2}"></label>
    ${s ? '' : html`<label>Split into shifts of<select name="splitHours"><option value="">One long shift</option>${[1, 2, 3, 4, 6, 8].map(h => html`<option value="${h}">${plural(h, 'hour')}</option>`)}</select></label>`}</div>`,
  s ? 'Save' : 'Add', async f => {
    const r = await api(s ? 'PATCH' : 'POST', s ? `/shifts/${s.id}` : `/posts/${post.id}/shifts`, { start: fromInput(f.start), end: fromInput(f.end), needed: Number(f.needed), splitHours: f.splitHours ? Number(f.splitHours) : null });
    if (!s) toast(`${plural(r.created, 'shift')} added`);
  });
}
function personForm(p) {
  const { start, end } = S.ev.event;
  form(p ? `Edit ${p.name}` : 'Add a volunteer', html`<label>Full name<input name="name" required maxlength="120" value="${p?.name}"></label><label>Email<input name="email" type="email" required maxlength="200" value="${p?.email}"></label><label>Phone<input name="phone" type="tel" maxlength="40" value="${p?.phone}"></label>
    <label>Preferred post<select name="preferredPostId"><option value="">Anywhere</option>${S.ev.posts.map(x => html`<option value="${x.id}" ${x.id === p?.preferredPostId ? 'selected' : ''}>${x.name}</option>`)}</select></label>
    <div class="two"><label>Available from<input type="datetime-local" name="availStart" value="${toInput(p ? p.availStart : start)}"></label><label>Available until<input type="datetime-local" name="availEnd" value="${toInput(p ? p.availEnd : end)}"></label></div>
    ${p?.availText ? html`<p class="hint">They wrote: “${p.availText}”. Set the times above and the app will check them for you.</p>` : ''}
    <label>Notes<textarea name="notes" rows="2" maxlength="1000">${p?.notes}</textarea></label>`, p ? 'Save' : 'Add volunteer',
  f => api(p ? 'PATCH' : 'POST', p ? `/people/${p.id}` : `/events/${S.ev.event.id}/people`, { ...f, availStart: fromInput(f.availStart), availEnd: fromInput(f.availEnd) }));
}
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
/** Downloads text as a file. */
function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
/**
 * Everyone's personal link with a ready message, as CSV for a spreadsheet or a mail merge. Phone numbers written with
 * a country code also get a WhatsApp link that opens the chat with the message filled in. Nothing is sent by the app.
 */
function inviteList(people, name) {
  const e = S.ev.event;
  // A cell starting with = + - @ would run as a formula in a spreadsheet.
  const cell = v => { const t = /^[=+\-@]/.test(v) ? `'${v}` : String(v); return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const rows = [['Name', 'Email', 'Phone', 'Personal link', 'Message', 'WhatsApp link']];
  for (const p of people) {
    const link = address(`/pass/${p.token}`);
    const msg = `Hello ${p.name.split(/\s+/)[0]}! You are on the volunteer list for ${e.name}. Please check your details and when you can help, here: ${link} (no account needed).`;
    const digits = p.phone.replace(/\D/g, '').replace(/^00/, '');
    const wa = /^\s*(\+|00)/.test(p.phone) && digits.length >= 8 ? `https://wa.me/${digits}?text=${encodeURIComponent(msg)}` : '';
    rows.push([p.name, p.email, p.phone, link, msg, wa]);
  }
  download(`${name}.csv`, `\uFEFF${rows.map(r => r.map(cell).join(',')).join('\r\n')}\r\n`);
}
const timesLine = t => [t.ok && `${t.ok} read`, t.assumed && `${t.assumed} read with a guess`, t.needs_review && `${plural(t.needs_review, 'needs', 'need')} a look`, t.unread && `${t.unread} kept in their own words`].filter(Boolean).join(', ');

/** A chosen file as { headers, rows }, or an error that says what to do. */
async function readCsv(f) {
  if (/\.(xlsx?|ods|numbers)$/i.test(f.name)) throw new Error('This is a spreadsheet file. Open it and save it as CSV, then choose the CSV.');
  if (f.size > 2_000_000) throw new Error('This file is too large. The limit is 2 MB.');
  const [head, ...rows] = parseCsv(decode(await f.arrayBuffer()));
  if (!head || !rows.length) throw new Error('This file has no rows below the column names.');
  return { headers: head.cells, rows };
}

function importDialog() {
  const eventId = S.ev.event.id;
  let file = null, fields = [], status = 'pending', check = null, asked = null, why = '', failed = 0, reading = '', notes = S.ev.event.aiNotes, saved = notes, open = !!notes, byAi = 0;
  let fixes = { emails: {}, same: [] }; // what the organizer decided about doubtful rows
  const reads = new Map(); // availability text → what was read from it
  const question = () => file.headers[fields.indexOf('availability')] || '';
  const forget = () => { reads.clear(); why = ''; reading = ''; };
  // Notes typed but not used yet would be lost, so the import waits for "Read again".
  const ready = () => { $('[data-go]', step).disabled = !check?.added || notes !== saved; };
  const d = openDialog(html`<button class="x" data-x aria-label="Close">${icon('x')}</button><h2>Import volunteers</h2>
    <label>CSV file<input type="file" accept=".csv,.tsv,.txt,text/csv"></label>
    <p class="hint">From Google Forms, Sheets or Excel: download or save the list as CSV. The first row must hold the column names.</p>
    <p class="error" role="alert"></p><div data-step></div>`);
  const step = $('[data-step]', d), err = $('.error', d);
  const people = () => toPeople(file.headers, file.rows, fields);
  const send = dryRun => api('POST', `/events/${eventId}/import`, { rows: people(), status, dryRun, tz: TZ, reading, question: question(), fixes });
  /** Asks the AI about the columns the rules did not recognise, from their names alone. It only fills gaps. */
  async function askColumns() {
    const { headers } = file;
    byAi = 0;
    if (looksLikePerson(headers) || (complete(fields) && ['phone', 'post', 'availability'].every(f => fields.includes(f))) || !headers.some((h, i) => h && !fields[i])) return;
    const mine = file;
    step.innerHTML = html`<p class="calm">${icon('clock', 18)} Working out the columns…</p>`;
    const r = await Promise.race([api('POST', `/events/${eventId}/columns`, { headers }), new Promise(ok => setTimeout(ok, 12_000))]).catch(() => null);
    if (file !== mine || !r) return;
    r.fields.forEach((f, i) => {
      const half = ['first', 'last'].includes(f) ? fields.includes('name') : f === 'name' && (fields.includes('first') || fields.includes('last'));
      if (f && !fields[i] && !half && (f === 'notes' || !fields.includes(f))) { fields[i] = f; byAi++; }
    });
  }
  /** What looks wrong, with a button to accept the suggestion. Nothing doubtful changes by itself. */
  function toCheck(r) {
    const item = (c, title, text, act, undo) => html`<li><div class="who"><b>${title}</b><span class="hint">${text}</span></div>${act ? html`<div class="row"><button data-fix="${c.kind}" data-line="${c.line}" data-to="${c.fix || c.pair}">${c.done ? undo : act}</button></div>` : ''}</li>`;
    const list = r.check.map(c => (c.kind === 'email' ? item(c, `Row ${c.line}, ${c.name || 'no name'}`, c.done ? `Uses ${c.fix}` : `${c.was} ${c.broken ? 'is not a full address' : 'may have a typing mistake'}`, `Use ${c.fix}`, 'Undo')
      : c.kind === 'same' ? item(c, `${c.other.name || 'No name'} and ${c.name || 'no name'}`, c.done ? `Rows ${c.other.line} and ${c.line} are added as one person` : `Rows ${c.other.line} and ${c.line} have the same phone number`, 'Same person', 'Undo')
        : item(c, `${c.other.name || 'No name'} and ${c.name || 'no name'}`, `Rows ${c.other.line} and ${c.line} have the same email. Only ${c.name || 'the last one'} is added.`)));
    const mails = r.check.filter(c => c.kind === 'email' && !c.done).length, left = r.check.filter(c => !c.done).length;
    return list.length ? html`<details class="to-check" open><summary>Please check${left ? ` (${left})` : ''}</summary><ul class="roster">${list}</ul>${mails > 1 ? html`<button data-all>Use all ${mails} suggested emails</button>` : ''}</details>` : '';
  }
  /** Sends the distinct availability texts not read yet, a few at a time. Names and contact details are not sent. */
  async function readAll(me, box) {
    const texts = [...new Set(people().map(x => x.availability.trim()).filter(Boolean))].filter(t => t.length <= 1000 && !reads.has(t));
    failed = 0;
    for (let i = 0; i < texts.length && !why; i += 6) {
      if (me !== asked) return;
      box.innerHTML = html`<p class="calm">${icon('clock', 18)} Reading when people can help: ${i} of ${texts.length} different answers…</p>`;
      try {
        const r = await api('POST', `/events/${eventId}/availability`, { texts: texts.slice(i, i + 6), tz: TZ, question: question() });
        if (me !== asked) return;
        reading = r.reading || ''; failed += r.failed || 0;
        if (!r.reader) { const box = $('.ai-notes', step); if (box) box.hidden = true; } // no key: only the rules read
        for (const x of r.results) if (x.status) reads.set(x.text, x);
      } catch (e) { why = e.message; }
    }
  }
  /** What was understood, one line per different answer, the ones to look at first. */
  function understood() {
    const count = new Map();
    for (const x of people()) { const t = x.availability.trim(); if (t) count.set(t, (count.get(t) || 0) + 1); }
    const order = { needs_review: 0, assumed: 1, ok: 2 };
    const list = [...count].sort(([a], [b]) => (order[reads.get(a)?.status] ?? -1) - (order[reads.get(b)?.status] ?? -1) || a.localeCompare(b));
    return html`<details ${list.some(([t]) => reads.get(t)?.status === 'needs_review') ? 'open' : ''}><summary>See what was understood</summary><ul class="roster">${list.map(([t, n]) => {
      const r = reads.get(t);
      return html`<li><div class="who col"><b>“${t}”${n > 1 ? html` <span class="hint">${n} people</span>` : ''}</b><span class="hint">${r ? html`${badge(...READ[r.status])} ${r.slots.length && r.status !== 'needs_review' ? slotText(r.slots) : r.note}${r.slots.length && r.note && r.status !== 'needs_review' ? ` (${r.note})` : ''}` : 'Kept in their own words'}</span></div></li>`;
    })}</ul></details>`;
  }
  const preview = async () => {
    const me = asked = {}, box = $('[data-check]', step), go = $('[data-go]', step);
    go.disabled = true; check = null; err.textContent = '';
    if (!complete(fields)) { box.innerHTML = html`<p class="warn">${looksLikePerson(file.headers) ? 'The first row looks like a person, not like column names. Add a row with column names at the top of the file.' : shiftsComplete(guessShiftFields(file.headers)) ? 'This looks like a list of shifts. Import it on the Dashboard, with “Import shifts”.' : 'Choose which columns hold the name and the email.'}</p>`; return; }
    try {
      if (fields.includes('availability')) await readAll(me, box);
      if (me !== asked) return;
      const r = await send(true);
      if (me !== asked) return;
      check = r;
      const t = r.times, any = t.ok + t.assumed + t.needs_review + t.unread, other = r.skipped.length - r.already;
      const here = r.already ? `${plural(r.already, 'person is', 'people are')} already in this event and stay${r.already === 1 ? 's' : ''} unchanged.` : '', skips = other ? `${plural(other, 'row')} will be skipped.` : here ? '' : 'No rows will be skipped.';
      box.innerHTML = html`<p><b>${r.added || !here ? `${plural(r.added, 'volunteer')} will be added.` : 'Nobody new in this list.'}</b> ${[here, skips].filter(Boolean).join(' ')}${r.merged.length ? ` ${plural(r.merged.length, 'duplicate row')} merged.` : ''}</p>
        ${toCheck(r)}
        ${r.noPhone && fields.includes('phone') ? html`<p class="hint">${plural(r.noPhone, 'person has', 'people have')} no phone number.</p>` : ''}
        ${r.unknownPosts.length ? html`<p class="hint">These posts do not exist in this event, so they are kept in the notes: ${r.unknownPosts.join(', ')}.</p>` : ''}
        ${any ? html`<p>When they can help: ${timesLine(t)}.</p>${reads.size ? understood() : ''}` : ''}
        ${why && t.unread ? html`<p class="hint">${why}</p>` : ''}
        ${failed && !why ? html`<p class="hint">${plural(failed, 'answer')} could not be read right now. Press “Read again” to retry.</p>` : ''}
        ${r.skipped.length ? html`<details><summary>See skipped rows</summary><ul class="roster">${r.skipped.map(s => html`<li><div class="who col"><b>Row ${s.line}, ${s.name || 'no name'}</b><span class="hint">${s.reason}</span></div></li>`)}</ul></details>` : ''}`;
      go.textContent = r.added ? `Import ${plural(r.added, 'volunteer')}` : 'Nobody to import';
      ready();
    } catch (e) { if (me === asked) err.textContent = e.message; }
  };
  const draw = () => {
    step.innerHTML = html`<h3>Columns</h3>${byAi ? html`<p class="hint">The AI matched ${plural(byAi, 'column')} from the name. Please check them.</p>` : ''}<ul class="roster map">${file.headers.map((h, i) => html`<li><label for="col${i}">${h || `Column ${i + 1}`}</label>
      <select id="col${i}" data-col="${i}"><option value="">Do not import</option>${Object.entries(FIELDS).map(([k, l]) => html`<option value="${k}" ${fields[i] === k ? 'selected' : ''}>${l}</option>`)}</select></li>`)}</ul>
      <label>Add them as<select data-status><option value="pending" ${status === 'pending' ? 'selected' : ''}>To review</option><option value="approved" ${status === 'approved' ? 'selected' : ''}>Approved, ready to schedule</option></select></label>
      ${fields.includes('availability') ? html`<details class="ai-notes" ${open ? 'open' : ''}><summary>Help the AI understand this list</summary>
        <label>What should it know?<textarea data-notes rows="4" maxlength="1500" placeholder="For example: S1 is Saturday 8 to 12, S2 is Saturday 12 to 18. Morning means 9 to 13.">${notes}</textarea></label>
        <p class="hint">Explain codes, shift names or your own words. It already knows the event days, the shifts and the column name. Do not write names or contact details.</p>
        <button data-read>${icon('repeat-2', 18)}Read again</button></details>` : ''}
      <div data-check aria-live="polite"></div><div class="row end"><button class="primary" data-go disabled>Import</button></div>`;
    preview();
  };
  $('[data-x]', d).onclick = () => d.close();
  d.addEventListener('change', async e => {
    const t = e.target;
    if (t.type === 'file') {
      file = null; asked = null; step.innerHTML = ''; err.textContent = '';
      const f = t.files[0];
      if (!f) return;
      try {
        const read = await readCsv(f), { rows } = read;
        file = read;
        fields = guessFields(file.headers, rows);
        fixes = { emails: {}, same: [] };
        forget();
        await askColumns();
        if (file?.rows !== rows) return; // another file was chosen meanwhile
        draw();
      } catch (x) { err.textContent = x.message; }
    } else if (t.dataset.col) {
      // Each field comes from one column, except notes, which can combine several.
      if (t.value && t.value !== 'notes') fields = fields.map(x => (x === t.value ? '' : x));
      const before = question();
      fields[t.dataset.col] = t.value;
      if (question() !== before) forget();
      draw();
      $(`#${t.id}`, d).focus();
    } else if (t.matches('[data-status]')) status = t.value;
  });
  d.addEventListener('input', e => { if (e.target.matches('[data-notes]')) { notes = e.target.value; ready(); } });
  d.addEventListener('toggle', e => { if (e.target.matches('.ai-notes')) open = e.target.open; }, true);
  d.addEventListener('click', async e => {
    const again = e.target.closest('[data-read]');
    if (again) {
      again.disabled = true; err.textContent = '';
      try { await api('POST', `/events/${eventId}/ai-notes`, { notes }); saved = notes = notes.trim(); forget(); await preview(); } catch (x) { err.textContent = x.message; }
      again.disabled = false;
      return;
    }
    const fix = e.target.closest('[data-fix]'), all = e.target.closest('[data-all]');
    if (fix || all) {
      if (all) for (const c of check?.check || []) { if (c.kind === 'email') fixes.emails[c.line] = c.fix; }
      else if (fix.dataset.fix === 'same') { const p = fix.dataset.to; fixes.same = fixes.same.includes(p) ? fixes.same.filter(x => x !== p) : [...fixes.same, p]; }
      else if (fixes.emails[fix.dataset.line]) delete fixes.emails[fix.dataset.line];
      else fixes.emails[fix.dataset.line] = fix.dataset.to;
      return preview();
    }
    if (!e.target.matches('[data-go]') || !check) return;
    e.target.disabled = true;
    try {
      const r = await send(false);
      d.close();
      S.vf = status; S.vq = '';
      await refresh();
      importDone(r);
    } catch (x) { err.textContent = x.message; e.target.disabled = false; }
  });
}
/** After an import: they need their personal links, and the import can still be undone. */
function importDone(r) {
  const t = r.times, any = t.ok + t.assumed + t.needs_review + t.unread, batch = () => S.ev.people.filter(p => p.importBatch === r.batch && p.status !== 'declined');
  const d = openDialog(html`<button class="x" data-x aria-label="Close">${icon('x')}</button><h2>${plural(r.added, 'volunteer')} imported</h2>
    ${any ? html`<p>When they can help: ${timesLine(t)}.</p>` : ''}
    <p>They do not need an account. Each one has a personal link where they confirm their details and when they can help, and later see their shifts.</p>
    <p class="hint">The app does not send messages. Download the list: it has each person's link and a ready message, to send by email, or by WhatsApp from the link in the last column.</p>
    <p class="error" role="alert"></p>
    <div class="row end"><button data-undo>${icon('undo-2', 18)}Undo this import</button><button class="primary" data-list>${icon('download', 18)}Download invitation list</button></div>`, { cls: 'small' });
  $('[data-x]', d).onclick = () => d.close();
  $('[data-list]', d).onclick = () => inviteList(batch(), `invitations-${S.ev.event.name.replace(/[^\p{L}\p{N}]+/gu, '-')}`);
  $('[data-undo]', d).onclick = async e => {
    if (!await ask('Undo this import?', `The ${plural(r.added, 'volunteer')} it added are removed, except anyone who already has shifts or confirmed their details.`, 'Undo import', true)) return;
    e.target.disabled = true;
    try {
      const u = await api('POST', `/events/${S.ev.event.id}/import/undo`, { batch: r.batch });
      d.close();
      toast(`${plural(u.removed, 'volunteer')} removed${u.kept ? `, ${u.kept} kept` : ''}`);
      await refresh();
    } catch (x) { $('.error', d).textContent = x.message; e.target.disabled = false; }
  };
}
/** Shifts from a file: the same steps as for volunteers, but nothing in it needs the AI. */
function importShifts() {
  const eventId = S.ev.event.id;
  let file = null, fields = [], use = 'min', extend = false, check = null, asked = null;
  const d = openDialog(html`<button class="x" data-x aria-label="Close">${icon('x')}</button><h2>Import shifts</h2>
    <label>CSV file<input type="file" accept=".csv,.tsv,.txt,text/csv"></label>
    <p class="hint">One row per shift: day, start, end, post and how many people. Posts that do not exist yet are added.</p>
    <p class="error" role="alert"></p><div data-step></div>`);
  const step = $('[data-step]', d), err = $('.error', d);
  const preview = async () => {
    const me = asked = {}, box = $('[data-check]', step), go = $('[data-go]', step);
    go.disabled = true; check = null; err.textContent = '';
    if (!shiftsComplete(fields)) { box.innerHTML = html`<p class="warn">${complete(guessFields(file.headers, file.rows)) ? 'This looks like a list of volunteers. Import it on the Volunteers page.' : 'Choose which columns hold the post, the start and the end.'}</p>`; return; }
    try {
      const fit = fitEvent(file.rows, fields, S.ev.event, !S.ev.shifts.length), times = extend && fit ? { start: fit.start, end: fit.end } : undefined;
      const { ready, skipped } = toShifts(file.rows, fields, times || S.ev.event, use), none = { added: 0, already: 0, skipped: [], outside: 0, newPosts: [] };
      const r = ready.length ? await api('POST', `/events/${eventId}/shifts/import`, { rows: ready, dryRun: true, extend, times }) : none;
      if (me !== asked) return;
      const bad = [...skipped, ...r.skipped].sort((a, b) => a.line - b.line), other = bad.length - r.already;
      check = { ready, times };
      box.innerHTML = html`<p><b>${r.added || !r.already ? `${plural(r.added, 'shift')} will be added.` : 'Nothing new in this list.'}</b>${r.already ? ` ${plural(r.already, 'shift is', 'shifts are')} already in the schedule.` : ''}${other ? ` ${plural(other, 'shift')} will be skipped.` : ''}</p>
        ${r.newPosts.length ? html`<p class="hint">New posts: ${r.newPosts.join(', ')}.</p>` : ''}
        ${fit || r.outside ? html`<label class="check"><input type="checkbox" data-extend ${extend ? 'checked' : ''}><span>${fit?.move ? 'Move the event to the days in this list' : 'Make the event longer'}<span class="opt">${fit ? `This event is on ${when(S.ev.event.start, S.ev.event.end)}, but the list has other days.` : `${plural(r.outside, 'shift is', 'shifts are')} outside its times.`} New times: ${fit && !extend ? when(fit.start, fit.end) : when(r.from, r.to)}</span></span></label>` : ''}
        ${bad.length ? html`<details ${r.added ? '' : 'open'}><summary>See skipped shifts</summary><ul class="roster">${bad.map(s => html`<li><div class="who col"><b>Row ${s.line}${s.name ? `, ${s.name}` : ''}</b><span class="hint">${s.reason}</span></div></li>`)}</ul></details>` : ''}`;
      go.textContent = r.added ? `Import ${plural(r.added, 'shift')}` : 'Nothing to import';
      go.disabled = !r.added;
    } catch (e) { if (me === asked) err.textContent = e.message; }
  };
  const draw = () => {
    step.innerHTML = html`<h3>Columns</h3><ul class="roster map">${file.headers.map((h, i) => html`<li><label for="scol${i}">${h || `Column ${i + 1}`}</label>
      <select id="scol${i}" data-col="${i}"><option value="">Do not import</option>${Object.entries(SHIFT_FIELDS).map(([k, l]) => html`<option value="${k}" ${fields[i] === k ? 'selected' : ''}>${l}</option>`)}</select></li>`)}</ul>
      ${fields.includes('min') && fields.includes('max') ? html`<label>Places per shift<select data-use><option value="min" ${use === 'min' ? 'selected' : ''}>The minimum</option><option value="max" ${use === 'max' ? 'selected' : ''}>The maximum</option></select></label>` : ''}
      <div data-check aria-live="polite"></div><div class="row end"><button class="primary" data-go disabled>Import</button></div>`;
    preview();
  };
  $('[data-x]', d).onclick = () => d.close();
  d.addEventListener('change', async e => {
    const t = e.target;
    if (t.type === 'file') {
      file = null; asked = null; step.innerHTML = ''; err.textContent = '';
      if (!t.files[0]) return;
      try { file = await readCsv(t.files[0]); fields = guessShiftFields(file.headers); extend = false; draw(); } catch (x) { err.textContent = x.message; }
    } else if (t.dataset.col) {
      if (t.value) fields = fields.map(x => (x === t.value ? '' : x));
      fields[t.dataset.col] = t.value;
      draw();
      $(`#${t.id}`, d).focus();
    } else if (t.matches('[data-use]')) { use = t.value; preview(); } else if (t.matches('[data-extend]')) { extend = t.checked; preview(); }
  });
  d.addEventListener('click', async e => {
    if (!e.target.matches('[data-go]') || !check) return;
    e.target.disabled = true;
    try {
      const r = await api('POST', `/events/${eventId}/shifts/import`, { rows: check.ready, dryRun: false, extend, times: check.times });
      d.close();
      await refresh();
      shiftsDone(r, eventId);
    } catch (x) { err.textContent = x.message; e.target.disabled = false; }
  });
}
function shiftsDone(r, eventId) {
  const d = openDialog(html`<button class="x" data-x aria-label="Close">${icon('x')}</button><h2>${plural(r.added, 'shift')} imported</h2>
    <p>They are in the schedule${r.newPosts.length ? `, with ${plural(r.newPosts.length, 'new post')}` : ''}.</p><p class="error" role="alert"></p>
    <div class="row end"><button data-undo>${icon('undo-2', 18)}Undo this import</button><button class="primary" data-ok>Done</button></div>`, { cls: 'small' });
  $('[data-x]', d).onclick = $('[data-ok]', d).onclick = () => d.close();
  $('[data-undo]', d).onclick = async e => {
    e.target.disabled = true;
    try {
      const u = await api('POST', `/events/${eventId}/shifts/import/undo`, { ids: r.ids, postIds: r.postIds });
      d.close();
      toast(`${plural(u.removed, 'shift')} removed${u.kept ? `, ${u.kept} kept because people are on them` : ''}`);
      await refresh();
    } catch (x) { $('.error', d).textContent = x.message; e.target.disabled = false; }
  };
}
async function teamForm() {
  const team = await api('GET', '/team');
  form('Organizers', html`<ul class="plain team">${team.map(u => html`<li><b>${u.name}</b> ${u.email}</li>`)}</ul><h3>Add an organizer</h3><p class="hint">Everyone here can manage every event. Give each person their own account so the history shows who did what.</p>
    <label>Name<input name="name" required maxlength="120"></label><label>Email<input name="email" type="email" required></label><label>Password<input name="password" type="password" required minlength="8" autocomplete="new-password"></label>`, 'Add organizer',
  async f => { await api('POST', '/team', f); toast(`${f.name} can now sign in`); });
}

// ---- actions ----
const att = (action, ok) => async id => {
  const p = byId(S.ev.people, byId(S.ev.assignments, id).personId);
  await api('POST', `/assignments/${id}/attendance`, { action });
  toast(`${p.name} ${ok}`);
};
const review = async (ids, status) => { await api('POST', `/events/${S.ev.event.id}/review`, { ids, status }); toast(`${ids.length === 1 ? byId(S.ev.people, ids[0]).name : plural(ids.length, 'volunteer')} ${status}`); };
const closeForms = () => document.querySelectorAll('dialog').forEach(d => d.close());
const redraw = fn => (id, el) => { fn(id, el); render(); return false; };

// Returning false means nothing changed on the server, so there is nothing to reload.
const ACT = {
  rate: async (id, el) => { const a = byId(S.ev.assignments, id), n = +el.dataset.n; await api('POST', `/assignments/${id}/rating`, { stars: a.rating === n ? null : n }); },
  report: async () => {
    const r = await reportDialog({ posts: S.ev.posts, send: x => api('POST', `/events/${S.ev.event.id}/incidents`, x) });
    if (!r) return false;
    toast('Problem logged on the dashboard');
  },
  dash: redraw(k => { S.dash = k; }),
  flip: redraw(k => { S[k] = !S[k]; }),
  gaps: () => { S.only = true; go('schedule'); return false; },
  extend: async (id, el) => {
    const end = byId(S.ev.shifts, id).end + el.dataset.min * MIN;
    await api('POST', `/shifts/${id}/extend`, { minutes: +el.dataset.min });
    toast(`Runs until ${clock(end)}. Check-out moves along`);
  },
  'auto-seen': redraw(id => { localStorage.setItem(`auto-seen:${S.ev.event.id}`, id); }),
  'fp-approve': async id => {
    const r = proposals()[+id], who = byId(S.ev.people, r.option.steps.at(-1).personId);
    await api('POST', `/events/${S.ev.event.id}/fill-plan`, { shiftId: r.shift.id, sig: r.option.sig, answer: 'approve' });
    toast(`Approved. ${r.option.steps.length > 1 ? 'Both volunteers are' : `${who.name} is`} asked to confirm in their app`);
  },
  'fp-reject': async id => {
    const r = proposals()[+id];
    await api('POST', `/events/${S.ev.event.id}/fill-plan`, { shiftId: r.shift.id, sig: r.option.sig, answer: 'reject' });
    toast('Here is the next best option');
  },
  'inc-take': async id => { await api('POST', `/incidents/${id}`, { action: 'take' }); toast('You are handling it. The reporter can see that'); },
  'inc-solve': async id => {
    const note = await solveDialog(S.ev.incidents.find(i => i.id === +id));
    if (note === null) return false;
    await api('POST', `/incidents/${id}`, { action: 'solve', note }); toast('Marked as solved');
  },
  confirm: att('confirm', 'worked this shift, recorded'), in: att('in', 'is checked in'), out: att('out', 'is off this shift, the spot is open'), noshow: att('noshow', 'is off this shift'), undo: att('undo', 'is back on this shift'),
  toggle: redraw(id => { if (!S.open.delete(+id)) { S.open.add(+id); needDoor(); } }),
  day: redraw(id => { S.day = +id; }),
  only: redraw(id => { S.only = id === '1'; }),
  bench: redraw(() => { S.bench = !S.bench; S.picked = null; S.pq = ''; }),
  // Who is listed stays the same while rating, so rows do not jump away under the finger.
  vf: redraw(id => { S.vf = id; S.rating = toRate(S.ev).map(a => a.id); }),
  pick: redraw(id => { S.picked = S.picked === +id ? null : +id; }),
  shift: id => { S.allFree = false; shiftPanel(+id); return false; },
  person: id => { personPanel(+id); return false; },
  replace: id => { shiftPanel(byId(S.ev.assignments, id).shiftId, +id); return false; },
  close: () => { panel?.el.close(); return false; },
  block: async id => {
    if (!S.picked) { shiftPanel(+id); return false; }
    const why = checkAssign(S.ev, byId(S.ev.people, S.picked), byId(S.ev.shifts, id), Date.now()).blocks;
    if (why.length) throw new Error(why.join('. '));
    if (await assign(+id, S.picked)) S.picked = null;
  },
  choose: async (id, el) => {
    const old = Number(el.dataset.old), shiftId = +el.dataset.shiftId;
    if (!old) return assign(shiftId, +id);
    const why = await replaceReason(byId(S.ev.assignments, old), byId(S.ev.shifts, shiftId), byId(S.ev.people, id));
    if (why && await assign(shiftId, +id, { replaceId: old, ...why })) panel?.el.close();
  },
  fill: async id => { const r = await api('POST', `/shifts/${id}/fill`); toast(`${plural(r.added, 'person', 'people')} assigned${r.open ? `, ${plural(r.open, 'spot')} still open` : ''}`); },
  unassign: async id => { const p = byId(S.ev.people, byId(S.ev.assignments, id).personId); await api('DELETE', `/assignments/${id}`); toast(`${p.name} removed from the shift`); },
  'new-post': () => { postForm(); return false; },
  'edit-post': id => { postForm(byId(S.ev.posts, id)); return false; },
  'new-shift': id => { shiftForm(byId(S.ev.posts, id)); return false; },
  'edit-shift': id => { const s = byId(S.ev.shifts, id); shiftForm(postOf(s), s); return false; },
  'del-shift': async id => {
    const n = S.ev.assignments.filter(a => a.shiftId === +id).length;
    if (!await ask('Delete this shift?', n ? `${plural(n, 'person', 'people')} will be unassigned and any attendance on it removed. The history is kept.` : 'Nobody is assigned to it.', 'Delete shift', true)) return false;
    await api('DELETE', `/shifts/${id}`); panel?.el.close(); toast('Shift deleted');
  },
  'del-post': async id => {
    const p = byId(S.ev.posts, id), n = S.ev.shifts.filter(s => s.postId === p.id).length;
    if (!await ask(`Delete ${p.name}?`, `This also deletes ${plural(n, 'shift')} with their assignments and attendance. It cannot be undone.`, 'Delete post', true)) return false;
    await api('DELETE', `/posts/${id}`); closeForms(); toast(`${p.name} deleted`);
  },
  'new-event': () => { eventForm(); return false; },
  'edit-event': () => { eventForm(S.ev.event); return false; },
  'del-event': async () => {
    const e = S.ev.event;
    if (!await ask(`Delete ${e.name}?`, 'All its posts, shifts, volunteers and attendance will be deleted. It cannot be undone.', 'Delete event', true)) return false;
    await api('DELETE', `/events/${e.id}`); closeForms(); localStorage.removeItem('event'); location.href = '/'; return false;
  },
  import: () => { importDialog(); return false; },
  'import-shifts': () => { importShifts(); return false; },
  'clear-import': async () => {
    const gone = removable(S.ev).length, stay = S.ev.people.length - gone;
    if (!await ask(`Remove ${plural(gone, 'imported volunteer')}?`, `${stay ? `${plural(stay, 'person stays', 'people stay')}: everyone with a login, with shifts, added by hand, or who confirmed their details. ` : ''}This cannot be undone.`, `Remove ${gone}`, true)) return false;
    const r = await api('POST', `/events/${S.ev.event.id}/import/clear`, { count: gone });
    toast(`${plural(r.removed, 'volunteer')} removed`);
  },
  'invite-list': () => { inviteList(S.ev.people.filter(unconfirmed), 'invitations-not-confirmed'); return false; },
  'new-person': () => { personForm(); return false; },
  'edit-person': id => { personForm(byId(S.ev.people, id)); return false; },
  approve: id => review([+id], 'approved'),
  decline: async id => {
    const p = byId(S.ev.people, id), n = S.ev.assignments.filter(a => a.personId === p.id && !a.checkedInAt && !a.noShow && phase(byId(S.ev.shifts, a.shiftId), Date.now()) !== 'ended').length;
    if (n && !await ask(`Decline ${p.name}?`, `They will be removed from ${plural(n, 'shift')}.`, 'Decline', true)) return false;
    await review([+id], 'declined');
  },
  'approve-all': async () => {
    const q = S.vq.toLowerCase(), ids = S.ev.people.filter(p => p.status === 'pending' && `${p.name} ${p.email} ${p.phone}`.toLowerCase().includes(q)).map(p => p.id);
    if (!await ask('Approve all?', `${plural(ids.length, 'application')} will be approved.`, 'Approve all')) return false;
    await review(ids, 'approved');
  },
  'review-pending': () => { S.vf = 'pending'; go('volunteers'); return false; },
  'apply-open': () => api('PATCH', `/events/${S.ev.event.id}`, { applyOpen: !S.ev.event.applyOpen }),
  'copy-apply': async () => { await copy(address(`/apply/${S.ev.event.slug}`), 'Application link'); return false; },
  'reset-access': async id => {
    const p = byId(S.ev.people, id);
    if (!await ask(`Give ${p.name} a new link?`, 'Their current link, QR code and password stop working. Send them the new link afterwards.', 'Make a new link', true)) return false;
    await api('POST', `/people/${id}/reset-access`); toast(`${p.name} has a new personal link`);
  },
  'copy-pass': async id => { await copy(address(`/pass/${byId(S.ev.people, id).token}`), 'Personal link'); return false; },
  poster: id => { posterPanel(+id); return false; },
  print: () => { window.print(); return false; },
  'new-door': async () => {
    if (!await ask('Make new check-in codes?', 'The old codes of all posts stop working, also on paper and in photos. Print the new ones for every post.', 'New codes')) return false;
    await api('POST', `/events/${S.ev.event.id}/door`, { renew: true });
  },
  'post-history': id => { S.hp = String(id); S.hq = S.hk = ''; go('history'); return false; },
  'more-log': async () => { await loadLog(true); return false; },
  team: async () => { await teamForm(); return false; },
  theme: redraw(() => {
    const next = isDark() ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('theme', next);
  }),
  logout: async () => { await api('POST', '/logout'); location.href = '/'; return false; },
};
async function act(el) {
  const fn = ACT[el.dataset.act];
  if (!fn || el.disabled) return;
  closeMenus();
  el.disabled = true;
  try { if (await fn(el.dataset.id, el) !== false) await refresh(); } catch (e) {
    toast(e.message, true);
    if (e.status === 401) return start();
    if (e.status) refresh().catch(() => {});
  } finally { el.disabled = false; }
}
document.addEventListener('click', e => {
  const nav = e.target.closest('[data-view]');
  if (nav) { e.preventDefault(); if (nav.dataset.view === 'history') S.hp = ''; go(nav.dataset.view); return; }
  const el = e.target.closest('[data-act]');
  closeMenus(e.target.closest('.menu, .pop'));
  if (el) act(el);
});
const closeMenus = except => document.querySelectorAll('.menu[open], .pop[open]').forEach(m => { if (m !== except) m.removeAttribute('open'); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('.pop[open]')) { e.preventDefault(); closeMenus(); } });
let typing;
document.addEventListener('input', e => {
  const k = e.target.dataset?.input;
  if (!k) return;
  S[k] = e.target.value;
  if (k !== 'hq') return render();
  clearTimeout(typing);
  typing = setTimeout(() => loadLog().catch(x => toast(x.message, true)), 250);
});
document.addEventListener('change', async e => {
  const k = e.target.dataset?.change;
  if (!k) return;
  try {
    if (k === 'event') { await selectEvent(+e.target.value); go(S.view); } else { S[k] = e.target.value; await loadLog(); }
  } catch (x) { toast(x.message, true); }
});

// ---- drag and drop ----
document.addEventListener('dragstart', e => {
  const c = e.target.closest?.('[data-person]');
  if (!c) return;
  dragging = { person: +c.dataset.person, from: +c.dataset.from || null };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', c.textContent);
  const p = byId(S.ev.people, dragging.person), now = Date.now();
  for (const b of document.querySelectorAll('.block')) {
    const r = checkAssign(S.ev, p, byId(S.ev.shifts, b.dataset.shift), now, dragging.from);
    b.classList.add(r.blocks.length ? 'no' : r.warnings.length ? 'maybe' : 'yes');
  }
});
const target = e => dragging && e.target.closest?.('.block');
document.addEventListener('dragover', e => {
  const b = target(e);
  document.querySelector('.block.over')?.classList.remove('over');
  if (b) { e.preventDefault(); b.classList.add('over'); e.dataTransfer.dropEffect = 'move'; }
});
document.addEventListener('drop', async e => {
  const b = target(e), d = dragging;
  if (!b) return;
  e.preventDefault();
  const shiftId = +b.dataset.shift;
  dragging = null;
  try {
    if (d.from && byId(S.ev.assignments, d.from)?.shiftId === shiftId) return render();
    const why = checkAssign(S.ev, byId(S.ev.people, d.person), byId(S.ev.shifts, shiftId), Date.now(), d.from).blocks;
    if (why.length) throw new Error(why.join('. '));
    await assign(shiftId, d.person, d.from ? { moveId: d.from } : {});
  } catch (x) { toast(x.message, true); }
  refresh().catch(() => {});
});
document.addEventListener('dragend', () => { dragging = null; render(); });

// ---- shell ----
const isDark = () => document.documentElement.dataset.theme === 'dark';
const VIEW_ICON = { dashboard: 'layout-dashboard', schedule: 'calendar-range', volunteers: 'users', history: 'history' };
function shell() {
  const { event, people } = S.ev;
  const problems = buildAlerts(S.ev, Date.now()).filter(a => a.when === 'now'), pending = people.filter(p => p.status === 'pending').length;
  const note = { dashboard: problems.length > 0 && html`<span class="n ${toneOf(problems) === 'red' ? 'alarm' : 'heed'}">${problems.length}<span class="sr"> to look at now</span></span>`, volunteers: pending && html`<span class="n">${pending}<span class="sr"> to review</span></span>` };
  return html`<a class="skip" href="#main">Skip to content</a><header class="side">
    <a class="brand" href="/e/${event.id}/dashboard" data-view="dashboard">${mark()}<span>Volunteer desk</span></a>
    <label class="ev"><span>Event</span><select id="event" data-change="event">${S.events.map(e => html`<option value="${e.id}" ${e.id === event.id ? 'selected' : ''}>${e.name}</option>`)}</select></label>
    <nav aria-label="Main">${Object.entries(VIEWS).map(([k, l]) => html`<a href="/e/${event.id}/${k}" data-view="${k}" ${k === S.view ? html`aria-current="page"` : ''}>${icon(VIEW_ICON[k], 22)}<span>${l}</span>${note[k] || ''}</a>`)}</nav>
    <details class="menu" id="me"><summary>${avatar(S.user.name)}<span>${S.user.name}<small class="role">Organizer</small></span></summary><div><button data-act="edit-event">${icon('pencil', 18)}Edit this event</button><button data-act="new-event">${icon('plus', 18)}New event</button><button data-act="team">${icon('users', 18)}Organizers</button><button data-act="theme">${icon('sun-moon', 18)}${isDark() ? 'Light theme' : 'Dark theme'}</button><button class="apart" data-act="logout">${icon('log-out', 18)}Sign out</button></div></details></header>
    <div class="stage">${S.offline ? html`<p class="offline" role="alert">${icon('wifi-off', 20)}Connection lost. You are seeing the last known state. Reconnecting…</p>` : ''}
    <main id="main" tabindex="-1">${{ dashboard, schedule, volunteers, history: history_ }[S.view]()}</main></div>`;
}
function put(el, content) {
  // Re-rendering must not steal focus, the caret or the scroll position.
  const f = document.activeElement, inside = f && f !== el && el.contains(f), ds = f?.dataset || {};
  const sel = !inside ? null : f.id ? `#${f.id}` : ds.act ? `[data-act="${ds.act}"]${ds.id ? `[data-id="${ds.id}"]` : ''}` : ds.view ? `[data-view="${ds.view}"]` : null;
  const caret = inside && f.matches('input[type=search]') ? [f.selectionStart, f.selectionEnd] : null;
  const pos = ['#board', '.bench ul', '.scroll'].map(s => [s, $(s, el)]).filter(x => x[1]).map(([s, n]) => [s, n.scrollLeft, n.scrollTop]);
  // Folded parts keep the state the person gave them.
  const folds = new Map([...el.querySelectorAll('details[id]')].map(d => [d.id, d.open])), top = el.scrollTop;
  el.innerHTML = content;
  settle(el);
  for (const [s, l, t] of pos) { const n = $(s, el); if (n) { n.scrollLeft = l; n.scrollTop = t; } }
  for (const d of el.querySelectorAll('details[id]')) if (folds.has(d.id)) d.open = folds.get(d.id);
  el.scrollTop = top;
  const n = sel && $(sel, el);
  if (n) { n.focus({ preventScroll: true }); if (caret) n.setSelectionRange(...caret); }
}
function render() {
  if (!S.ev || dragging) return;
  document.title = `${VIEWS[S.view]}, ${S.ev.event.name}`;
  put(app, shell());
  if (panel) put(panel.el, panel.fn());
  paintQr();
}
function go(view) {
  S.view = VIEWS[view] ? view : 'dashboard';
  const url = `/e/${S.ev.event.id}/${S.view}`;
  if (location.pathname !== url) history.pushState(null, '', url);
  S.picked = null;
  render();
  window.scrollTo(0, 0);
  $('#main')?.focus({ preventScroll: true }); // tells screen readers the page changed
  if (S.view === 'history') loadLog().catch(x => toast(x.message, true));
}
let loading = null, again = false;
/** Says out loud, once, when someone has just dropped out. The alert itself stays on the dashboard until it is solved. */
const heard = new Set();
let askedAuto = 0;
function announceUrgent(quiet = false) {
  for (const n of S.ev.autoNews || []) {
    if (heard.has(`auto-${n.id}`)) continue;
    heard.add(`auto-${n.id}`);
    if (!quiet) toast(`Filled automatically: ${withTimes(n.text.replace(/^filled a gap: /, '').replace(/\. Why: .*$/, ''))}`);
  }
  if (S.ev.event.fillMode === 'auto' && Date.now() - askedAuto > 30_000 && proposals().some(r => r.urgent && r.option)) {
    askedAuto = Date.now();
    api('POST', `/events/${S.ev.event.id}/autofill`).then(() => refresh()).catch(() => {});
  }
  for (const a of buildAlerts(S.ev, Date.now()).filter(x => ['urgent', 'incident'].includes(x.type) && !heard.has(x.key))) {
    heard.add(a.key);
    if (quiet) continue;
    if (a.type === 'urgent') toast(`Urgent: ${a.person.name} ${a.left ? 'had to leave' : "can't come to"} ${a.postName}. Find someone on the dashboard`, true);
    else if (a.incident.reporter !== S.user.name) toast(`${a.level === 'red' ? 'Needs help now' : 'New problem'}: ${kindOfIncident(a.incident.kind)[1]}${a.postName ? ` at ${a.postName}` : ''}. See the dashboard`, a.level === 'red');
  }
}
function refresh() {
  if (loading) { again = true; return loading; }
  const id = S.ev.event.id;
  return (loading = (async () => {
    do {
      again = false;
      const st = await api('GET', `/events/${id}/state`);
      if (S.ev.event.id === id) S.ev = st;
    } while (again);
  })().finally(() => { loading = null; })).then(() => {
    announceUrgent();
    render();
    if (S.view === 'history' && S.log.length <= 50) return loadLog();
  });
}
async function selectEvent(id) {
  const st = await api('GET', `/events/${id}/state`);
  S.ev = st;
  announceUrgent(true); // what was already there when the event opened is on the dashboard, not news
  S.open.clear(); S.picked = S.day = null; S.hp = '';
  localStorage.setItem('event', id);
  listen(id);
}
/** For hosts without a lasting connection: asks every few seconds whether anything changed. */
function poll(id) {
  let last = null, busy = false;
  const ask = async () => {
    if (busy || document.hidden) return;
    busy = true;
    try {
      const { version } = await api('GET', '/version'), back = S.offline;
      if (S.ev?.event.id !== id) return;
      S.offline = false;
      if (back || (last !== null && version !== last)) await refresh();
      last = version;
    } catch (e) {
      if (e.status === 401) { me.close(); start(); } else if (!S.offline) { S.offline = true; render(); }
    } finally { busy = false; }
  };
  const timer = setInterval(ask, 5000), me = { close: () => clearInterval(timer) };
  ask();
  return me;
}
function listen(id) {
  stream?.close();
  if (S.poll) { stream = poll(id); return; }
  const me = stream = new EventSource(`/api/events/${id}/stream`);
  me.onmessage = () => refresh().catch(() => {});
  me.onopen = () => { if (S.offline) { S.offline = false; refresh().catch(() => {}); } };
  me.onerror = () => {
    if (me !== stream) return;
    if (!S.offline) { S.offline = true; render(); }
    if (me.readyState !== EventSource.CLOSED) return; // the browser is already retrying
    // It gives up after an HTTP error, for example while the server restarts, so keep trying.
    setTimeout(async () => {
      if (me !== stream) return;
      const gone = await api('GET', '/me').then(m => !m.user, () => false);
      if (me !== stream) return;
      if (gone) { S.offline = false; start(); } else listen(id);
    }, 3000);
  };
}
// Statuses depend on the clock, so redraw even when no data changes.
// When a shift ends, the next request closes it on the server, so ask for the result.
setInterval(() => {
  if (document.hidden || !S.ev) return;
  const now = Date.now(), over = S.ev.assignments.some(a => isPresent(a) && byId(S.ev.shifts, a.shiftId).end <= now);
  if (over) refresh().catch(() => {}); else render();
}, 30_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.ev) refresh().catch(() => {}); });
window.addEventListener('popstate', () => { if (S.ev) start(); });

/** `door`: someone scanned a check-in code on a phone that does not know them yet. Once signed in, `door.then` checks them in. */
function accountPage(setup, door = null) {
  app.innerHTML = html`<div class="gate">${gateArt(setup ? 'Every post covered' : 'One team, every post covered', setup ? 'See who is here, who is late and what needs you next.' : 'Volunteers choose shifts and check themselves in. Organizers see who is here and what needs them next.')}
    <main class="gate-form"><h1>${setup ? 'Create the first organizer account' : door ? 'Who is checking in?' : 'Sign in'}</h1>${setup ? html`<p class="lead">You can add more organizers later.</p>` : door ? html`<p class="lead">Sign in once as a volunteer of ${door.event}. Next time a scan is enough.</p>` : ''}
    <form>${setup ? html`<label>Your name<input name="name" required maxlength="120" autocomplete="name"></label>` : ''}<label>Email<input name="email" type="email" required autocomplete="username"></label>
    ${passwordField(setup)}
    <p class="error" role="alert"></p><button class="primary big" type="submit">${setup ? 'Create account' : 'Sign in'}</button></form>
    ${setup ? '' : html`<p class="hint">Volunteer without a password? Open your personal link and set one there.</p>`}</main></div>`;
  wirePassword(app); wireCrowd(app);
  onSubmit($('form'), async f => {
    if (setup) { await api('POST', '/setup', f); await cheer(app); return start(); }
    const { organizer, passes } = await api('POST', '/login', f);
    remember(...passes.map(p => p.token));
    if (door) { if (!passes.length) throw new Error(`This account is not a volunteer of ${door.event}.`); await cheer(app); return door.then(); }
    await cheer(app);
    const ahead = passes.filter(p => p.end > Date.now()), mine = ahead.length ? ahead : passes;
    if (organizer && !passes.length) return start();
    if (!organizer && mine.length === 1) { location.href = `/pass/${mine[0].token}`; return; }
    $('.gate-form').innerHTML = html`<h1>Where to?</h1>${organizer ? html`<a class="btn big" href="/">Organizer desk</a>` : ''}${mine.toReversed().map(p => html`<a class="btn big" href="/pass/${p.token}">${p.name}<span class="hint">${day(p.start)}</span></a>`)}`;
  });
}
async function start() {
  const [, a, b, c] = location.pathname.split('/');
  if (a === 'apply') return applyPage(b);
  if (a === 'pass') return passPage(b);
  if (a === 'here') { let tried = false; const go = () => herePage(b, c, event => { if (tried) toast(`You are not on the list of ${event}.`, true); tried = true; accountPage(false, { event, then: go }); }); return go(); }
  const me = await api('GET', '/me');
  setBase(me.base);
  if (!me.user) { S.ev = null; stream?.close(); stream = null; closeForms(); return accountPage(me.needsSetup); }
  S.user = me.user; S.poll = me.poll;
  S.events = await api('GET', '/events');
  if (!S.events.length) {
    app.innerHTML = html`<div class="gate">${gateArt('Every post covered', 'See who is here, who is late and what needs you next.')}<main class="gate-form"><h1>Create your first event</h1><p class="lead">Start by creating your event. Then add posts, shifts and volunteers.</p><button class="primary big" data-act="new-event">${icon('plus')}Create an event</button></main></div>`;
    wireCrowd(app);
    return;
  }
  const want = a === 'e' ? +b : +localStorage.getItem('event');
  const ev = byId(S.events, want) || S.events.findLast(e => e.end > Date.now()) || S.events[0]; // under way or next
  if (S.ev?.event.id !== ev.id) await selectEvent(ev.id);
  go(c || 'dashboard');
}
start().catch(e => { app.innerHTML = html`<main class="narrow"><h1>Could not load</h1><p>${e.message}</p><p><a href="/">Try again</a></p></main>`; });
