// Everything volunteers see: the application form and their own small app.
// What they may do is decided by the server (see "volunteers" in server.js); this file only shows it.
import { $, html, api, when, toInput, fromInput, onSubmit, ask, toast, copy, mark, face, clock, day, sameDay, span, duration, openDialog, passwordField, wirePassword, address, setBase } from './lib.js';
import { calendar, daySwitch, eventDays, onDay, tile } from './calendar.js';
import { badgeOf, bar, date, levelCard, medal, shown, stars, stats } from './rewards.js';
import { BADGES, UNRATED, LEVELS, SHIFTS_PER_DAY, SHOWCASE, XP } from '/shared/rewards.js';
import { EARLY, SOON } from '/shared/rules.js';
import { urgentDialog } from './urgent.js';
import { reportDialog, reportState } from './incident.js';
import { kindOfIncident } from '/shared/rules.js';
import { icon } from './icons.js';
import { scanCode } from './scan.js';
import { booth, confetti, portrait, scene, settle, thing } from './art.js';

const app = $('#app');
const top_ = (title, text, kind = 'sway') => html`<header class="band"><div><p class="brand">${mark()}<span>Volunteer desk</span></p><h1>${title}</h1>${text ? html`<p>${text}</p>` : ''}</div><div class="onband">${scene(kind)}</div></header>`;
const where = e => html`${icon('clock', 18)}${when(e.start, e.end)}${e.location && html`<br>${icon('map-pin', 18)}${e.location}`}`;
const problem = msg => { app.innerHTML = html`${top_('This page is not available', '', 'wait')}<main class="narrow"><p class="panel">${msg}</p></main>`; };

export async function applyPage(slug) {
  let e;
  try { e = await api('GET', `/public/apply/${slug}`); } catch (x) { return problem(x.message); }
  document.title = `Volunteer at ${e.name}`;
  if (!e.open) return problem(`Applications for ${e.name} are closed.`);
  app.innerHTML = html`${top_(`Volunteer at ${e.name}`, where(e))}<main class="narrow">
    <form class="panel">
      <label>Full name<input name="name" required maxlength="120" autocomplete="name"></label>
      <label>Email<input name="email" type="email" required maxlength="200" autocomplete="email"></label>
      <label>Phone <span class="opt">so we can reach you on the day</span><input name="phone" type="tel" maxlength="40" autocomplete="tel"></label>
      ${e.posts.length ? html`<label>Where would you like to help?<select name="preferredPostId"><option value="">Anywhere</option>
        ${e.posts.map(p => html`<option value="${p.id}">${p.name}${p.location && ` (${p.location})`}</option>`)}</select></label>` : ''}
      <div class="two">
        <label>Available from<input type="datetime-local" name="availStart" value="${toInput(e.start)}"></label>
        <label>Available until<input type="datetime-local" name="availEnd" value="${toInput(e.end)}"></label>
      </div>
      <label>Anything we should know? <span class="opt">optional</span><textarea name="notes" maxlength="1000" rows="3"></textarea></label>
      ${passwordField(true, 'Choose a password')}
      <p class="hint">You will use your email and this password to sign in and see your shifts.</p>
      <p class="hint">The organizers use these details only to plan and run this event.</p>
      <p class="error" role="alert"></p>
      <button class="primary big" type="submit">Send application</button>
    </form></main>`;
  wirePassword(app);
  onSubmit($('form'), async f => {
    const r = await api('POST', `/public/apply/${slug}`, { ...f, availStart: fromInput(f.availStart), availEnd: fromInput(f.availEnd) });
    location.href = `/pass/${r.token}`;
  });
}

// ---- the volunteer app ----
const TABS = { home: ['user', 'Account'], calendar: ['calendar-range', 'Calendar'], checkin: ['scan-line', 'Check in'], team: ['trophy', 'Team'], info: ['info', 'Info'] };
const SUB = { badges: 'Badges' }; // opened from Account

// The personal links opened on this phone, latest first. They say who is scanning when the phone's own camera app opens a check-in code.
const passes = () => { try { return JSON.parse(localStorage.getItem('passes')) || []; } catch { return []; } };
export const remember = (...tokens) => localStorage.setItem('passes', JSON.stringify([...new Set([...tokens, ...passes()])].slice(0, 10)));
/** What a scan answered when it did not check someone in. */
const SAID = {
  elsewhere: r => [`Your post is ${r.post}`, `${r.location ? `You find it at ${r.location}. ` : ''}Scan the code there.`],
  early: r => ['A little early', `${r.post} starts at ${clock(r.start)}. Scan again from ${clock(r.start - EARLY)}.`],
  replaced: r => ['Your spot was filled', `Someone else is at ${r.post} now. Ask an organizer where you can help.`],
  off: r => ['Please talk to an organizer', `You were taken off ${r.post}. They can put you back.`],
  none: () => ['No shift for you right now', 'Choose one in the calendar, or ask an organizer.'],
};
/** Opened by the phone's own camera app: checks in whoever uses this phone. `signIn` is asked when nobody is known here yet. */
export async function herePage(code, post, signIn, only = passes()) {
  let r;
  try { r = await api('POST', '/public/here', { code, post, passes: only }); } catch (x) { return problem(x.message); }
  if (r.kind === 'who') return signIn(r.event);
  if (r.kind === 'choose') {
    app.innerHTML = html`${top_('Who is checking in?', r.event)}<main class="narrow choose">${r.people.map(x => html`<button class="big" data-pass="${x.token}">${face(x.name, 'happy')}${x.name}</button>`)}</main>`;
    app.querySelectorAll('[data-pass]').forEach(b => { b.onclick = () => herePage(code, post, signIn, [b.dataset.pass]); });
    return;
  }
  history.replaceState(null, '', `/pass/${r.pass}#checkin`); // reloading does not scan again
  return passPage(r.pass, r);
}

export async function passPage(token, said = null) {
  let p, raw = '', chosenDay = null, onlyFree = false, sheet = null, team = null, scope = 'event';
  const tab = () => { const h = location.hash.slice(1); return TABS[h] || SUB[h] ? h : 'home'; };
  const send = (path, body) => api('POST', `/public/pass/${token}/${path}`, body);
  const postAt = id => p.posts.findIndex(x => x.id === id);
  const named = id => html`<span class="named">${tile(p.posts[postAt(id)].name, postAt(id))}${p.posts[postAt(id)].name}</span>`;

  /** How one shift looks to this volunteer. */
  function view(s) {
    const me = s.team.find(x => x.me), swap = !me && s.team.find(x => x.cover && !x.why), free = s.open && !s.why;
    return { me, swap, kind: me ? 'mine' : free && s.urgent ? 'urgent' : swap ? 'swap' : free ? 'free' : 'other' };
  }
  /** Who works with this volunteer on the shift they are at, or on their next one. */
  const mates = () => { const n = p.shifts.find(s => s.end > Date.now() && !s.out); return (n && p.calendar.find(s => s.id === n.shiftId)?.team || []).filter(m => !m.me).map(m => m.name); };
  const helpable = () => p.calendar.filter(s => view(s).kind === 'swap');
  /** The post this volunteer is at now, or will be next: the most likely place of a problem they report. */
  const herePost = () => (p.shifts.find(x => x.in) || p.shifts.find(x => x.end > Date.now()))?.postId ?? null;
  const reports = () => html`<section class="panel report-bar">${thing('cone', 52)}<div class="txt"><b>See a problem?</b><span>The organizers hear about it straight away.</span></div><button data-do="report">${icon('flag', 18)}Report a problem</button></section>
    ${p.reports?.length ? html`<section><h2>Problems you reported</h2><ul class="panel reports">${p.reports.map(r => { const [si, st, sc] = reportState(r), k = kindOfIncident(r.kind), at = p.posts.find(x => x.id === r.postId);
      return html`<li><span class="disc">${icon(k[2], 18)}</span><div class="txt"><b>${k[1]}${at ? ` at ${at.name}` : ''}${r.urgent ? html` <span class="sig red">${icon('octagon-alert', 12)}<span class="w">Now</span></span>` : ''}</b><span>${r.text}</span><span class="rstate ${sc}">${icon(si, 16)}${st}</span></div><time>${clock(r.at)}</time></li>`; })}</ul></section>` : ''}`;
  const urgentCalls = () => p.calendar.filter(s => view(s).kind === 'urgent').sort((a, b) => a.start - b.start);
  /** A red call for help at the top of Account and Calendar, while a spot opened by an urgent alert is still empty. */
  // Placed by automatic filling or an organizer's approved suggestion: they say whether they can come.
  const placedBanner = () => p.shifts.filter(x => x.placed && x.end > Date.now()).map(x => { const from = x.placed.movedFrom;
    return html`<section class="placed-call" role="status"><span class="disc">${icon('user-check', 22)}</span><div class="txt"><b>${from ? `You have been moved to ${x.post}` : `You have been added to ${x.post}`}</b><span>${when(x.start, x.end)}${x.location ? `, ${x.location}` : ''}. ${from?.post ? `Instead of ${from.post}, ${when(from.start, from.end)}, so both spots are covered.` : 'A spot opened and you were the best fit.'} Can you come?</span></div>
      <div class="row"><button class="primary" data-do="placed-yes" data-id="${x.id}">I'll be there</button><button data-do="placed-no" data-id="${x.id}">I can't</button></div></section>`; });
  const urgentBanner = () => urgentCalls().slice(0, 1).map(s => { const x = p.posts[postAt(s.postId)], live = s.start <= Date.now();
    return html`<section class="urgent-call" role="status"><span class="disc">${icon('octagon-alert', 22)}</span><div class="txt"><b>${x.name} needs someone ${live ? 'now' : 'soon'}</b><span>${when(s.start, s.end)}${x.location ? `, ${x.location}` : ''}${urgentCalls().length > 1 ? `. ${urgentCalls().length - 1} more in the calendar` : ''}</span></div><button class="primary" data-do="take" data-id="${s.id}">I can go</button></section>`; });
  const ownActions = x => (x.out || x.end <= Date.now() ? '' : x.in || x.start - Date.now() <= SOON
    ? html`<div class="row">${!x.in && x.start - Date.now() <= EARLY ? html`<a class="btn primary" href="#checkin">${icon('scan-line', 18)}Check in</a>` : ''}<button class="alarm-soft" data-do="urgent" data-id="${x.id}">${icon('octagon-alert', 18)}Something came up</button></div>`
    : html`<div class="row">${x.cover ? html`<button data-do="uncover" data-id="${x.id}">Stop looking</button>` : html`<button data-do="cover" data-id="${x.id}">${icon('repeat-2', 18)}Find a replacement</button>`}<button class="danger" data-do="cancel" data-id="${x.id}">I can't come</button></div>`);
  const ownState = x => (x.in ? html`<p class="ok-text">${icon('circle-check', 18)}You are checked in. Check-out happens by itself at ${clock(x.end)}</p>` : x.cover ? html`<p class="warn">Looking for a replacement. The shift is yours until someone takes it.</p>` : '');

  // ---- added from an organizer's list: check the details once (see /confirm in server.js) ----
  let slots = null; // what the form shows: [{ day, from: 'HH:MM', to: 'HH:MM' }], kept across redraws
  const midnight = t => new Date(t).setHours(0, 0, 0, 0);
  const hhmm = t => new Date(t).toTimeString().slice(0, 5);
  const daysOf = e => { const out = []; for (const d = new Date(midnight(e.start)); d.getTime() < e.end; d.setDate(d.getDate() + 1)) out.push(d.getTime()); return out; };
  const at = (dayMs, v) => { const [h, m] = v.split(':').map(Number); const d = new Date(dayMs); d.setHours(h, m, 0, 0); return d.getTime(); };
  /** A time slot split into one row per day, as the form edits them. */
  const toRows = list => list.flatMap(x => daysOf(p.event).filter(d => d < x.end && at(d, '23:59') > x.start)
    .map(d => ({ day: d, from: hhmm(Math.max(x.start, d)), to: x.end >= at(d, '23:59') ? '23:59' : hhmm(x.end) })));
  const needsCheck = () => p.imported && !p.imported.confirmed && p.status !== 'declined';
  function confirmCard() {
    const x = p.imported, days = daysOf(p.event);
    slots ||= x.slots.length ? toRows(x.slots) : days.map(d => ({ day: d, from: hhmm(Math.max(p.event.start, at(d, '08:00'))), to: '22:00' }));
    return html`<section class="panel confirm-card" id="confirm"><h2>${icon('user-check', 22)}Please check your details</h2>
      <p>The organizers added you to ${p.event.name} from a sign-up form. Check that they understood you, so they plan your shifts at the right times. You do not need an account.</p>
      <form id="cform">
        <p class="hint">Email: ${x.email}</p>
        <label>Phone <span class="opt">so they can reach you on the day</span><input name="phone" type="tel" maxlength="40" value="${x.phone}" autocomplete="tel"></label>
        <fieldset><legend>When you can help</legend>
          ${x.text ? html`<p class="hint">You wrote: “${x.text}”.${x.status === 'needs_review' ? ' We could not tell the times from this, so please set them.' : x.slots.length ? ' This is what we understood:' : ''}</p>` : ''}
          <ul class="slot-rows">${slots.map((r, i) => html`<li><select data-slot="${i}" data-k="day" aria-label="Day">${days.map(d => html`<option value="${d}" ${d === r.day ? 'selected' : ''}>${day(d)}</option>`)}</select>
            <input type="time" data-slot="${i}" data-k="from" value="${r.from}" aria-label="From" required><span>to</span><input type="time" data-slot="${i}" data-k="to" value="${r.to}" aria-label="Until" required>
            <button type="button" class="quiet sm" data-do="slot-del" data-id="${i}" aria-label="Remove this time">${icon('x', 16)}</button></li>`)}</ul>
          <button type="button" class="sm" data-do="slot-add">${icon('plus', 16)}Add a time</button>
        </fieldset>
        <label class="check"><input type="checkbox" name="agree" required><span>The organizers may use my name, email, phone and these times to plan and run this event.<span class="opt">You can ask them to delete your details at any time.</span></span></label>
        <p class="error" role="alert"></p>
        <div class="row"><button class="primary" type="submit">That's right</button><button type="button" class="quiet" data-do="optout">I don't want to volunteer</button></div>
      </form></section>`;
  }
  function wireConfirm() {
    const f = $('#cform');
    if (!f) return;
    f.addEventListener('input', e => { const t = e.target; if (t.dataset.slot) slots[t.dataset.slot][t.dataset.k] = t.dataset.k === 'day' ? Number(t.value) : t.value; });
    onSubmit(f, async v => {
      if (!slots.length) throw new Error('Add at least one time when you can help');
      const list = slots.map(r => ({ start: at(r.day, r.from), end: r.to === '23:59' ? at(r.day, '23:59') + 60000 : at(r.day, r.to) }));
      if (list.some(r => r.end <= r.start)) throw new Error('Each time must end after it starts');
      await send('confirm', { phone: v.phone, slots: list, agree: v.agree === 'on' });
      slots = null;
      toast('Thank you. The organizers can plan with your times');
      await load(true);
    });
  }

  const back = html`<a class="btn quiet back" href="#home">${icon('undo-2', 18)}Back</a>`;
  let moreXp = false, all = false;
  const opened = new Set();
  const settings = () => html`<section><h2>Settings</h2><div class="panel folds">
      <details id="set-pw"><summary>${icon('lock', 18)}${p.hasLogin ? 'Change your password' : 'Set a password'}</summary><form id="pwform">${p.hasLogin ? '' : html`<p class="hint">Then you can sign in with your email instead of your personal link.</p>`}
        ${p.hasLogin ? passwordField(false, 'Current password', 'current') : ''}${passwordField(true, p.hasLogin ? 'New password' : 'Password')}<p class="error" role="alert"></p><button class="primary" type="submit">Save password</button></form></details>
      <details id="set-rights"><summary>${icon('check', 18)}What you can do here</summary><ul class="rights">${[p.event.selfSignup && 'Choose free shifts in the calendar', p.event.selfSignup ? 'Find a replacement, or take over from someone' : 'Ask for a replacement', 'Give up a shift before it starts', 'Earn badges and choose whether your place is shown'].filter(Boolean).map(x => html`<li>${icon('check', 18)}${x}</li>`)}</ul><p class="hint">${p.event.selfSignup ? 'Organizers plan the event, approve people, check everyone in and rate finished shifts.' : 'For this event the organizers decide who works where.'}</p></details>
      <button class="go" data-do="copy">${icon('copy', 18)}<span class="txt">Copy my personal link<small>It opens this page. Keep it to yourself.</small></span></button>
      <a class="go" href="/" data-do="bye">${icon('log-out', 18)}Sign out</a></div></section>`;
  function progressCard() {
    const g = p.progress, top = shown(g), place = team?.event.list.find(x => x.me)?.place;
    const next = g.badges.filter(b => !b.at).sort((a, b) => b.have / badgeOf(b.key).need - a.have / badgeOf(a.key).need)[0];
    return html`<section><h2>My progress</h2><div class="panel prog"><div class="vcard">${levelCard(g)}</div>${stats(g)}
      <div class="links"><a class="go" href="#badges"><span class="txt">My badges${top.length ? '' : html`<small>Next: ${badgeOf(next.key).name}</small>`}</span><span class="minis">${top.length ? top.map(k => medal(k, { size: 36, label: badgeOf(k).name })) : medal(next.key, { locked: true, size: 36 })}</span>${icon('chevron-right', 18)}</a>
        ${place ? html`<a class="go" href="#team"><span class="txt">My place at this event</span><b>${place}</b>${icon('chevron-right', 18)}</a>` : ''}</div></div></section>`;
  }

  const pages = {
    home() {
      const now = Date.now(), next = p.shifts.filter(s => s.end > now && !s.out), n = next[0], help = helpable();
      const free = p.calendar.some(s => view(s).kind === 'free');
      const pick = html`<a class="btn ${n ? '' : 'primary'}" href="#calendar">${icon('calendar-plus', 18)}${free ? 'Choose a shift' : 'Open the calendar'}</a>`;
      const card = x => html`<article class="panel vcard"><h3 class="named" style="margin:0">${named(x.postId)}</h3><p class="slot">${icon('clock', 16)}${when(x.start, x.end)}</p>${x.location && html`<p class="slot">${icon('map-pin', 16)}${x.location}</p>`}${x.notes && html`<p class="hint">${x.notes}</p>`}${ownState(x)}${ownActions(x)}</article>`;
      const lead = next.filter((x, i) => !i || x.cover), rest = next.filter(x => !lead.includes(x));
      return html`<section class="hero play me"><div class="say">${portrait(p.name, p.progress.level.number)}<div><p class="when">${p.name}</p><h1>${!n ? 'You have no shifts yet' : n.in ? `You are at ${n.post}` : n.start <= now ? `${n.post} is waiting for you` : `${n.post} in ${duration(n.start - now)}`}</h1>${pick}</div></div>${scene('peek', mates())}</section>
        ${needsCheck() ? confirmCard() : ''}${placedBanner()}${urgentBanner()}
        ${next.length ? html`<section><h2>${next.length > 1 ? 'My next shift' : 'My shift'}</h2><div class="cards">${lead.map(card)}</div>
          ${rest.length ? html`<details id="more-shifts" class="rest"><summary>${icon('calendar-range', 18)}${rest.length === 1 ? '1 more shift' : `${rest.length} more shifts`}</summary><div class="cards">${rest.map(card)}</div></details>` : ''}</section>` : ''}
        ${help.length ? html`<section><h2>Can you help someone?</h2><div class="cards">${help.slice(0, 2).map(s => html`<article class="panel vcard"><h3 class="named" style="margin:0">${named(s.postId)}</h3><p class="slot">${icon('clock', 16)}${when(s.start, s.end)}</p><div class="row"><button class="primary" data-do="open" data-id="${s.id}">Take over from ${view(s).swap.name}</button></div></article>`)}</div></section>` : ''}
        ${reports()}
        ${progressCard()}
        ${settings()}`;
    },
    badges() {
      const g = p.progress, got = g.badges.filter(b => b.at).length;
      return html`${back}<section class="hero play"><div class="say"><div><p class="when">${got} of ${BADGES.length} earned</p><h1>Badges</h1></div></div>${scene('juggle', [p.name])}</section>
        <ul class="medals">${g.badges.map(b => { const x = badgeOf(b.key); return html`<li><button data-do="badge" data-id="${b.key}" class="${b.at ? '' : 'locked'}">${medal(b.key, { locked: !b.at, size: 92 })}<b>${x.name}</b>${b.at ? html`<span class="hint">${g.showcase.includes(b.key) ? 'On your profile' : date(b.at)}</span>` : html`${bar(b.have / x.need, `${b.have} of ${x.need}`)}<span class="hint">${b.have} of ${x.need}</span>`}</button></li>`; })}</ul>
        <div class="cards"><section class="panel"><h2>Levels</h2><ol class="ladder">${LEVELS.map((l, i) => html`<li class="${g.level.number > i ? 'done' : ''}" ${g.level.number === i + 1 ? html`aria-current="step"` : ''}><i>${g.level.number > i + 1 ? icon('check', 14) : i + 1}</i><b>${l.name}</b><span class="hint">${l.xp} XP</span></li>`)}</ol></section>
        <section class="panel"><h2>Your ${g.xp} XP</h2>${g.log.length ? html`<ul class="xplog">${g.log.slice(0, moreXp ? 50 : 6).map(x => html`<li><span>${x.text}<small class="role">${x.event}, ${date(x.at)}</small></span><b>${x.xp ? `+${x.xp}` : 'hours only'}</b></li>`)}</ul>${!moreXp && g.log.length > 6 ? html`<button class="quiet" data-do="xp">Show more</button>` : ''}` : html`<p class="hint">Your first XP arrives after your first finished shift.</p>`}
          <details id="xp-rules"><summary>How XP works</summary><ul class="rules"><li>Finished shift: ${XP.shift} XP, up to ${SHIFTS_PER_DAY} a day</li><li>Event completed: ${XP.event} XP, and ${XP.first} more for your first</li><li>Team challenge: ${XP.team} XP once per event, when everyone needed on your shift comes</li></ul><p class="hint">A shift counts once you checked in and stayed for at least half of it. Check-out is automatic. Cancelled or changed shifts never cost you anything. Something missing? Ask an organizer to correct it.</p></details></section></div>`;
    },
    team() {
      const b = team?.[scope], top = b?.list.slice(0, 3) || [], list = b ? b.list.slice(3) : [], few = all ? list : list.slice(0, 12);
      const who = x => (x.me ? 'You' : x.name);
      return html`<div class="head page" style="margin:0"><h1>Team</h1><div class="seg" role="group" aria-label="Which leaderboard">${[['event', 'This event'], ['all', 'All time']].map(([k, l]) => html`<button data-do="scope" data-id="${k}" aria-pressed="${scope === k}">${l}</button>`)}</div></div>
        ${!b ? html`<p class="calm">${face(p.name)}Loading…</p>` : html`<div class="board-head"><h2>${scope === 'event' ? `Leaderboard: ${p.event.name}` : 'Leaderboard: all time'}</h2>
        <p class="lead">${b.people} ${b.people === 1 ? 'volunteer' : 'volunteers'}${b.shifts ? `, ${b.hours} hours together` : '. The first finished shift takes the top place.'}</p></div>
        <ol class="podium ${b.shifts ? 'won-it' : ''}">${b.shifts ? html`<li class="paper" aria-hidden="true">${confetti}</li>` : ''}${[1, 0, 2].map(i => { const x = top[i]; return x ? html`<li class="p${i + 1} ${x.me ? 'me' : ''}"><span class="av">${face(x.name, 'happy')}</span><b>${who(x)}</b><span class="hint">${stars(x.rating)} ${x.hours} h</span><span class="step"><b><span class="sr">Place </span>${x.place}</b><span>${x.points} points</span></span></li>` : html`<li class="p${i + 1}" aria-hidden="true"><i class="av open"></i><span class="hint">Free</span><span class="step"><b>${i + 1}</b></span></li>`; })}</ol>
        ${few.length ? html`<ol class="ranks panel">${few.map(x => html`<li class="${x.me ? 'me' : ''}"><span class="place">${x.place}</span><span class="av">${face(x.name, 'happy')}</span><span class="who col"><b>${who(x)}</b><span class="hint">${stars(x.rating)} ${x.hours} h, ${x.level}</span></span><span class="minis">${x.badges.map(k => medal(k, { size: 34, label: badgeOf(k).name }))}</span><b class="xp">${x.points}<small> points</small></b></li>`)}</ol>${few.length < list.length ? html`<button data-do="everyone">Show all ${b.list.length}</button>` : ''}` : ''}
        ${b.rest.length ? html`<section><h2>${b.shifts ? 'Also on the team' : 'Everyone on the team'}</h2><ul class="crew">${b.rest.map(x => html`<li class="${x.me ? 'me' : ''}"><span class="av">${face(x.name, 'ok')}</span>${who(x)}</li>`)}</ul></section>` : ''}
        <section class="panel folds"><label class="check"><input type="checkbox" data-do="ranked" ${team.ranked ? 'checked' : ''}><span>Show my place<span class="opt">Off: the team sees only your name, without stars, hours or points.</span></span></label>
        <details id="rank-rules"><summary>${icon('info', 18)}How places work</summary><p>Points are the hours of a finished shift times its stars. Organizers give 1 to 5 stars after each shift; a shift without stars counts as ${UNRATED}.</p><p class="hint">A third shift on the same day adds hours but no points.</p></details></section>`}`;
    },
    calendar() {
      const now = Date.now(), { days, key } = eventDays(p.event, p.calendar, chosenDay, now), all = onDay(p.calendar, key);
      const good = all.filter(s => ['free', 'swap', 'urgent'].includes(view(s).kind)), shown = onlyFree ? good : all;
      const cols = onlyFree ? p.posts.filter(x => good.some(s => s.postId === x.id)) : p.posts;
      return html`<div class="head page" style="margin:0"><h1>Calendar</h1>${daySwitch(days, key, now, day, (d, on, label) => html`<button data-do="day" data-id="${d}" aria-pressed="${on}">${label}</button>`)}
          ${p.event.selfSignup ? html`<div class="calbar"><button class="tog" data-do="free" aria-pressed="${onlyFree}"><i class="av open" aria-hidden="true"></i>Free for me<b>${good.length}</b></button></div>` : ''}</div>
        ${placedBanner()}${urgentBanner()}
        <div>${!p.posts.length || !all.length ? html`<p class="calm">${thing('moon', 52)}No shifts are planned for this day yet.</p>` : onlyFree && !good.length ? html`<p class="calm">${face(p.name, 'happy')}Nothing is free for you on this day.</p>`
          : calendar({ event: p.event, key, all, shown, posts: cols, now, block, head: x => html`${tile(x.name, postAt(x.id))}<b>${x.name}</b>` })}
        <ul class="key" aria-hidden="true"><li><span class="sig mine">${icon('check', 14)}</span>Your shift</li>${p.event.selfSignup ? html`<li><span class="sig red">${icon('octagon-alert', 14)}</span>Needed urgently</li><li><span class="sig free">${icon('plus', 14)}</span>Free spot for you</li><li><span class="sig swap">${icon('repeat-2', 14)}</span>Wants a replacement</li>` : ''}<li><i class="av here"></i>Here</li></ul></div>`;
    },
    checkin() {
      const now = Date.now(), here = p.shifts.find(x => x.in && !x.out && x.end > now), next = p.shifts.find(x => !x.in && !x.out && x.end > now), opens = next && next.start - EARLY, open = next && now >= opens;
      const card = (tone, title, text) => html`<div class="scanned ${tone}" role="status"><span class="av ${tone === 'green' ? 'here' : ''}">${face(p.name, tone === 'green' ? 'happy' : 'ok')}</span><div><p><b>${title}</b></p><p>${text}</p></div></div>`;
      if (here) return html`<div class="desk-in"><section class="scanner">${scene('sway', mates())}<h1>You're here, ${p.name.split(/\s+/)[0]}</h1>${card('green', here.post, html`${here.location ? `${here.location}, until` : 'Until'} ${clock(here.end)}`)}<p class="hint">Just leave when your shift ends. You are checked out by itself.</p></section></div>`;
      return html`<div class="desk-in"><section class="scanner">${scene(open ? 'arrive' : 'peek', [p.name, ...mates()])}<h1>Check in</h1>${said && SAID[said.kind] && !(open && said.kind === 'early') ? card('yellow', ...SAID[said.kind](said)) : html`<p class="lead">${open ? next.location ? `Go to ${next.post}, ${next.location}, and scan the code there.` : `Go to ${next.post} and scan the code there.` : next ? `Check-in opens ${sameDay(opens, now) ? '' : `${day(opens)} `}at ${clock(opens)}.` : 'You have no shift coming up.'}</p>`}
        <button class="${open ? 'primary ' : ''}big" data-do="scan">${icon('scan-line', 22)}Scan the code</button>${next ? html`<p class="hint">${next.post}, ${when(next.start, next.end)}</p>` : ''}</section></div>`;
    },
    info() {
      const e = p.event, now = Date.now(), bring = e.bring.split(/[\n,;]+/).map(x => x.trim()).filter(Boolean);
      const mine = new Set(p.shifts.filter(s => s.end > now).map(s => s.postId));
      const at = id => { const l = p.calendar.filter(s => s.postId === id); return l.length ? [Math.min(...l.map(s => s.start)), Math.max(...l.map(s => s.end))] : null; };
      const state = now < e.start ? `Starts in ${duration(e.start - now)}` : now < e.end ? `Under way, ends in ${duration(e.end - now)}` : 'This event has ended';
      const card = (i, title, body) => html`<section class="panel fact">${thing(i, 60)}<div><h2>${title}</h2>${body}</div></section>`;
      const facts = [
        e.meet && card('flag', 'Go here first', html`<p>${e.meet}</p>`),
        (e.contact || e.contactPhone) && card('talk', 'Questions? Call', html`<p>${e.contact}</p>${e.contactPhone && html`<a class="btn" href="tel:${e.contactPhone.replace(/[^+\d]/g, '')}">${icon('phone', 18)}${e.contactPhone}</a>`}`),
        bring.length && card('bag', 'Bring with you', html`<ul class="ticks">${bring.map(x => html`<li>${icon('check', 16)}${x}</li>`)}</ul>`),
        e.info && card('bulb', 'Good to know', html`<p class="info-text">${e.info}</p>`),
      ].filter(Boolean);
      // The event as its booths: every post in its own colour, with the people who work there behind the counter.
      const team = id => { const seen = new Map(); for (const s of p.calendar.filter(s => s.postId === id && s.end > now).sort((a, b) => a.start - b.start)) for (const m of s.team) if (!seen.has(m.name)) seen.set(m.name, { name: m.name, kind: m.here ? 'here' : 'due' }); return [...seen.values()].sort((a, b) => (b.kind === 'here') - (a.kind === 'here')); };
      const map = e.location && html`<a class="btn" target="_blank" rel="noreferrer" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(e.location)}">${icon('map-pin', 18)}Open map</a>`;
      const everyone = [...new Set(p.calendar.flatMap(s => s.team.map(m => m.name)))];
      return html`<section class="hero play ev-head"><div class="say">${thing(now < e.start ? 'calendar' : now < e.end ? 'tent' : 'moon', 96)}<div><p class="when">${state}</p><h1>${e.name}</h1><ul><li>${icon('clock', 18)}${when(e.start, e.end)}</li>${e.location && html`<li>${icon('map-pin', 18)}${e.location}</li>`}</ul>${map}</div></div>${scene(now < e.end ? 'sway' : 'doze', everyone)}</section>
        ${facts.length ? html`<div class="facts">${facts}</div>` : ''}
        <section><h2>On the day</h2><ol class="steps panel">${[['pin', 'Arrive', 'Go to your post'], ['scanner', 'Check in', 'Scan the code there'], ['cup', 'Leave', 'Just go. Your hours are counted']].map(([i, t, x]) => html`<li>${thing(i, 52)}<span><b>${t}</b><span class="hint">${x}</span></span></li>`)}</ol></section>
        ${p.posts.length ? html`<section><h2>Posts and people</h2><div class="booths">${p.posts.map((x, i) => { const t = at(x.id), crew = team(x.id); return booth({ colour: i, team: crew, cls: mine.has(x.id) ? 'mine' : '', attrs: html`data-do="place" data-id="${x.id}" aria-label="${x.name}. ${crew.length} on the team. Open details"`,
          head: html`<span class="sign"><b>${x.name}</b>${x.location && html`<small>${x.location}</small>`}</span>`, foot: html`<span class="sign end">${mine.has(x.id) ? html`<span class="yours">Your post</span>` : ''}${t ? html`<small>${sameDay(t[0], t[1] - 1) || t[1] - t[0] < 864e5 ? span(...t) : `${day(t[0])} to ${day(t[1])}`}</small>` : ''}</span>` }); })}</div></section>` : ''}`;
    },
  };
  function block(s, style) {
    const { me, kind } = view(s), x = p.posts[postAt(s.postId)], ended = s.end <= Date.now();
    const says = { mine: 'This is your shift', urgent: 'Needed soon, someone is missing', swap: 'Someone wants a replacement', free: 'Free spot for you', other: s.why || '' }[kind];
    return html`<div class="block c${postAt(s.postId) % 6} ${kind} ${ended ? 'ended' : ''}" style="${style}"><div class="in"><button class="hit" data-do="open" data-id="${s.id}" aria-label="${x.name}, ${when(s.start, s.end)}. ${says}" title="${says}"></button>
      <span class="top"><small>${span(s.start, s.end)}</small>${kind === 'mine' ? html`<span class="sig mine">${icon('check', 14)}<span class="w">Yours</span></span>` : kind === 'urgent' ? html`<span class="sig red">${icon('octagon-alert', 14)}<span class="w">Urgent</span></span>` : kind === 'swap' ? html`<span class="sig swap">${icon('repeat-2', 14)}<span class="w">Swap</span></span>` : kind === 'free' && !ended ? html`<span class="sig free">${icon('plus', 14)}<span class="w">Free</span></span>` : ''}</span>
      <span class="faces">${s.team.map(m => html`<span class="av ${m.here ? 'here' : ''}" title="${m.me ? 'You' : m.name}">${face(m.name, m.here ? 'happy' : 'ok')}</span>`)}${ended || (!me && s.why) || me ? '' : Array.from({ length: Math.min(s.open, 12) }, () => html`<i class="av open">${icon('plus', 15)}</i>`)}</span></div></div>`;
  }
  /** A post from the Info page: where it is, what to know and who works there when. */
  function openPlace(id) {
    const x = p.posts[postAt(id)], l = p.calendar.filter(s => s.postId === id && s.end > Date.now()).sort((a, b) => a.start - b.start);
    sheet = openDialog(html`<button class="x" data-do="close" aria-label="Close">${icon('x')}</button><h2>${named(id)}</h2>${x.location && html`<p class="slot">${icon('map-pin', 16)}${x.location}</p>`}${x.notes && html`<p class="note info-text">${x.notes}</p>`}
      ${l.length ? l.map(s => html`<h3>${when(s.start, s.end)}</h3>${s.team.length ? html`<ul class="mates">${s.team.map(m => html`<li><span class="av ${m.here ? 'here' : ''}">${face(m.name, m.here ? 'happy' : 'ok')}</span>${m.me ? 'You' : m.name}</li>`)}</ul>` : html`<p class="hint">Nobody yet.</p>`}`) : html`<p class="hint">No more shifts here.</p>`}`, { onClose: () => { sheet = null; } });
    sheet.addEventListener('click', click);
  }
  function openShift(id) {
    const s = p.calendar.find(x => x.id === id), x = s && p.posts[postAt(s.postId)];
    if (!s) return;
    const { kind, swap } = view(s), own = p.shifts.find(y => y.shiftId === id);
    sheet = openDialog(html`<button class="x" data-do="close" aria-label="Close">${icon('x')}</button><h2>${named(s.postId)}</h2><p class="slot">${icon('clock', 16)}${when(s.start, s.end)}</p>${x.location && html`<p class="slot">${icon('map-pin', 16)}${x.location}</p>`}${x.notes && html`<p class="note info-text">${x.notes}</p>`}
      ${s.team.length ? html`<ul class="mates">${s.team.map(m => html`<li><span class="av ${m.here ? 'here' : ''}">${face(m.name, m.here ? 'happy' : 'ok')}</span>${m.me ? 'You' : m.name}</li>`)}</ul>` : html`<p class="hint">Nobody is here yet. Be the first.</p>`}
      ${kind === 'mine' && own ? html`${ownState(own)}${ownActions(own)}` : kind === 'swap' ? html`<p>${swap.name} would like someone to take over this shift.</p><button class="primary big" data-do="takeover" data-id="${swap.cover}">Take over from ${swap.name}</button>`
        : kind === 'urgent' ? html`<p class="warn">Someone is missing here. Can you step in?</p><button class="primary big" data-do="take" data-id="${s.id}">I can go</button>`
        : kind === 'free' ? html`<button class="primary big" data-do="take" data-id="${s.id}">Take this shift</button>` : html`<p class="hint">${s.why || 'This shift is full'}</p>`}`, { onClose: () => { sheet = null; } });
    sheet.addEventListener('click', click);
  }

  function draw() {
    const now = tab();
    document.title = `${p.status === 'approved' ? TABS[now]?.[1] || SUB[now] : p.name}, ${p.event.name}`;
    if (p.status !== 'approved') {
      app.innerHTML = html`${top_(p.event.name, where(p.event))}<main class="narrow">${needsCheck() ? confirmCard() : p.status === 'pending' && p.imported ? html`<div class="panel notice">${portrait(p.name)}<h2>Thank you, your details are confirmed</h2><p>Once the organizers approve you, you can choose shifts in the calendar and see all the information here.</p></div>` : p.status === 'pending' ? html`<div class="panel notice">${portrait(p.name)}<h2>Thank you, we got your application</h2><p>Once the organizers approve it, you can choose shifts in the calendar and see all the information here.</p></div>` : p.imported ? html`<div class="panel"><h2>You are off the list</h2><p>The organizers know you will not volunteer at ${p.event.name}. Thank you for telling them. If you change your mind, contact them.</p></div>` : html`<div class="panel"><h2>Not needed this time</h2><p>The organizers could not place you at this event. Thank you for offering to help.</p></div>`}
        <button data-do="copy">${icon('copy', 18)}Copy the link to this page</button></main>`;
      wireConfirm();
      return;
    }
    const b = $('#board'), pos = b && [b.scrollLeft, b.scrollTop], focus = document.activeElement?.dataset, again = focus?.do && `[data-do="${focus.do}"]${focus.id ? `[data-id="${focus.id}"]` : ''}`;
    app.innerHTML = html`<a class="skip" href="#main" data-do="skip">Skip to content</a><header class="side"><a class="brand" href="#home">${mark()}<span>Volunteer desk</span></a><p class="evname"><b>${p.event.name}</b><small class="role">Volunteer</small></p>
      <nav aria-label="Main">${Object.entries(TABS).map(([k, [i, l]]) => html`<a href="#${k}" class="${k === 'checkin' ? 'mid' : ''}" ${k === now || (k === 'home' && SUB[now]) ? html`aria-current="page"` : ''}>${icon(i, 22)}<span>${l}</span></a>`)}</nav></header>
      <div class="stage"><main id="main" tabindex="-1" class="vol ${now === 'calendar' ? 'wide-cal' : ''}">${pages[now]()}</main></div>`;
    settle(app);
    app.querySelectorAll('details[id]').forEach(d => { d.open = opened.has(d.id); d.ontoggle = () => { opened[d.open ? 'add' : 'delete'](d.id); }; });
    if (pos && $('#board')) [$('#board').scrollLeft, $('#board').scrollTop] = pos;
    if (again) $(again)?.focus({ preventScroll: true });
    if (now === 'home') {
      wireConfirm();
      wirePassword(app);
      onSubmit($('#pwform'), async f => { await send('password', f); toast('Password saved'); await load(true); });
    }
  }
  async function load(force) {
    p = await api('GET', `/public/pass/${token}`);
    setBase(p.base);
    if (force) remember(token);
    if (p.status === 'approved' && (force || ['home', 'team'].includes(tab()))) team = await api('GET', `/public/pass/${token}/ranking`);
    const s = JSON.stringify([p, team]), fresh = s !== raw;
    raw = s;
    // Never redraw under someone who is typing a password.
    if (force || (fresh && !$('#pwform')?.contains(document.activeElement) && !$('#cform')?.contains(document.activeElement))) draw();
    celebrate();
  }
  /** One quiet thank-you per new badge, and only on the personal pages, never while someone is busy with a shift. */
  function celebrate() {
    if (p.status !== 'approved' || !['home', 'badges'].includes(tab()) || $('dialog')) return;
    const key = `badges:${p.name}:${token.slice(0, 6)}`, got = p.progress.badges.filter(b => b.at).map(b => b.key), seen = (localStorage.getItem(key) || '').split(',');
    const fresh = got.filter(k => !seen.includes(k));
    localStorage.setItem(key, got.join(','));
    if (!fresh.length) return;
    openDialog(html`<div class="won"><div class="minis">${fresh.slice(0, 3).map(k => medal(k, { size: fresh.length > 1 ? 84 : 120 }))}</div><h2>${fresh.length > 1 ? `${fresh.length} new badges` : badgeOf(fresh[0]).name}</h2><p>${fresh.length > 1 ? fresh.map(k => badgeOf(k).name).join(', ') : badgeOf(fresh[0]).text}. Thank you.</p><form method="dialog"><button class="primary big" autofocus>Done</button></form></div>`, { cls: 'small' });
  }
  function openBadge(key) {
    const b = p.progress.badges.find(x => x.key === key), x = badgeOf(key), on = p.progress.showcase.includes(key), full = !on && p.progress.showcase.length >= SHOWCASE;
    sheet = openDialog(html`<button class="x" data-do="close" aria-label="Close">${icon('x')}</button><div class="won still">${medal(key, { locked: !b.at, size: 120 })}<h2>${x.name}</h2><p>${x.text}</p>${b.at ? html`<p class="hint">Earned on ${date(b.at)}</p><button class="${on ? '' : 'primary'} big" data-do="show" data-id="${key}" ${full ? 'disabled' : ''}>${on ? 'Remove from my profile' : 'Show on my profile'}</button>${full ? html`<p class="hint">You already show ${SHOWCASE} badges. Remove one first.</p>` : ''}` : html`${bar(b.have / x.need, '')}<p class="hint">${b.have} of ${x.need}</p>`}</div>`, { cls: 'small', onClose: () => { sheet = null; } });
    sheet.addEventListener('click', click);
  }
  const DO = {
    bye: () => localStorage.removeItem('passes'), // signed out: this phone no longer knows anyone
    scan: () => { scanCode(async (code, post) => {
      const r = await api('POST', '/public/here', { code, post, passes: [token] });
      if (r.kind === 'who') throw new Error(`This code is for ${r.event}, not for ${p.event.name}.`);
      said = r;
      navigator.vibrate?.(SAID[r.kind] ? [60, 60, 60] : 80);
      await load(true);
    }); },
    everyone: () => { all = true; draw(); }, badge: key => openBadge(key), xp: () => { moreXp = true; draw(); }, scope: k => { scope = k; draw(); },
    ranked: async (_, el) => { const on = el.checked; await send('profile', { ranked: on }); return on ? 'Your place is shown' : 'Only your name is shown now'; },
    show: async key => { const s = p.progress.showcase, on = s.includes(key); await send('profile', { showcase: on ? s.filter(k => k !== key) : [...s, key] }); return on ? 'Removed from your profile' : 'Shown on your profile'; },
    open: id => openShift(id), place: id => openPlace(id), close: () => sheet?.close(), skip: () => $('#main').focus(), copy: () => copy(address(`/pass/${token}`), 'Link'),
    day: id => { chosenDay = id; draw(); }, free: () => { onlyFree = !onlyFree; draw(); },
    take: async id => { await send('take', { shiftId: id }); return 'The shift is yours'; },
    takeover: async id => { await send('take', { takeOver: id }); return 'Thank you, the shift is now yours'; },
    cover: async id => { await send('cover', { id, want: true }); return 'Other volunteers can now take over this shift'; },
    report: async () => {
      const r = await reportDialog({ posts: p.posts, postId: herePost(), send: x => send('incidents', x) });
      return r ? 'Sent. The organizers have your report' : '';
    },
    urgent: async id => {
      const x = p.shifts.find(y => y.id === id), e = p.event;
      const ok = await urgentDialog({
        title: x.in ? 'Do you have to leave?' : 'Something came up?',
        text: `${x.in ? 'You will be checked out and' : 'Your spot opens and'} the organizers get an alert straight away, so someone can take over ${x.post}. Nothing counts against you.`,
        extra: e.contactPhone ? html`<p class="callout">${icon('phone', 18)}<span>If you can, also call ${e.contact || 'the organizers'}: <a href="tel:${e.contactPhone}">${e.contactPhone}</a></span></p>` : '',
        submit: 'Alert the organizers', send: f => send('urgent', { id, ...f }),
      });
      return ok ? 'The organizers have been alerted. Thank you for telling us' : '';
    },
    'placed-yes': async id => { await send('placed', { id, answer: 'yes' }); return 'Thank you. The organizers can count on you'; },
    'placed-no': async id => {
      if (!await ask("Can't take this shift?", 'No problem. The spot is offered to someone else.', "I can't", true)) return '';
      await send('placed', { id, answer: 'no' }); return 'Thanks for telling us';
    },
    'slot-add': () => { const l = slots.at(-1); slots.push({ day: l?.day ?? midnight(p.event.start), from: '08:00', to: '12:00' }); draw(); },
    'slot-del': i => { slots.splice(i, 1); draw(); },
    optout: async () => {
      if (!await ask("Don't want to volunteer?", `You are taken off the list for ${p.event.name}, and the organizers see that you said no. Thank you for letting them know.`, 'Take me off the list', true)) return '';
      await send('optout'); return 'You are off the list';
    },
    uncover: async id => { await send('cover', { id, want: false }); return 'You are keeping this shift'; },
    cancel: async id => {
      if (!await ask("Can't come to this shift?", 'You give it up straight away, even if nobody has replaced you. To keep it covered, choose Find a replacement instead.', 'Give up this shift', true)) return '';
      await send('cancel', { id }); return 'Thanks for letting us know';
    },
  };
  async function click(e) {
    const el = e.target.closest('[data-do]');
    if (!el) return;
    if (el.dataset.do === 'skip') e.preventDefault();
    const result = DO[el.dataset.do](/^\d+$/.test(el.dataset.id) ? Number(el.dataset.id) : el.dataset.id, el);
    if (!(result instanceof Promise)) return;
    el.disabled = true;
    try {
      const said = await result;
      if (said) { sheet?.close(); toast(said); }
    } catch (x) { toast(x.message, true); }
    el.disabled = false;
    if (['copy'].includes(el.dataset.do)) return;
    load(true).catch(() => {}); // after a refusal too: the spot may just have gone
  }
  app.addEventListener('click', click);
  window.addEventListener('hashchange', () => { said = null; draw(); celebrate(); if (['home', 'team'].includes(tab())) load().catch(() => {}); window.scrollTo(0, 0); $('#main')?.focus({ preventScroll: true }); });
  try { await load(true); } catch (x) { return problem(x.message); }
  const tick = () => { if (!document.hidden && !$('dialog')) load().catch(() => {}); };
  setInterval(tick, 15_000);
  document.addEventListener('visibilitychange', tick);
}
