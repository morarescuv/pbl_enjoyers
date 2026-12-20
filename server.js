import http from 'node:http';
import { networkInterfaces } from 'node:os';
import { readFile } from 'node:fs/promises';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extname, join, sep } from 'node:path';
import { openDb } from './db.js';
import { FILL_MODES, plan, allOptions, pairKey } from './shared/planner.js';
import { HOUR, EARLY, MIN, SOON, ON_TO_NEXT, removable, URGENT_REASONS, INCIDENT_KINDS, kindOfIncident, checkAssign, candidates, findClash, replaceReasons, phase, covers, isPresent, dueAt, urgentShifts, deskCheck } from './shared/rules.js';
import { progress, ranking, verified, SHOWCASE, STARS } from './shared/rewards.js';
import { plain, looksLikePerson } from './shared/csv.js';
import { cleanRows, phoneKey, sameName } from './shared/clean.js';
import { MODEL, GEMINI_MODEL, OPENROUTER_MODEL, askClaude, askGemini, askOpenRouter, claudeJson, geminiJson, openRouterJson, columnsQuestion, columnsFrom, needsAi, fingerprint, keyOf, parseAll, windowFor, withContext, inEvent, zoneOf } from './availability.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const SESSION_MS = 14 * 24 * HOUR;
export const VENDOR = {
  '/vendor/qrcode.js': 'node_modules/qrcode-generator/qrcode.js',
  '/vendor/onest.woff2': 'node_modules/@fontsource-variable/onest/files/onest-latin-wght-normal.woff2',
  '/vendor/onest-ext.woff2': 'node_modules/@fontsource-variable/onest/files/onest-latin-ext-wght-normal.woff2',
  '/vendor/onest-cyr.woff2': 'node_modules/@fontsource-variable/onest/files/onest-cyrillic-wght-normal.woff2',
  '/vendor/jsqr.js': 'node_modules/jsqr/dist/jsQR.js',
};
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

class Fail extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra; }
}
const need = (ok, message, code = 400, extra) => { if (!ok) throw new Fail(code, message, extra); };

// ---- input validation ----
function str(v, label, { max = 120, optional = false } = {}) {
  const s = typeof v === 'string' ? v.trim() : '';
  need(optional || s, `${label} is required`);
  need(s.length <= max, `${label} is too long (max ${max} characters)`);
  return s;
}
function email(v) {
  const s = str(v, 'Email', { max: 200 }).toLowerCase();
  need(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s), 'Enter a valid email address');
  return s;
}
function time(v, label, optional = false) {
  if (optional && (v === null || v === undefined || v === '')) return null;
  need(Number.isSafeInteger(v) && v > 0, `${label} is not a valid time`);
  return v;
}
function range(b) {
  const start = time(b.start, 'Start'), end = time(b.end, 'End');
  need(end > start, 'The end must be after the start');
  return { start, end };
}
function count(v) {
  need(Number.isInteger(v) && v >= 1 && v <= 500, 'People needed must be between 1 and 500');
  return v;
}

// ---- passwords and sessions ----
const sha = s => createHash('sha256').update(s).digest('hex');
const token = (n = 18) => randomBytes(n).toString('base64url');
export function hashPass(p) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(p, salt, 64).toString('hex')}`;
}
function checkPass(p, stored) {
  const [salt, hash] = stored.split(':').map(x => Buffer.from(x, 'hex'));
  return timingSafeEqual(scryptSync(p, salt, 64), hash);
}
const TOO_MANY = 'Too many attempts. Please wait a few minutes.';
const DUMMY = hashPass(token());
const strong = p => need(typeof p === 'string' && p.length >= 8 && p.length <= 200, 'Use a password of at least 8 characters');
// Rendered in the reader's own time zone by the client.
const span = s => `[[${s.start}|${s.end}]]`;

/**
 * Reads one availability text (availability.js): with Gemini when the server has GEMINI_API_KEY (model: GEMINI_MODEL),
 * else with Claude with ANTHROPIC_API_KEY, else through OpenRouter with OPENROUTER_API_KEY (model: OPENROUTER_MODEL, a
 * free one by default). Without any, imports keep
 * availability in the person's own words, as before. The reader names its model, so answers are cached per model.
 */
function readerFromKeys() {
  const { GEMINI_API_KEY: gemini, GEMINI_MODEL: geminiModel, OPENROUTER_API_KEY: orKey, OPENROUTER_MODEL: orModel } = process.env;
  if (gemini) {
    const model = geminiModel || GEMINI_MODEL;
    return Object.assign((text, ev) => askGemini(text, ev, { key: gemini, model }), { model, json: q => geminiJson(q, { key: gemini, model }) });
  }
  if (!process.env.ANTHROPIC_API_KEY && orKey) {
    const model = orModel || OPENROUTER_MODEL;
    return Object.assign((text, ev) => askOpenRouter(text, ev, { key: orKey, model }), { model, json: q => openRouterJson(q, { key: orKey, model }) });
  }
  if (!process.env.ANTHROPIC_API_KEY) return null;
  let client = null;
  const use = async ask => {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    client ||= new Anthropic({ timeout: 25_000, maxRetries: 1 });
    try { return await ask(client); } catch (e) {
      // Errors that would repeat for every text stop the whole batch.
      if ([Anthropic.AuthenticationError, Anthropic.PermissionDeniedError, Anthropic.NotFoundError, Anthropic.BadRequestError].some(E => e instanceof E)) e.fatal = true;
      throw e;
    }
  };
  return Object.assign((text, ev) => use(c => askClaude(c, text, ev)), { model: MODEL, json: q => use(c => claudeJson(c, q)) });
}

/**
 * `publicUrl` is the address phones can reach, used in QR codes and links when the app is open on localhost.
 * `readAvailability(text, eventWindow)` reads one availability text the rules could not, and its `json(question)` answers
 * other questions, such as which column is which. Tests pass a stand-in; with null only the rules read.
 */
export function createApp(db, { publicUrl = '', trustProxy = process.env.TRUST_PROXY === '1', readAvailability = readerFromKeys() } = {}) {
  // Behind a host's proxy every visitor has the proxy's address, so the sign-in limits need the forwarded one.
  // Only for such hosts: anywhere else a visitor could invent it. The limit per email address holds either way.
  const ipOf = req => (trustProxy && (req.headers['x-forwarded-for'] || '').split(',')[0].trim().slice(0, 64)) || req.socket.remoteAddress;
  const baseFor = c => (publicUrl && /^(localhost|127\.0\.0\.1)(:|$)/.test(c.req.headers.host || '') ? publicUrl : undefined);
  const streams = new Map(); // eventId -> Set(res)
  const hits = new Map();
  const routes = [];
  // `own`: the route waits for something slow (the AI) and calls `save` itself, so no transaction is held meanwhile.
  const route = (method, path, fn, open = false, own = false) =>
    routes.push({ method, re: new RegExp(`^${path.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), fn, open, own });

  let attempts = null; // with a shared database: what the current request counts, see `save`
  function limit(key, max, ms = 10 * MIN) {
    attempts?.set(key, { max, ms });
    const now = Date.now();
    if (hits.size > 5000) for (const [k, v] of hits) if (v.until < now) hits.delete(k);
    let h = hits.get(key);
    if (!h || h.until < now) hits.set(key, h = { n: 0, until: now + ms });
    need(++h.n <= max, TOO_MANY, 429);
  }
  /** After a correct password the earlier mistakes no longer count. */
  function forgive(key) { hits.delete(key); if (attempts) attempts.get(key).done = true; }
  /** Runs a change in one transaction. Copies that share a database also share their limits. */
  async function save(fn) {
    if (!db.shared) return db.tx(fn);
    let seen;
    return db.write(() => { seen = attempts = new Map(); try { return fn(); } finally { attempts = null; } }, async () => {
      for (const [key, { max, ms }] of seen) need(await db.hit(key, ms) <= max, TOO_MANY, 429);
      for (const [key, { done }] of seen) if (done) await db.forget(key);
    });
  }
  function changed(eventId) {
    for (const res of streams.get(eventId) || []) res.write('data: changed\n\n');
  }
  function login(ctx, userId) {
    const t = token(32);
    db.run('DELETE FROM sessions WHERE expires < ?', Date.now());
    db.run('INSERT INTO sessions VALUES (?,?,?)', sha(t), userId, Date.now() + SESSION_MS);
    const secure = ctx.req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    ctx.res.setHeader('Set-Cookie', `sid=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${secure}`);
  }
  function addUser(b) {
    const name = str(b.name, 'Name'), mail = email(b.email);
    strong(b.password);
    need(!db.get('SELECT 1 FROM users WHERE email = ?', mail), 'That email already has an account', 409);
    return db.insert('INSERT INTO users (name, email, pass) VALUES (?,?,?)', name, mail, hashPass(b.password));
  }

  // ---- lookups ----
  const stateOf = id => { const s = db.state(Number(id)); need(s, 'Event not found', 404); return s; };
  const ownerOf = (sql, id, label) => { const r = db.get(sql, Number(id)); need(r, `${label} not found`, 404); return stateOf(r.e); };
  const pick = (list, id) => list.find(x => x.id === Number(id));
  const ofPost = id => { const st = ownerOf('SELECT event_id AS e FROM posts WHERE id = ?', id, 'Post'); return { st, post: pick(st.posts, id) }; };
  const ofShift = id => {
    const st = ownerOf('SELECT p.event_id AS e FROM shifts s JOIN posts p ON p.id = s.post_id WHERE s.id = ?', id, 'Shift');
    const shift = pick(st.shifts, id);
    return { st, shift, post: pick(st.posts, shift.postId) };
  };
  const ofPerson = id => { const st = ownerOf('SELECT event_id AS e FROM people WHERE id = ?', id, 'Volunteer'); return { st, person: pick(st.people, id) }; };
  const ofAssignment = id => {
    const st = ownerOf('SELECT p.event_id AS e FROM assignments a JOIN people p ON p.id = a.person_id WHERE a.id = ?', id, 'Assignment');
    const a = pick(st.assignments, id), shift = pick(st.shifts, a.shiftId);
    return { st, a, shift, post: pick(st.posts, shift.postId), person: pick(st.people, a.personId) };
  };
  /**
   * Something came up: the person cannot come, or has to leave. Their spot opens at once, the organizers get a red alert
   * at the top of the dashboard and other volunteers are asked to step in. Nobody loses points for it.
   */
  function raiseUrgent({ st, a, shift, post, person }, body, by) {
    const now = Date.now(), reason = String(body.reason ?? ''), note = String(body.note ?? '').trim().slice(0, 200);
    need(URGENT_REASONS.includes(reason), 'Choose what happened');
    need(phase(shift, now) !== 'ended', 'This shift has ended', 409);
    need(!a.urgentAt, 'The team has already been alerted', 409);
    need(!a.noShow && !a.checkedOutAt, `${person.name} is not on this shift any more`, 409);
    const left = !!a.checkedInAt, text = note ? `${reason}: ${note}` : reason;
    db.run('UPDATE assignments SET checked_out_at = ?, no_show = ?, wants_cover = 0, urgent_at = ?, urgent_reason = ?, urgent_by = ? WHERE id = ?',
      left ? now : null, left ? 0 : 1, now, text, by, a.id);
    db.record(a.id);
    db.log(st.event.id, by, 'attendance', `raised an urgent alert: ${person.name} ${left ? 'had to leave' : 'cannot come to'} ${post.name}, ${span(shift)} (${text})`, post.id);
    return { changed: st.event.id };
  }
  /** A problem on site for the organizers to solve. Anyone on the event may report one. */
  function reportIncident(st, body, personId, reporter) {
    const kind = String(body.kind ?? ''), text = String(body.text ?? '').trim().slice(0, 500), postId = body.postId ? Number(body.postId) : null;
    need(INCIDENT_KINDS.some(k => k[0] === kind), 'Choose what kind of problem it is');
    need(text.length >= 3, 'Describe the problem in a few words');
    need(!postId || pick(st.posts, postId), 'Post not found');
    const id = db.insert('INSERT INTO incidents (event_id, post_id, kind, text, urgent, person_id, reporter, at) VALUES (?,?,?,?,?,?,?,?)',
      st.event.id, postId, kind, text, body.urgent === true ? 1 : 0, personId, reporter, Date.now());
    const where = postId ? ` at ${pick(st.posts, postId).name}` : '';
    db.log(st.event.id, reporter, 'incident', `reported ${body.urgent === true ? 'an urgent problem' : 'a problem'}${where}: ${kindOfIncident(kind)[1]}. ${text}`, postId);
    return { id, changed: st.event.id };
  }
  // ---- attendance ----
  const setAttendance = (id, i, o, n, auto = 0) => { db.run('UPDATE assignments SET checked_in_at = ?, checked_out_at = ?, no_show = ?, auto_out = ? WHERE id = ?', i, o, n, auto, id); db.record(id); };
  const DUE = `SELECT a.id, a.person_id AS personId, a.checked_in_at AS inAt, s.id AS shiftId, s.start, s.end, p.id AS postId, p.name AS post, p.event_id AS eventId, w.name
    FROM assignments a JOIN shifts s ON s.id = a.shift_id JOIN posts p ON p.id = s.post_id JOIN people w ON w.id = a.person_id
    WHERE a.checked_in_at IS NOT NULL AND a.checked_out_at IS NULL AND a.no_show = 0 AND s.end <= ? ORDER BY s.end, s.id, a.id`;
  /**
   * Checks everyone out whose shift has ended, at the scheduled end, however late this runs. Someone whose next shift
   * follows straight on is checked in there, so nobody has to scan twice. Returns the events that changed.
   */
  function closeShifts() {
    const now = Date.now(), events = new Set();
    for (let due; (due = db.all(DUE, now)).length;) {
      for (const shift of new Map(due.map(d => [d.shiftId, d])).values()) {
        const crew = due.filter(d => d.shiftId === shift.shiftId);
        for (const d of crew) setAttendance(d.id, d.inAt, Math.max(d.end, d.inAt), 0, 1);
        db.log(shift.eventId, 'Automatic', 'attendance', `checked out ${crew.map(d => d.name).join(', ')} at the end of ${shift.post}, ${span(shift)}`, shift.postId);
        for (const d of crew) {
          const on = db.get(`SELECT a.id, s.start, s.end, p.id AS postId, p.name AS post FROM assignments a JOIN shifts s ON s.id = a.shift_id JOIN posts p ON p.id = s.post_id
            WHERE a.person_id = ? AND a.checked_in_at IS NULL AND a.no_show = 0 AND s.start >= ? AND s.start <= ? AND a.created <= ? ORDER BY s.start`, d.personId, d.end, d.end + ON_TO_NEXT, d.end);
          if (!on) continue;
          setAttendance(on.id, d.end, null, 0);
          db.log(shift.eventId, 'Automatic', 'attendance', `checked in ${d.name} at ${on.post}, ${span(on)}, straight from ${shift.post}`, on.postId);
        }
        events.add(shift.eventId);
      }
    }
    return [...events];
  }
  /** Runs before every request and once a minute, so the records are right whether or not the server was awake when a shift ended. */
  async function closeEnded() {
    try {
      if (!db.get(`${DUE} LIMIT 1`, Date.now())) return;
      for (const id of await save(closeShifts)) changed(id);
    } catch (e) { console.error('automatic check-out', e); }
  }
  const checkIn = (by, { st, a, shift, post, person }, how = '') => {
    const now = Date.now();
    need(now >= shift.start - EARLY, 'Check-in opens one hour before the shift', 409);
    need(now < shift.end, 'This shift has ended', 409);
    // Taken off this shift, but here after all: the old record, and any alert about it, no longer holds.
    if (a.noShow || a.checkedOutAt) { const x = findClash(st, person, shift, now); need(!x, `${person.name} is now at ${x} at that time`, 409); }
    if (a.urgentAt) db.run("UPDATE assignments SET urgent_at = NULL, urgent_reason = '', urgent_by = '' WHERE id = ?", a.id);
    setAttendance(a.id, a.checkedInAt || now, null, 0);
    db.log(st.event.id, by, 'attendance', `checked in ${by === person.name ? '' : `${person.name} `}at ${post.name}, ${span(shift)}${how}`, post.id);
  };

  // ---- automatic filling (shared/planner.js) ----
  /** Carries out one planned change. Everyone placed by it is asked to confirm in their own app. */
  function applyOption(st, option, by, how) {
    const now = Date.now(), lines = [];
    for (const s of option.steps) {
      const person = pick(st.people, s.personId), to = pick(st.shifts, s.shiftId), post = pick(st.posts, to.postId);
      if (s.kind === 'move') {
        const from = pick(st.shifts, s.fromShiftId);
        db.run('DELETE FROM assignments WHERE id = ?', s.assignmentId);
        lines.push(`${person.name} moves from ${pick(st.posts, from.postId).name}, ${span(from)} to ${post.name}, ${span(to)}`);
      } else if (s.kind === 'replace') {
        // As with a manual Replace once a shift is under way: the record that they did not come is kept, and Undo restores it.
        const late = pick(st.assignments, s.replaceId);
        db.run('UPDATE assignments SET no_show = 1 WHERE id = ?', late.id);
        lines.push(`${person.name} replaces ${pick(st.people, late.personId).name}, who did not arrive, at ${post.name}, ${span(to)}`);
      } else lines.push(`${person.name} takes ${post.name}, ${span(to)}`);
      db.run('INSERT INTO assignments (shift_id, person_id, created, placed_by, ack, moved_from) VALUES (?,?,?,?,0,?)', to.id, person.id, now, how, s.kind === 'move' ? s.fromShiftId : null);
    }
    const target = pick(st.shifts, option.steps[0].shiftId);
    db.log(st.event.id, by, how === 'auto' ? 'auto' : 'schedule', `${how === 'auto' ? 'filled a gap' : 'approved a suggested change'}: ${lines.join('; ')}. Why: ${option.why.slice(0, 3).join(', ') || 'free at that time'}`, target.postId);
  }
  /** Fills urgent gaps by itself when the event allows it. Returns whether anything changed. */
  function autoFill(eventId) {
    const st = db.state(eventId), now = Date.now();
    if (!st || st.event.fillMode !== 'auto' || now >= st.event.end) return false;
    let done = false;
    for (const row of plan(st, now, { urgentOnly: true })) {
      if (!row.option) continue;
      // Re-check against the database as it is now: an earlier change in this run may have used someone.
      const fresh = db.state(eventId), again = allOptions(fresh, pick(fresh.shifts, row.shift.id), now).find(o => o.sig === row.option.sig);
      if (!again) continue;
      applyOption(fresh, again, 'Automatic filling', 'auto');
      done = true;
    }
    return done;
  }
  /** After a change, or once a minute: let automatic filling act, then tell the open pages. */
  async function settle(eventId) {
    try {
      if (await save(() => autoFill(eventId))) changed(eventId);
    } catch (e) { console.error('automatic filling', e); }
  }
  const insideEvent = (st, r) => need(r.start >= st.event.start && r.end <= st.event.end, 'The shift must be within the event times');

  // ---- accounts ----
  const hasUsers = () => !!db.get('SELECT 1 FROM users LIMIT 1');
  route('GET', '/api/me', c => ({ user: c.user, needsSetup: !hasUsers(), base: baseFor(c), poll: !!db.shared }), true);
  route('POST', '/api/setup', c => {
    need(!hasUsers(), 'This installation is already set up', 403);
    login(c, addUser(c.body));
    return {};
  }, true);
  /** The volunteer pages this email and password open, newest event first. */
  function passesOf(mail, pw) {
    const rows = db.all("SELECT p.token, p.pass, e.name, e.start, e.end FROM people p JOIN events e ON e.id = p.event_id WHERE p.email = ? AND p.pass <> '' ORDER BY e.end DESC LIMIT 10", mail);
    if (!rows.length) checkPass(pw, DUMMY);
    return rows.filter(r => checkPass(pw, r.pass)).map(({ token, name, start, end }) => ({ token, name, start, end }));
  }
  // One form for everyone. Organizers get a session; volunteers only get the links to their own pages.
  route('POST', '/api/login', c => {
    const mail = email(c.body.email);
    limit(`login:${c.ip}`, 30); limit(`login:${mail}`, 10);
    const u = db.get('SELECT * FROM users WHERE email = ?', mail);
    const pw = String(c.body.password ?? '').slice(0, 200), ok = checkPass(pw, u?.pass || DUMMY), passes = passesOf(mail, pw);
    need((u && ok) || passes.length, 'Email or password is incorrect', 401);
    forgive(`login:${mail}`);
    if (u && ok) login(c, u.id);
    return { organizer: !!(u && ok), passes };
  }, true);
  route('POST', '/api/logout', c => {
    db.run('DELETE FROM sessions WHERE hash = ?', sha(c.sid));
    c.res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return {};
  });
  route('GET', '/api/team', () => db.all('SELECT id, name, email FROM users ORDER BY name'));
  route('POST', '/api/team', c => ({ id: addUser(c.body) }));

  // ---- events ----
  // What volunteers read on their Info page: field, column, label, longest text.
  const INFO = [['info', 'info', 'Good to know', 4000], ['meet', 'meet', 'Where to go first', 200], ['contact', 'contact', 'Contact person', 120], ['contactPhone', 'contact_phone', 'Contact phone', 40], ['bring', 'bring', 'What to bring', 500]];
  const saveInfo = (id, e) => db.run(`UPDATE events SET ${INFO.map(([, col]) => `${col} = ?`).join(', ')} WHERE id = ?`, ...INFO.map(([k]) => e[k]), id);
  const eventBody = (b, old = { info: '', meet: '', contact: '', contactPhone: '', bring: '', selfSignup: true }) => ({ name: str(b.name, 'Event name'), location: str(b.location, 'Location', { optional: true }), ...range(b),
    ...Object.fromEntries(INFO.map(([k, , label, max]) => [k, b[k] === undefined ? old[k] : str(b[k], label, { optional: true, max })])), selfSignup: typeof b.selfSignup === 'boolean' ? b.selfSignup : old.selfSignup,
    fillMode: b.fillMode === undefined ? old.fillMode || 'off' : (need(Object.hasOwn(FILL_MODES, b.fillMode), 'Choose how automatic filling works'), b.fillMode) });
  route('GET', '/api/events', () => db.all('SELECT id, name, location, start, end FROM events ORDER BY start DESC'));
  route('POST', '/api/events', c => {
    const e = eventBody(c.body);
    const id = db.insert('INSERT INTO events (name, location, start, end, slug, door, self_signup, fill_mode) VALUES (?,?,?,?,?,?,?,?)', e.name, e.location, e.start, e.end, token(9), token(), e.selfSignup ? 1 : 0, e.fillMode);
    saveInfo(id, e);
    db.log(id, c.user.name, 'event', `created the event ${e.name}`);
    return { id };
  });
  route('GET', '/api/events/:id/state', c => stateOf(c.p.id));
  route('GET', '/api/version', () => ({ version: db.version?.() ?? 0 }));
  route('PATCH', '/api/events/:id', c => {
    const st = stateOf(c.p.id), id = st.event.id;
    if (typeof c.body.applyOpen === 'boolean' && c.body.name === undefined) {
      db.run('UPDATE events SET apply_open = ? WHERE id = ?', c.body.applyOpen ? 1 : 0, id);
      db.log(id, c.user.name, 'event', `${c.body.applyOpen ? 'opened' : 'closed'} volunteer applications`);
    } else {
      const e = eventBody(c.body, st.event);
      need(st.shifts.every(s => s.start >= e.start && s.end <= e.end), 'Some shifts fall outside these times. Move those shifts first.', 409);
      db.run('UPDATE events SET name = ?, location = ?, start = ?, end = ?, self_signup = ?, fill_mode = ? WHERE id = ?', e.name, e.location, e.start, e.end, e.selfSignup ? 1 : 0, e.fillMode, id);
      if (e.fillMode !== st.event.fillMode) db.log(id, c.user.name, 'event', `set automatic filling to: ${FILL_MODES[e.fillMode]}`);
      saveInfo(id, e);
      if (e.selfSignup !== st.event.selfSignup) db.log(id, c.user.name, 'event', `${e.selfSignup ? 'let volunteers choose' : 'stopped volunteers choosing'} their own shifts`);
      db.log(id, c.user.name, 'event', `updated the event details: ${e.name}, ${span(e)}`);
    }
    return { changed: id };
  });
  // The secret in the codes at the posts. Made when a code is first shown for older events; `renew` makes every earlier print or photo useless.
  route('POST', '/api/events/:id/door', c => {
    const { event } = stateOf(c.p.id);
    if (event.door && !c.body.renew) return {};
    db.run('UPDATE events SET door = ? WHERE id = ?', token(), event.id);
    if (event.door) db.log(event.id, c.user.name, 'event', 'made new check-in codes');
    return { changed: event.id };
  });
  route('DELETE', '/api/events/:id', c => {
    const st = stateOf(c.p.id);
    db.run('DELETE FROM events WHERE id = ?', st.event.id);
    db.log(st.event.id, c.user.name, 'event', `deleted the event ${st.event.name}`);
    return { changed: st.event.id };
  });

  // ---- posts and shifts ----
  const postBody = b => [str(b.name, 'Post name'), str(b.location, 'Location', { optional: true }), str(b.notes, 'Notes', { optional: true, max: 1000 })];
  route('POST', '/api/events/:id/posts', c => {
    const { event } = stateOf(c.p.id), v = postBody(c.body);
    const id = db.insert('INSERT INTO posts (event_id, name, location, notes) VALUES (?,?,?,?)', event.id, ...v);
    db.log(event.id, c.user.name, 'post', `added the post ${v[0]}`, id);
    return { id, changed: event.id };
  });
  route('PATCH', '/api/posts/:id', c => {
    const { st, post } = ofPost(c.p.id), v = postBody(c.body);
    db.run('UPDATE posts SET name = ?, location = ?, notes = ? WHERE id = ?', ...v, post.id);
    db.log(st.event.id, c.user.name, 'post', post.name === v[0] ? `updated the post ${v[0]}` : `renamed the post ${post.name} to ${v[0]}`, post.id);
    return { changed: st.event.id };
  });
  route('DELETE', '/api/posts/:id', c => {
    const { st, post } = ofPost(c.p.id), n = st.shifts.filter(s => s.postId === post.id).length;
    db.run('DELETE FROM posts WHERE id = ?', post.id);
    db.log(st.event.id, c.user.name, 'post', `deleted the post ${post.name} and its ${n} shift(s)`, post.id);
    return { changed: st.event.id };
  });
  route('POST', '/api/posts/:id/shifts', c => {
    const { st, post } = ofPost(c.p.id), r = range(c.body), needed = count(c.body.needed);
    insideEvent(st, r);
    const hours = c.body.splitHours || null;
    need(hours === null || (typeof hours === 'number' && hours >= 0.5 && hours <= 24), 'Shift length must be between 0.5 and 24 hours');
    const step = hours ? Math.round(hours * 60) * MIN : r.end - r.start, made = [];
    need((r.end - r.start) / step <= 100, 'That would create too many shifts at once');
    for (let t = r.start; t < r.end; t += step) made.push({ start: t, end: Math.min(t + step, r.end) });
    for (const s of made) {
      db.run('INSERT INTO shifts (post_id, start, end, needed) VALUES (?,?,?,?)', post.id, s.start, s.end, needed);
      db.log(st.event.id, c.user.name, 'shift', `added a shift at ${post.name}, ${span(s)}, ${needed} needed`, post.id);
    }
    return { changed: st.event.id, created: made.length };
  });
  // A list of shifts from a file (shared/shifts.js reads it in the browser). Posts that do not exist yet are made.
  route('POST', '/api/events/:id/shifts/import', c => {
    const st = stateOf(c.p.id), { rows, dryRun, extend, times } = c.body, skipped = [], good = [];
    // `times`: new dates the organizer agreed to, because the list has days this event does not have.
    const ev = times ? range(times) : st.event;
    need(!times || (ev.end - ev.start <= 130 * 24 * HOUR && st.shifts.every(s => s.start >= ev.start && s.end <= ev.end)), 'The shifts already planned must stay within the event');
    need(Array.isArray(rows) && rows.length, 'The file has no shifts to import');
    need(rows.length <= 500, 'Import at most 500 shifts at a time');
    const posts = new Map(st.posts.map(p => [plain(p.name), p.id])), fresh = new Map();
    const had = new Set(st.shifts.map(s => `${plain(pick(st.posts, s.postId).name)}|${s.start}|${s.end}`)), seen = new Set();
    let already = 0, outside = 0, from = ev.start, to = ev.end;
    for (const x of rows) {
      try {
        const post = str(x?.post, 'Post'), r = range(x), needed = count(x.needed), name = plain(post) || post, key = `${name}|${r.start}|${r.end}`;
        need(r.end - r.start <= 24 * HOUR, 'A shift can last up to 24 hours');
        // A shift may stick out of the event by some hours, and the event can then be made longer. More than a day is a wrong date.
        need(r.start >= ev.start - 24 * HOUR && r.end <= ev.end + 24 * HOUR, 'Not on a day of this event');
        if (had.has(key)) { already++; throw new Fail(400, 'Already in the schedule'); }
        need(!seen.has(key), 'The same shift is in this file twice');
        seen.add(key);
        if (r.start < ev.start || r.end > ev.end) {
          outside++; from = Math.min(from, r.start); to = Math.max(to, r.end);
          need(extend === true, 'Outside the event times');
        }
        if (!posts.has(name) && !fresh.has(name)) fresh.set(name, post);
        good.push({ post: name, ...r, needed });
      } catch (e) {
        if (!(e instanceof Fail)) throw e;
        skipped.push({ line: Number(x?.line) || 0, name: String(x?.post ?? '').slice(0, 120), reason: e.message });
      }
    }
    const out = { added: good.length, already, skipped, outside, from, to, newPosts: [...fresh.values()] };
    if (dryRun !== false) return out;
    need(good.length, 'There are no new shifts to import', 409);
    const next = extend === true ? [from, to] : [ev.start, ev.end];
    if (next[0] !== st.event.start || next[1] !== st.event.end) {
      db.run('UPDATE events SET start = ?, end = ? WHERE id = ?', ...next, st.event.id);
      db.log(st.event.id, c.user.name, 'event', `changed the event times to ${span({ start: next[0], end: next[1] })}`);
    }
    const postIds = [];
    for (const [key, name] of fresh) { const id = db.insert("INSERT INTO posts (event_id, name, location, notes) VALUES (?,?,'','')", st.event.id, name); posts.set(key, id); postIds.push(id); }
    const ids = good.map(s => db.insert('INSERT INTO shifts (post_id, start, end, needed) VALUES (?,?,?,?)', posts.get(s.post), s.start, s.end, s.needed));
    db.log(st.event.id, c.user.name, 'shift', `imported ${ids.length} shift(s) from a file${postIds.length ? ` and added ${postIds.length} post(s)` : ''}`);
    return { ...out, ids, postIds, changed: st.event.id };
  });
  // Undo: the shifts go, except those that already have people, and then the posts it made if nothing is left on them.
  route('POST', '/api/events/:id/shifts/import/undo', c => {
    const st = stateOf(c.p.id), list = v => new Set((Array.isArray(v) ? v : []).map(Number)), ids = list(c.body.ids), postIds = list(c.body.postIds);
    const mine = st.shifts.filter(s => ids.has(s.id)), gone = new Set(mine.filter(s => !st.assignments.some(a => a.shiftId === s.id)).map(s => s.id));
    need(mine.length, 'This import has already been undone', 404);
    for (const id of gone) db.run('DELETE FROM shifts WHERE id = ?', id);
    for (const p of st.posts) if (postIds.has(p.id) && !st.shifts.some(s => s.postId === p.id && !gone.has(s.id))) db.run('DELETE FROM posts WHERE id = ?', p.id);
    db.log(st.event.id, c.user.name, 'shift', `undid an import: removed ${gone.size} shift(s)`);
    return { removed: gone.size, kept: mine.length - gone.size, changed: st.event.id };
  });
  /** New times for a shift. Automatic check-outs follow the new end: people are back at work, or checked out at the right time. */
  function setShift(st, shift, r, needed) {
    const now = Date.now(), next = { ...shift, ...r }, mine = st.assignments.filter(a => a.shiftId === shift.id), auto = mine.filter(a => a.autoOut);
    const clash = mine.filter(a => a.autoOut || covers(a, next, now)).map(a => pick(st.people, a.personId)).filter(p => findClash(st, p, next, now));
    need(!clash.length, `These times would double-book ${clash.map(p => p.name).join(', ')}`, 409);
    db.run('UPDATE shifts SET start = ?, end = ?, needed = ? WHERE id = ?', r.start, r.end, needed, shift.id);
    for (const a of auto) setAttendance(a.id, a.checkedInAt, null, 0);
    closeShifts();
  }
  // The shift runs longer than planned. Everyone who is there stays on, and automatic check-out moves along.
  route('POST', '/api/shifts/:id/extend', c => {
    const { st, shift, post } = ofShift(c.p.id), now = Date.now(), min = c.body.minutes;
    need(Number.isInteger(min) && min >= 5 && min <= 240, 'Choose how much longer, up to 4 hours');
    need(now >= shift.start && now < shift.end + HOUR, 'Only a shift under way, or one that has just ended, can be extended', 409);
    const r = { start: shift.start, end: shift.end + min * MIN };
    setShift(st, shift, r, shift.needed);
    if (r.end > st.event.end) db.run('UPDATE events SET end = ? WHERE id = ?', r.end, st.event.id);
    db.log(st.event.id, c.user.name, 'shift', `extended the ${post.name} shift ${span(shift)} by ${min} minutes`, post.id);
    return { changed: st.event.id };
  });
  route('PATCH', '/api/shifts/:id', c => {
    const { st, shift, post } = ofShift(c.p.id), r = range(c.body), needed = count(c.body.needed);
    insideEvent(st, r);
    setShift(st, shift, r, needed);
    db.log(st.event.id, c.user.name, 'shift', `changed the ${post.name} shift ${span(shift)} to ${span(r)}, ${needed} needed`, post.id);
    return { changed: st.event.id };
  });
  route('DELETE', '/api/shifts/:id', c => {
    const { st, shift, post } = ofShift(c.p.id);
    db.run('DELETE FROM shifts WHERE id = ?', shift.id);
    db.log(st.event.id, c.user.name, 'shift', `deleted the ${post.name} shift ${span(shift)}`, post.id);
    return { changed: st.event.id };
  });

  // ---- volunteers ----
  function personBody(b, st) {
    const from = time(b.availStart, 'Available from', true), to = time(b.availEnd, 'Available until', true);
    need(from === null || to === null || to > from, 'Available until must be after available from');
    const pref = b.preferredPostId ? Number(b.preferredPostId) : null;
    need(pref === null || pick(st.posts, pref), 'That post does not exist');
    return [str(b.name, 'Name'), email(b.email), str(b.phone, 'Phone', { optional: true, max: 40 }), pref, from, to, str(b.notes, 'Notes', { optional: true, max: 1000 })];
  }
  function addPerson(st, b, status) {
    const v = personBody(b, st);
    need(!st.people.some(p => p.email === v[1]), 'This email is already registered for this event. Contact the organizer if you need to change something.', 409);
    const t = token();
    const id = db.insert(`INSERT INTO people (event_id, name, email, phone, preferred_post_id, avail_start, avail_end, notes, status, token, created)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, st.event.id, ...v, status, t, Date.now());
    return { id, token: t, name: v[0] };
  }
  route('POST', '/api/events/:id/people', c => {
    const st = stateOf(c.p.id), p = addPerson(st, c.body, 'approved');
    db.log(st.event.id, c.user.name, 'volunteer', `added the volunteer ${p.name}`);
    return { id: p.id, changed: st.event.id };
  });
  // ---- reading availability: what people wrote, turned into time slots (availability.js) ----
  const READ_BATCH = 6; // texts per request, read side by side, so one request stays well inside a host's time limit
  const windowOf = (event, tz) => { try { return windowFor(event, tz); } catch { return null; } };
  const cachedRead = (fp, key) => { const r = db.get('SELECT result FROM availability_cache WHERE fp = ? AND key = ?', fp, key); return r ? JSON.parse(r.result) : null; };
  const NOTES_MAX = 1500, TEXT_MAX = 1000;
  /** The window with everything that helps to read the answers: the form's question, the shifts, the organizers' notes. */
  const contextOf = (st, tz, question) => { const ev = windowOf(st.event, tz); return ev && withContext(ev, { event: st.event, shifts: st.shifts, tz, question: String(question ?? '').slice(0, 300), notes: st.event.aiNotes }); };
  /**
   * For one event and time zone: text → what was read from it, in the event's moments, or null if nobody read it yet.
   * `reading` names the reading the organizer saw, so a shift or note changed meanwhile cannot change the import.
   */
  function reader(st, tz, reading, question) {
    const { event } = st, ev = reading ? null : contextOf(st, tz, question), fp = reading || (ev && fingerprint(ev, readAvailability?.model));
    return text => { const k = keyOf(text), r = fp && k && cachedRead(fp, k); return r ? inEvent(r, event, tz) : null; };
  }
  // The import screen sends the distinct texts here first, a few at a time. The AI gets only the texts and the context
  // above, never names, emails or phone numbers. Answers are kept, so the import itself and any later import of the same text need no call.
  route('POST', '/api/events/:id/availability', async c => {
    const st = stateOf(c.p.id), tz = zoneOf(c.body.tz), texts = c.body.texts;
    need(Array.isArray(texts) && texts.length <= READ_BATCH && texts.every(t => typeof t === 'string' && t.length <= TEXT_MAX), `Send up to ${READ_BATCH} texts of up to ${TEXT_MAX} characters`);
    const ev = contextOf(st, tz, c.body.question);
    if (!ev) return { reader: false, why: 'Availability can be read automatically for events of up to 14 days.', results: [] };
    const fp = fingerprint(ev, readAvailability?.model), known = {};
    for (const t of texts) { const k = keyOf(t), r = k && !known[k] && cachedRead(fp, k); if (r) known[k] = r; }
    const missing = texts.filter(t => keyOf(t) && !known[keyOf(t)]);
    let failed = 0;
    if (missing.length) {
      // Rules first (shared/when.js): free, at once, and without a key. The AI gets only what they are not sure about.
      if (readAvailability && missing.some(t => needsAi(t, ev))) limit(`read:${c.user.id}`, 600, HOUR);
      const fresh = {};
      try {
        await parseAll(missing, ev, { rules: true, ask: readAvailability && (t => readAvailability(t, ev)), cache: fresh, concurrency: READ_BATCH, onResult: (_, r) => { if (r.failed) failed++; } });
      } catch (e) { throw new Fail(502, `${readAvailability.model || MODEL} could not be used: ${e.message}. Check the API key on the server.`); }
      if (Object.keys(fresh).length) {
        await save(() => { for (const [k, r] of Object.entries(fresh)) db.run('INSERT OR REPLACE INTO availability_cache (fp, key, result, at) VALUES (?,?,?,?)', fp, k, JSON.stringify(r), Date.now()); });
      }
      Object.assign(known, fresh);
    }
    const left = !readAvailability && texts.some(t => keyOf(t) && !known[keyOf(t)]);
    return { reader: !!readAvailability, reading: fp, failed, ...(left && { why: 'Some answers need the AI, and no API key (GEMINI_API_KEY, ANTHROPIC_API_KEY or OPENROUTER_API_KEY) is set on the server, so they stay in their own words.' }), results: texts.map(t => (known[keyOf(t)] ? { text: t, ...inEvent(known[keyOf(t)], st.event, tz) } : { text: t, status: '' })) };
  }, false, true);

  // Which column is which, for the ones the rules in shared/csv.js do not recognise. Only the column names are sent.
  route('POST', '/api/events/:id/columns', async c => {
    stateOf(c.p.id);
    const { headers } = c.body;
    need(Array.isArray(headers) && headers.length && headers.length <= 60 && headers.every(h => typeof h === 'string'), 'Send up to 60 column names');
    if (!readAvailability?.json || looksLikePerson(headers)) return { fields: headers.map(() => '') };
    limit(`read:${c.user.id}`, 600, HOUR);
    try { return { fields: columnsFrom(await readAvailability.json(columnsQuestion(headers)), headers) }; } catch (e) { throw new Fail(502, `${readAvailability.model || MODEL} could not be used: ${e.message}`); }
  }, false, true);

  // What the organizers tell the AI about their list. A change makes it read the answers again.
  route('POST', '/api/events/:id/ai-notes', c => {
    const st = stateOf(c.p.id), notes = str(c.body.notes, 'Notes for the AI', { optional: true, max: NOTES_MAX });
    if (notes === st.event.aiNotes) return {};
    db.run('UPDATE events SET ai_notes = ? WHERE id = ?', notes, st.event.id);
    db.log(st.event.id, c.user.name, 'event', `${notes ? 'changed' : 'removed'} the notes for the AI that reads availability`);
    return { changed: st.event.id };
  });

  // With dryRun the same checks run and nothing is saved, so the preview always matches the import.
  route('POST', '/api/events/:id/import', c => {
    const st = stateOf(c.p.id), { rows, status, dryRun } = c.body, read = reader(st, zoneOf(c.body.tz), str(c.body.reading, 'Reading', { optional: true, max: 40 }), c.body.question);
    need(['pending', 'approved'].includes(status), 'Choose how to add them');
    need(Array.isArray(rows) && rows.length, 'The file has no rows to import');
    need(rows.length <= 2000, 'Import at most 2000 rows at a time');
    const key = x => String(x?.email ?? '').trim().toLowerCase();
    // The same person twice becomes one row; `fixes` holds what the organizer decided about the doubtful ones.
    const { emails, same } = c.body.fixes || {};
    const clean = cleanRows(rows, { emails: emails && typeof emails === 'object' ? emails : {}, same: Array.isArray(same) ? same : [] });
    const last = new Map(clean.rows.map(x => [key(x), x])), known = new Set(st.people.map(p => p.email));
    const byPhone = Map.groupBy(st.people.filter(p => phoneKey(p.phone)), p => phoneKey(p.phone));
    const good = [], skipped = [], posts = new Set();
    let already = 0; // skipped because they are in this event, such as after importing the same list twice
    const here = (is, text) => { if (is) { already++; throw new Fail(400, text); } };
    for (const x of clean.rows) {
      try {
        const post = x.post ? st.posts.find(p => plain(p.name) === plain(x.post)) : null;
        const extra = x.post && !post ? `Asked for: ${x.post}` : '';
        const v = personBody({ name: x.name, email: x.email, phone: x.phone, preferredPostId: post?.id, notes: [extra, x.notes].filter(Boolean).join('\n') }, st);
        const availText = str(x.availability, 'Availability', { optional: true, max: TEXT_MAX });
        here(known.has(v[1]), 'Already registered for this event');
        const twin = byPhone.get(phoneKey(v[2]))?.find(p => sameName(p.name, v[0]));
        here(twin, `Already registered for this event with the same phone number, as ${twin?.email}`);
        need(last.get(v[1]) === x, `Same email as row ${Number(last.get(v[1]).line)}, which is used instead`);
        if (extra) posts.add(String(x.post));
        good.push({ v: [...v, availText], got: availText ? read(availText) : null });
      } catch (e) {
        if (!(e instanceof Fail)) throw e;
        skipped.push({ line: Number(x?.line) || 0, name: String(x?.name ?? '').slice(0, 120), reason: e.message });
      }
    }
    const times = { ok: 0, assumed: 0, needs_review: 0, unread: 0 };
    for (const { v, got } of good) if (v[7]) times[got ? got.status : 'unread']++;
    const out = { added: good.length, already, skipped, merged: clean.merged, check: clean.check.slice(0, 300), noPhone: good.filter(({ v }) => !v[2]).length, unknownPosts: [...posts].slice(0, 20), times };
    if (dryRun !== false) return out;
    need(good.length, 'There is nobody new to import', 409);
    const batch = token(6);
    for (const { v, got } of good) {
      // Times that need review are not used: the person's own words stay, and the app asks before scheduling them.
      const slots = got && got.status !== 'needs_review' ? got.slots : [];
      const from = slots.length ? Math.min(...slots.map(x => x.start)) : v[4], to = slots.length ? Math.max(...slots.map(x => x.end)) : v[5];
      db.run(`INSERT INTO people (event_id, name, email, phone, preferred_post_id, avail_start, avail_end, notes, avail_text, avail_slots, avail_status, avail_note, import_batch, status, token, created)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, st.event.id, v[0], v[1], v[2], v[3], from, to, v[6], v[7],
      slots.length ? JSON.stringify(slots.map(x => [x.start, x.end])) : '', got?.status || '', got?.note || '', batch, status, token(), Date.now());
    }
    db.log(st.event.id, c.user.name, 'volunteer', `imported ${good.length} volunteer(s) from a file as ${status === 'approved' ? 'approved' : 'to review'}, ${skipped.length} row(s) skipped${clean.merged.length ? `, ${clean.merged.length} duplicate row(s) merged` : ''}`);
    return { ...out, batch, changed: st.event.id };
  });
  // Undo an import: everyone it added goes, except people who already have shifts or confirmed their details.
  route('POST', '/api/events/:id/import/undo', c => {
    const st = stateOf(c.p.id), batch = String(c.body.batch ?? ''), mine = st.people.filter(p => batch && p.importBatch === batch);
    need(mine.length, 'This import has already been undone', 404);
    const busy = new Set(st.assignments.map(a => a.personId)), gone = mine.filter(p => !busy.has(p.id) && !p.confirmedAt);
    for (const p of gone) db.run('DELETE FROM people WHERE id = ?', p.id);
    const kept = mine.length - gone.length;
    db.log(st.event.id, c.user.name, 'volunteer', `undid an import: removed ${gone.length} volunteer(s)${kept ? `, kept ${kept} who already have shifts or confirmed` : ''}`);
    return { removed: gone.length, kept, changed: st.event.id };
  });
  // Clean up every import at once. People with a login, with shifts or who confirmed their details always stay.
  route('POST', '/api/events/:id/import/clear', c => {
    const st = stateOf(c.p.id), gone = removable(st);
    need(gone.length, 'There are no imported volunteers to remove', 404);
    need(c.body.count === gone.length, 'The list has changed meanwhile. Look at the new number and try again.', 409);
    for (const p of gone) db.run('DELETE FROM people WHERE id = ?', p.id);
    db.log(st.event.id, c.user.name, 'volunteer', `removed ${gone.length} imported volunteer(s) without a login or shifts`);
    return { removed: gone.length, changed: st.event.id };
  });
  route('PATCH', '/api/people/:id', c => {
    const { st, person } = ofPerson(c.p.id), v = personBody(c.body, st);
    need(!st.people.some(p => p.id !== person.id && p.email === v[1]), 'Another volunteer already uses that email', 409);
    db.run('UPDATE people SET name=?, email=?, phone=?, preferred_post_id=?, avail_start=?, avail_end=?, notes=? WHERE id=?', ...v, person.id);
    // Times set by hand replace the slots read from what they wrote.
    if (v[4] !== person.availStart || v[5] !== person.availEnd) db.run("UPDATE people SET avail_slots = '', avail_status = '', avail_note = '' WHERE id = ?", person.id);
    if (v[1] !== person.email) { // a corrected address takes what was earned at this event along
      db.run('UPDATE contributions SET email = ? WHERE email = ? AND event_key = ?', v[1], person.email, st.event.slug);
      db.run('INSERT OR IGNORE INTO profiles (email, ranked, showcase) SELECT ?, ranked, showcase FROM profiles WHERE email = ?', v[1], person.email);
    }
    db.log(st.event.id, c.user.name, 'volunteer', `updated the details of ${v[0]}`);
    return { changed: st.event.id };
  });
  // For a leaked link or a forgotten password: the old link, QR code and password stop working.
  route('POST', '/api/people/:id/reset-access', c => {
    const { st, person } = ofPerson(c.p.id);
    db.run("UPDATE people SET token = ?, pass = '' WHERE id = ?", token(), person.id);
    db.log(st.event.id, c.user.name, 'volunteer', `gave ${person.name} a new personal link`);
    return { changed: st.event.id };
  });
  route('POST', '/api/events/:id/review', c => {
    const st = stateOf(c.p.id), status = c.body.status, now = Date.now();
    need(['approved', 'declined'].includes(status), 'Unknown decision');
    need(Array.isArray(c.body.ids) && c.body.ids.length, 'Choose at least one volunteer');
    for (const id of new Set(c.body.ids)) {
      const p = pick(st.people, id);
      need(p, 'Volunteer not found', 404);
      if (p.status === status) continue;
      let freed = 0;
      if (status === 'declined') {
        for (const a of st.assignments.filter(x => x.personId === p.id && !x.checkedInAt && !x.noShow)) {
          if (phase(pick(st.shifts, a.shiftId), now) !== 'ended') { db.run('DELETE FROM assignments WHERE id = ?', a.id); freed++; }
        }
      }
      db.run('UPDATE people SET status = ? WHERE id = ?', status, p.id);
      db.log(st.event.id, c.user.name, 'volunteer', `${status} ${p.name}${freed ? ` and removed them from ${freed} shift(s)` : ''}`);
    }
    return { changed: st.event.id };
  });

  // ---- scheduling ----
  route('POST', '/api/shifts/:id/assign', c => {
    const { st, shift, post } = ofShift(c.p.id), now = Date.now();
    const person = pick(st.people, c.body.personId);
    need(person, 'Volunteer not found', 404);
    const oldId = c.body.moveId ?? c.body.replaceId ?? null;
    const old = oldId === null ? null : pick(st.assignments, oldId);
    need(oldId === null || old, 'That assignment has changed. Try again.', 409);
    if (c.body.moveId) {
      need(old.personId === person.id, 'That assignment belongs to someone else');
      need(!old.checkedInAt && !old.noShow, 'Attendance is already recorded for that shift, so it cannot be moved', 409);
    } else if (c.body.replaceId) {
      need(old.shiftId === shift.id, 'That person is not on this shift');
      need(!old.checkedInAt, 'They have already checked in. Check them out first, then fill the open spot.', 409);
      need(old.personId !== person.id, 'Choose someone else');
      // Replacing someone does not mean they did not come: the organizer says why, from what can be true right now.
      const ok = replaceReasons(old, shift, now).map(r => r[0]);
      need(c.body.reason, 'Say why they are replaced');
      need(ok.includes(c.body.reason), c.body.reason === 'noshow' ? 'They are not late yet, so nobody can say they did not come' : 'Choose why they are replaced', c.body.reason === 'noshow' ? 409 : 400);
    }
    const { blocks, warnings } = checkAssign(st, person, shift, now, oldId);
    need(!blocks.length, blocks.join('. '), 409);
    need(!warnings.length || c.body.force === true, warnings.join('. '), 409, { confirm: true });
    const where = `${post.name}, ${span(shift)}`;
    if (c.body.moveId) {
      const from = pick(st.shifts, old.shiftId);
      db.run('DELETE FROM assignments WHERE id = ?', old.id);
      db.log(st.event.id, c.user.name, 'schedule', `moved ${person.name} from ${pick(st.posts, from.postId).name}, ${span(from)} to ${where}`, post.id);
    } else if (c.body.replaceId) {
      const was = pick(st.people, old.personId).name, note = String(c.body.note ?? '').trim().slice(0, 120), live = phase(shift, now) === 'live';
      let why;
      if (c.body.reason === 'noshow') {
        // Late and not here: the record that they did not come stays, and counts as a missed shift.
        db.run('UPDATE assignments SET no_show = 1 WHERE id = ?', old.id);
        why = 'who did not come';
      } else if (c.body.reason === 'cant') {
        // They let the organizers know. Under way, the record stays as an excused absence, which counts against nobody;
        // before the start the spot is simply freed, and they are not offered this shift again.
        const text = note || 'Told the organizers they cannot come';
        if (live) db.run('UPDATE assignments SET no_show = 1, wants_cover = 0, urgent_at = ?, urgent_reason = ?, urgent_by = ? WHERE id = ?', now, text, c.user.name, old.id);
        else db.run('DELETE FROM assignments WHERE id = ?', old.id);
        db.run('INSERT OR IGNORE INTO fill_rejections (event_id, sig, at, by) VALUES (?,?,?,?)', st.event.id, pairKey(old.personId, shift.id), now, c.user.name);
        why = `who cannot come (${text})`;
      } else {
        db.run('DELETE FROM assignments WHERE id = ?', old.id);
        why = `because of a change of plans${note ? ` (${note})` : ''}`;
      }
      db.log(st.event.id, c.user.name, 'schedule', `replaced ${was}, ${why}, with ${person.name} at ${where}`, post.id);
    } else {
      db.log(st.event.id, c.user.name, 'schedule', `assigned ${person.name} to ${where}`, post.id);
    }
    return { id: db.insert('INSERT INTO assignments (shift_id, person_id, created) VALUES (?,?,?)', shift.id, person.id, now), changed: st.event.id };
  });
  route('POST', '/api/shifts/:id/fill', c => {
    const { st, shift, post } = ofShift(c.p.id), now = Date.now();
    const open = shift.needed - st.assignments.filter(a => a.shiftId === shift.id && covers(a, shift, now)).length;
    const chosen = candidates(st, shift, now).filter(x => !x.warnings.length).slice(0, Math.max(0, open));
    need(chosen.length, 'Nobody is free and available for this shift', 409);
    for (const { person } of chosen) {
      db.run('INSERT INTO assignments (shift_id, person_id, created) VALUES (?,?,?)', shift.id, person.id, now);
      db.log(st.event.id, c.user.name, 'schedule', `assigned ${person.name} to ${post.name}, ${span(shift)}`, post.id);
    }
    return { changed: st.event.id, added: chosen.length, open: open - chosen.length };
  });
  route('DELETE', '/api/assignments/:id', c => {
    const { st, a, shift, post, person } = ofAssignment(c.p.id);
    need(!a.checkedInAt, 'Attendance is already recorded. Undo the check-in first.', 409);
    db.run('DELETE FROM assignments WHERE id = ?', a.id);
    db.run('INSERT OR IGNORE INTO fill_rejections (event_id, sig, at, by) VALUES (?,?,?,?)', st.event.id, pairKey(person.id, shift.id), Date.now(), c.user.name);
    db.log(st.event.id, c.user.name, 'schedule', `removed ${person.name} from ${post.name}, ${span(shift)}`, post.id);
    return { changed: st.event.id };
  });

  route('POST', '/api/assignments/:id/attendance', c => {
    const { st, a, shift, post, person } = ofAssignment(c.p.id), now = Date.now(), over = now >= shift.end;
    const set = (i, o, n) => setAttendance(a.id, i, o, n);
    const free = () => { const x = findClash(st, person, shift, now); need(!x, `${person.name} is now at ${x} at that time`, 409); };
    let text;
    switch (c.body.action) {
      case 'in':
        need(!a.checkedInAt, `${person.name} is already checked in`, 409);
        checkIn(c.user.name, { st, a, shift, post, person }, ', by hand');
        return { changed: st.event.id };
      case 'out':
        need(a.checkedInAt && !a.checkedOutAt, `${person.name} is not checked in`, 409);
        set(a.checkedInAt, now, 0); text = `removed ${person.name}, who left early, from`; break;
      case 'noshow':
        need(!a.checkedInAt || over, `${person.name} has already checked in`, 409); // afterwards it corrects a wrong scan
        need(now >= shift.start, 'The shift has not started yet', 409);
        set(null, null, 1); text = `marked ${person.name} as a no-show at`; break;
      case 'confirm': // the organizer corrects a record after the fact
        need(!a.checkedInAt, `${person.name} is already checked in`, 409);
        need(now >= shift.end, 'The shift has not ended yet. Check them in instead.', 409);
        free();
        set(Math.min(dueAt(a, shift), shift.end - MIN), shift.end, 0); text = `confirmed that ${person.name} worked at`; break;
      case 'undo':
        need(a.checkedInAt || a.noShow, 'There is nothing to undo', 409);
        need(!a.autoOut, 'This shift has ended. If the record is wrong, correct it instead.', 409);
        if (a.urgentAt) db.run("UPDATE assignments SET urgent_at = NULL, urgent_reason = '', urgent_by = '' WHERE id = ?", a.id);
        if (a.noShow || a.checkedOutAt) free();
        if (a.checkedOutAt) { set(a.checkedInAt, null, 0); text = `undid the check-out of ${person.name} at`; }
        else { set(null, null, 0); text = `undid the ${a.noShow ? 'no-show' : 'check-in'} of ${person.name} at`; }
        break;
      default: need(false, 'Unknown attendance action');
    }
    if (over) closeShifts(); // an undone early leave after the end means they stayed until the end
    db.log(st.event.id, c.user.name, 'attendance', `${text} ${post.name}, ${span(shift)}`, post.id);
    return { changed: st.event.id };
  });
  // The organizer page asks for a run too, so filling also happens where no server runs between requests.
  route('POST', '/api/events/:id/autofill', c => ({ changed: autoFill(stateOf(c.p.id).event.id) ? Number(c.p.id) : null }));
  route('POST', '/api/events/:id/fill-plan', c => {
    const st = stateOf(c.p.id), shift = pick(st.shifts, c.body.shiftId), sig = String(c.body.sig ?? '');
    need(shift, 'Shift not found', 404);
    if (c.body.answer === 'reject') {
      db.run('INSERT OR IGNORE INTO fill_rejections (event_id, sig, at, by) VALUES (?,?,?,?)', st.event.id, sig, Date.now(), c.user.name);
      return { changed: st.event.id };
    }
    need(c.body.answer === 'approve', 'Approve or reject the change');
    const option = allOptions(st, shift, Date.now()).find(o => o.sig === sig);
    need(option, 'This change is no longer possible: someone changed the plan meanwhile. Here is a fresh suggestion.', 409);
    applyOption(st, option, c.user.name, 'suggested');
    return { changed: st.event.id };
  });
  route('POST', '/api/events/:id/incidents', c => reportIncident(stateOf(c.p.id), c.body, null, c.user.name));
  route('POST', '/api/incidents/:id', c => {
    const st = ownerOf('SELECT event_id AS e FROM incidents WHERE id = ?', c.p.id, 'Problem'), i = pick(st.incidents, c.p.id), now = Date.now();
    const what = `${kindOfIncident(i.kind)[1]}${i.postId ? ` at ${pick(st.posts, i.postId)?.name}` : ''}`;
    switch (c.body.action) {
      case 'take':
        need(i.status !== 'solved', 'This problem is already solved', 409);
        db.run("UPDATE incidents SET status = 'handling', handler = ? WHERE id = ?", c.user.name, i.id);
        db.log(st.event.id, c.user.name, 'incident', `is handling the problem: ${what}`, i.postId); break;
      case 'solve': {
        need(i.status !== 'solved', 'This problem is already solved', 409);
        const note = String(c.body.note ?? '').trim().slice(0, 300);
        db.run("UPDATE incidents SET status = 'solved', handler = ?, solved_at = ?, solution = ? WHERE id = ?", i.handler || c.user.name, now, note, i.id);
        db.log(st.event.id, c.user.name, 'incident', `solved the problem: ${what}${note ? `. ${note}` : ''}`, i.postId); break;
      }
      case 'reopen':
        need(i.status === 'solved', 'This problem is still open', 409);
        db.run("UPDATE incidents SET status = ?, solved_at = NULL, solution = '' WHERE id = ?", i.handler ? 'handling' : 'open', i.id);
        db.log(st.event.id, c.user.name, 'incident', `reopened the problem: ${what}`, i.postId); break;
      default: need(false, 'Unknown action');
    }
    return { changed: st.event.id };
  });
  route('POST', '/api/assignments/:id/rating', c => {
    const { st, a, shift, post, person } = ofAssignment(c.p.id), n = c.body.stars;
    need(n === null || (Number.isInteger(n) && n >= 1 && n <= STARS), `Choose 1 to ${STARS} stars`);
    need(verified(a, shift), 'Only a finished shift can be rated: checked in and out, and there for at least half of it', 409);
    db.run('UPDATE assignments SET rating = ? WHERE id = ?', n, a.id);
    db.record(a.id);
    db.log(st.event.id, c.user.name, 'attendance', n ? `gave ${person.name} ${n} of ${STARS} stars for ${post.name}, ${span(shift)}` : `removed the stars of ${person.name} for ${post.name}, ${span(shift)}`, post.id);
    return { changed: st.event.id };
  });

  // ---- recognition: calculated in shared/rewards.js from verified shifts ----
  const profileOf = mail => { const x = db.get('SELECT ranked, showcase FROM profiles WHERE email = ?', mail); return { ranked: x ? !!x.ranked : true, showcase: x?.showcase ? x.showcase.split(',') : [] }; };
  const progressOf = mail => {
    const p = progress(db.verified(mail), Date.now()), mine = profileOf(mail), has = k => p.badges.some(b => b.key === k && b.at);
    return { ...p, log: p.log.slice(0, 50), ranked: mine.ranked, showcase: mine.showcase.filter(has) };
  };
  route('GET', '/api/people/:id/progress', c => progressOf(ofPerson(c.p.id).person.email));

  // ---- history ----
  route('GET', '/api/events/:id/activity', c => {
    const { event } = stateOf(c.p.id), q = c.url.searchParams;
    const like = `%${(q.get('q') || '').slice(0, 100).replace(/[\\%_]/g, '\\$&')}%`;
    const kind = q.get('kind') || '', post = Number(q.get('post')) || 0;
    return db.all(`SELECT id, at, actor, kind, text FROM activity WHERE event_id = ? AND id < ?
      AND (? = '' OR kind = ?) AND (? = 0 OR post_id = ?) AND (actor || ' ' || text) LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 50`,
    event.id, Number(q.get('before')) || Number.MAX_SAFE_INTEGER, kind, kind, post, post, like);
  });

  // ---- public: application form and volunteer pass ----
  const bySlug = slug => { const e = db.get('SELECT id FROM events WHERE slug = ?', slug); need(e, 'This application link is not valid', 404); return stateOf(e.id); };
  const byToken = t => { const r = db.get('SELECT id FROM people WHERE token = ?', t); need(r, 'This pass link is not valid', 404); return ofPerson(r.id); };
  const canApply = e => e.applyOpen && Date.now() < e.end;
  route('GET', '/api/public/apply/:slug', c => {
    const { event, posts } = bySlug(c.p.slug);
    return { name: event.name, location: event.location, start: event.start, end: event.end, open: canApply(event), posts: posts.map(({ id, name, location }) => ({ id, name, location })) };
  }, true);
  route('POST', '/api/public/apply/:slug', c => {
    limit(`apply:${c.ip}`, 60);
    const st = bySlug(c.p.slug);
    need(canApply(st.event), 'Applications are closed for this event', 403);
    if (c.body.password) strong(c.body.password);
    const p = addPerson(st, c.body, 'pending');
    if (c.body.password) db.run('UPDATE people SET pass = ? WHERE id = ?', hashPass(c.body.password), p.id);
    db.log(st.event.id, p.name, 'volunteer', 'applied to volunteer');
    return { token: p.token, changed: st.event.id };
  }, true);

  // ---- volunteers: everything below is limited to the person who owns the personal link ----
  // A volunteer never gets a session, so no organizer route can accept them.
  const shortName = n => { const [first, ...rest] = n.split(/\s+/); return rest.length ? `${first} ${[...rest.at(-1)][0]}.` : first; };
  /** Why this person cannot take this shift themselves, or null. */
  function refusal(st, me, shift, now, ignoreId = null) {
    if (!st.event.selfSignup) return 'The organizers plan the shifts for this event';
    if (phase(shift, now) === 'ended') return 'This shift has ended';
    const others = st.assignments.filter(a => a.shiftId === shift.id && a.id !== ignoreId);
    if (others.some(a => a.personId === me.id)) return 'You are already on this shift';
    const clash = findClash(st, me, shift, now, ignoreId);
    if (clash) return `You are already at ${clash} at that time`;
    return others.filter(a => covers(a, shift, now)).length >= shift.needed ? 'This shift is full' : null;
  }
  route('GET', '/api/public/pass/:token', c => {
    const { st, person } = byToken(c.p.token), now = Date.now(), { event } = st;
    const out = { base: baseFor(c), event: { name: event.name, location: event.location, start: event.start, end: event.end }, name: person.name, status: person.status, hasLogin: !!person.hasLogin, posts: [], shifts: [], calendar: [] };
    // Added from an organizer's list: they check what was understood and agree to its use, once.
    if (person.importBatch) {
      out.imported = { confirmed: !!person.confirmedAt, email: person.email, phone: person.phone, text: person.availText, status: person.availStatus,
        slots: person.availSlots.length ? person.availSlots : person.availStart != null || person.availEnd != null ? [{ start: person.availStart ?? event.start, end: person.availEnd ?? event.end }] : [] };
    }
    if (person.status !== 'approved') return out;
    out.progress = progressOf(person.email);
    Object.assign(out.event, Object.fromEntries(INFO.map(([k]) => [k, event[k]])), { selfSignup: event.selfSignup });
    out.posts = st.posts;
    const urgent = new Set(urgentShifts(st, now).map(s => s.id));
    out.calendar = st.shifts.map(s => {
      const on = st.assignments.filter(a => a.shiftId === s.id && covers(a, s, now));
      return {
        id: s.id, postId: s.postId, start: s.start, end: s.end, open: Math.max(0, s.needed - on.length), why: refusal(st, person, s, now), urgent: urgent.has(s.id),
        // Teammates are shown by first name and initial only. Contact details stay with the organizers.
        team: on.map(a => { const p = pick(st.people, a.personId), me = p.id === person.id, cover = a.wantsCover && !a.checkedInAt && phase(s, now) === 'upcoming';
          return { name: me ? p.name : shortName(p.name), me, here: isPresent(a), ...(cover ? { cover: a.id, why: me ? null : refusal(st, person, s, now, a.id) } : {}) }; }),
      };
    });
    out.reports = st.incidents.filter(i => i.personId === person.id).map(({ id, postId, kind, text, urgent, at, status, handler, solution, solvedAt }) =>
      ({ id, postId, kind, text, urgent, at, status, handler: handler.split(/\s+/)[0], solution, solvedAt }));
    out.shifts = st.assignments.filter(a => a.personId === person.id && !a.noShow && !a.urgentAt).map(a => {
      const s = pick(st.shifts, a.shiftId), p = pick(st.posts, s.postId);
      return { id: a.id, shiftId: s.id, postId: p.id, start: s.start, end: s.end, post: p.name, location: p.location, notes: p.notes, in: !!a.checkedInAt, out: !!a.checkedOutAt, cover: a.wantsCover,
        placed: !a.ack && a.placedBy ? { movedFrom: a.movedFrom ? (({ start, end, postId }) => ({ start, end, post: pick(st.posts, postId).name }))(pick(st.shifts, a.movedFrom) || {}) : null } : null };
    }).sort((x, y) => x.start - y.start);
    return out;
  }, true);
  /**
   * Self check-in. The code at each post (the event's secret and the post) says where they are, the personal links known to their phone say who they are,
   * and the schedule says which shift it is. With several people on one phone, they choose.
   */
  route('POST', '/api/public/here', c => {
    const code = String(c.body.code ?? ''), e = code && db.get('SELECT e.id, e.name, p.id AS postId FROM events e JOIN posts p ON p.event_id = e.id WHERE e.door = ? AND p.id = ?', code, Number(c.body.post) || 0);
    need(e, 'This check-in code is not valid any more. Scan the one on display.', 404);
    const passes = (Array.isArray(c.body.passes) ? c.body.passes : []).slice(0, 10).map(String);
    const mine = passes.map(t => db.get('SELECT id, name, token FROM people WHERE token = ? AND event_id = ?', t, e.id)).filter(Boolean);
    if (mine.length !== 1) return { kind: mine.length ? 'choose' : 'who', event: e.name, people: mine.map(({ name, token }) => ({ name, token })) };
    const st = stateOf(e.id), person = pick(st.people, mine[0].id), { kind, a, shift } = deskCheck(st, person, Date.now()), post = shift && pick(st.posts, shift.postId);
    const out = { kind, pass: person.token, ...(shift ? { post: post.name, location: post.location, start: shift.start, end: shift.end } : {}) };
    if (kind !== 'in' && kind !== 'back') return out;
    if (post.id !== e.postId) return { ...out, kind: 'elsewhere' };
    checkIn(person.name, { st, a, shift, post, person }, ' with the code at the post');
    return { ...out, changed: e.id };
  }, true);
  /** The volunteer's own assignment, as long as it can still be changed. */
  function ownUpcoming(c) {
    const { st, person } = byToken(c.p.token), a = pick(st.assignments, c.body.id);
    need(a && a.personId === person.id, 'Shift not found', 404);
    const shift = pick(st.shifts, a.shiftId), post = pick(st.posts, shift.postId);
    need(!a.checkedInAt && !a.noShow && phase(shift, Date.now()) === 'upcoming', 'This shift has already started. Please call the organizer.', 409);
    return { st, person, a, shift, post };
  }
  route('POST', '/api/public/pass/:token/cancel', c => {
    const { st, person, a, shift, post } = ownUpcoming(c);
    // Close to the start a quiet cancel would leave a hole nobody notices: it has to be an urgent alert.
    need(shift.start - Date.now() > SOON, 'Your shift starts soon. Use "Something came up" so the organizers are alerted.', 409);
    db.run('DELETE FROM assignments WHERE id = ?', a.id);
    db.run('INSERT OR IGNORE INTO fill_rejections (event_id, sig, at, by) VALUES (?,?,?,?)', st.event.id, pairKey(person.id, shift.id), Date.now(), person.name);
    db.log(st.event.id, person.name, 'schedule', `can no longer work ${post.name}, ${span(shift)}`, post.id);
    return { changed: st.event.id };
  }, true);
  // Placed by automatic filling or an approved suggestion: the volunteer says yes, or no and the spot is offered to the next best.
  route('POST', '/api/public/pass/:token/placed', c => {
    const { st, person } = byToken(c.p.token), a = pick(st.assignments, c.body.id);
    need(a && a.personId === person.id && !a.ack, 'There is nothing to answer here', 404);
    const shift = pick(st.shifts, a.shiftId), post = pick(st.posts, shift.postId);
    if (c.body.answer === 'yes') {
      db.run('UPDATE assignments SET ack = 1 WHERE id = ?', a.id);
      db.log(st.event.id, person.name, 'schedule', `confirmed ${post.name}, ${span(shift)}`, post.id);
      return { changed: st.event.id };
    }
    need(c.body.answer === 'no', 'Answer yes or no');
    need(!a.checkedInAt, 'You have already checked in for this shift', 409);
    db.run('DELETE FROM assignments WHERE id = ?', a.id);
    db.run('INSERT OR IGNORE INTO fill_rejections (event_id, sig, at, by) VALUES (?,?,?,?)', st.event.id, pairKey(person.id, shift.id), Date.now(), person.name);
    // Moved here by a swap: back to the old shift if that spot is still there.
    const back = a.movedFrom && pick(st.shifts, a.movedFrom), after = db.state(st.event.id);
    const home = back && !checkAssign(after, pick(after.people, person.id), pick(after.shifts, back.id), Date.now()).blocks.length;
    if (home) db.run('INSERT INTO assignments (shift_id, person_id, created) VALUES (?,?,?)', back.id, person.id, Date.now());
    db.log(st.event.id, person.name, 'schedule', `cannot take ${post.name}, ${span(shift)}${home ? `, and is back on ${pick(st.posts, back.postId).name}, ${span(back)}` : ''}`, post.id);
    return { changed: st.event.id };
  }, true);
  route('POST', '/api/public/pass/:token/incidents', c => {
    const { st, person } = byToken(c.p.token);
    need(person.status === 'approved', 'The organizers have not approved you for this event', 403);
    limit(`incident:${person.id}`, 20);
    return reportIncident(st, c.body, person.id, person.name);
  }, true);
  route('POST', '/api/public/pass/:token/urgent', c => {
    const { st, person } = byToken(c.p.token), a = pick(st.assignments, c.body.id);
    need(a && a.personId === person.id, 'Shift not found', 404);
    const shift = pick(st.shifts, a.shiftId);
    return raiseUrgent({ st, a, shift, post: pick(st.posts, shift.postId), person }, c.body, person.name);
  }, true);
  route('POST', '/api/public/pass/:token/cover', c => {
    const { st, person, a, shift, post } = ownUpcoming(c), want = c.body.want === true;
    db.run('UPDATE assignments SET wants_cover = ? WHERE id = ?', want ? 1 : 0, a.id);
    if (want !== a.wantsCover) db.log(st.event.id, person.name, 'schedule', `${want ? 'is looking for someone to take over' : 'no longer needs a replacement for'} ${post.name}, ${span(shift)}`, post.id);
    return { changed: st.event.id };
  }, true);
  route('POST', '/api/public/pass/:token/take', c => {
    const { st, person } = byToken(c.p.token), now = Date.now();
    need(person.status === 'approved', 'The organizers have not approved you for this event', 403);
    const old = c.body.takeOver ? pick(st.assignments, c.body.takeOver) : null;
    const shift = pick(st.shifts, old ? old.shiftId : c.body.shiftId);
    need(c.body.takeOver ? old && old.wantsCover && !old.checkedInAt && !old.noShow && phase(shift, now) === 'upcoming' : shift, c.body.takeOver ? 'Someone has already taken this shift over' : 'Shift not found', 409);
    const why = refusal(st, person, shift, now, old?.id);
    need(!why, why, st.event.selfSignup ? 409 : 403);
    const post = pick(st.posts, shift.postId);
    if (old) db.run('DELETE FROM assignments WHERE id = ?', old.id);
    db.run('INSERT INTO assignments (shift_id, person_id, created) VALUES (?,?,?)', shift.id, person.id, now);
    db.log(st.event.id, person.name, 'schedule', old ? `took over from ${pick(st.people, old.personId).name} at ${post.name}, ${span(shift)}` : `took a free spot at ${post.name}, ${span(shift)}`, post.id);
    return { changed: st.event.id };
  }, true);
  route('POST', '/api/public/pass/:token/profile', c => {
    const { person } = byToken(c.p.token), now = progressOf(person.email), b = c.body;
    need(person.status === 'approved', 'The organizers have not approved you for this event', 403);
    const ranked = typeof b.ranked === 'boolean' ? b.ranked : now.ranked, show = b.showcase === undefined ? now.showcase : b.showcase;
    need(Array.isArray(show) && show.length <= SHOWCASE && new Set(show).size === show.length, `Choose up to ${SHOWCASE} badges`);
    need(show.every(k => now.badges.some(x => x.key === k && x.at)), 'You can only show badges you have earned');
    db.run('INSERT OR REPLACE INTO profiles (email, ranked, showcase) VALUES (?,?,?)', person.email, ranked ? 1 : 0, show.join(','));
    return {};
  }, true);
  route('GET', '/api/public/pass/:token/ranking', c => {
    const { st, person } = byToken(c.p.token), now = Date.now();
    need(person.status === 'approved', 'The organizers have not approved you for this event', 403);
    const everyone = new Map(), here = new Set(st.people.filter(p => p.status === 'approved').map(p => p.email));
    const entry = (mail, name) => { const x = everyone.get(mail) || { mail, rows: [] }; x.name = name; everyone.set(mail, x); return x; };
    for (const p of db.all("SELECT email, name FROM people WHERE status = 'approved' ORDER BY created")) entry(p.email, p.name);
    for (const r of db.allVerified()) entry(r.email, everyone.get(r.email)?.name || r.name).rows.push(r);
    const people = [...everyone.values()].map(x => ({ ...x, ...profileOf(x.mail) }));
    const board = key => {
      const placed = ranking(people.filter(x => x.ranked), now, key), done = new Set(placed.map(x => x.mail));
      // Everyone else in the team is listed by name. People who opted out look the same as people who have not started.
      const rest = people.filter(x => !done.has(x.mail) && (!key || here.has(x.mail))).sort((a, b) => a.name.localeCompare(b.name));
      const who = x => ({ me: x.mail === person.email, name: x.mail === person.email ? x.name : shortName(x.name) }), rows = people.flatMap(x => x.rows).filter(r => !key || r.eventKey === key);
      return {
        list: placed.map(x => ({ ...who(x), place: x.place, points: x.points, rating: x.rating, hours: x.hours, level: x.level, badges: [...new Set([...x.showcase.filter(k => x.earned.includes(k)), ...x.earned])].slice(0, SHOWCASE) })),
        rest: rest.map(who), people: placed.length + rest.length, hours: Math.round(rows.reduce((n, r) => n + r.ms, 0) / HOUR), shifts: rows.length,
      };
    };
    return { ranked: profileOf(person.email).ranked, event: board(st.event.slug), all: board(null) };
  }, true);
  route('POST', '/api/public/pass/:token/confirm', c => {
    const { st, person } = byToken(c.p.token), { event } = st;
    limit(`confirm:${person.id}`, 30);
    need(person.importBatch, 'There is nothing to confirm here', 404);
    need(person.status !== 'declined', 'You are not on this event any more', 409);
    need(c.body.agree === true, 'Please agree to how the organizers use your details');
    need(Array.isArray(c.body.slots) && c.body.slots.length && c.body.slots.length <= 30, 'Add at least one time when you can help');
    const slots = c.body.slots.map(x => ({ start: time(x?.start, 'Start'), end: time(x?.end, 'End') }));
    need(slots.every(x => x.end > x.start), 'Each time must end after it starts');
    const inside = slots.map(x => ({ start: Math.max(x.start, event.start), end: Math.min(x.end, event.end) })).filter(x => x.start < x.end).sort((a, b) => a.start - b.start);
    need(inside.length, 'Choose times during the event');
    const merged = [];
    for (const x of inside) { const l = merged.at(-1); if (l && x.start <= l.end) l.end = Math.max(l.end, x.end); else merged.push({ ...x }); }
    const phone = c.body.phone === undefined ? person.phone : str(c.body.phone, 'Phone', { optional: true, max: 40 });
    db.run("UPDATE people SET phone = ?, avail_slots = ?, avail_start = ?, avail_end = ?, avail_status = 'confirmed', avail_note = '', confirmed_at = ? WHERE id = ?",
      phone, JSON.stringify(merged.map(x => [x.start, x.end])), merged[0].start, merged.at(-1).end, Date.now(), person.id);
    db.log(st.event.id, person.name, 'volunteer', `confirmed their details and when they can help: ${merged.map(span).join(', ')}`);
    return { changed: st.event.id };
  }, true);
  // Someone on an imported list who does not want to take part. They are declined, and left out of invitation lists.
  route('POST', '/api/public/pass/:token/optout', c => {
    const { st, person } = byToken(c.p.token), now = Date.now();
    need(person.status !== 'declined', 'You are already off this event', 409);
    const ahead = st.assignments.filter(a => a.personId === person.id && !a.noShow && !a.checkedOutAt && phase(pick(st.shifts, a.shiftId), now) !== 'ended');
    need(!ahead.length, 'You still have shifts. Give them up first, or call the organizer.', 409);
    db.run("UPDATE people SET status = 'declined' WHERE id = ?", person.id);
    db.log(st.event.id, person.name, 'volunteer', 'said they do not want to volunteer at this event');
    return { changed: st.event.id };
  }, true);
  route('POST', '/api/public/pass/:token/password', c => {
    const { person } = byToken(c.p.token), old = db.get('SELECT pass FROM people WHERE id = ?', person.id).pass;
    limit(`vpass:${person.id}`, 10);
    strong(c.body.password);
    need(!old || checkPass(String(c.body.current ?? '').slice(0, 200), old), 'Your current password is not correct', 403);
    db.run('UPDATE people SET pass = ? WHERE id = ?', hashPass(c.body.password), person.id);
    return {};
  }, true);

  // ---- http plumbing ----
  async function readBody(req, max = 100_000) {
    // A JSON content type cannot be sent cross-site without CORS, so this also stops CSRF.
    need((req.headers['content-type'] || '').startsWith('application/json'), 'Expected JSON', 415);
    const parts = []; let size = 0;
    for await (const p of req) { size += p.length; need(size <= max, 'Request is too large', 413); parts.push(p); }
    let b;
    try { b = JSON.parse(Buffer.concat(parts).toString() || '{}'); } catch { need(false, 'Invalid JSON'); }
    need(b && typeof b === 'object' && !Array.isArray(b), 'Invalid JSON');
    return b;
  }
  const json = (res, code, data) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  async function file(res, path) {
    const rel = VENDOR[path] || (path.startsWith('/shared/') ? path.slice(1) : join('public', path));
    const full = join(ROOT, rel), type = TYPES[extname(full)];
    const ok = VENDOR[path] || ['public', 'shared'].some(d => full.startsWith(join(ROOT, d) + sep));
    const data = ok && type ? await readFile(full).catch(() => null) : null;
    if (!data && extname(path)) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': `${data ? type : 'text/html'}; charset=utf-8`, 'Cache-Control': data && type === 'font/woff2' ? 'public, max-age=31536000' : 'no-cache' });
    res.end(data || await readFile(join(ROOT, 'public/index.html')));
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const url = new URL(req.url, 'http://x');
      if (!url.pathname.startsWith('/api/')) return await file(res, decodeURIComponent(url.pathname));
      if (db.shared) await db.sync();
      await closeEnded();
      const sid = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie || '')?.[1] || '';
      const user = (sid && db.get('SELECT u.id, u.name, u.email FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.hash = ? AND s.expires > ?', sha(sid), Date.now())) || null;

      const live = /^\/api\/events\/(\d+)\/stream$/.exec(url.pathname);
      if (live && req.method === 'GET') {
        need(user, 'Please sign in', 401);
        const id = Number(live[1]);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        res.write(': ok\n\n');
        if (!streams.has(id)) streams.set(id, new Set());
        streams.get(id).add(res);
        const beat = setInterval(() => res.write(': beat\n\n'), 25_000);
        req.on('close', () => { clearInterval(beat); streams.get(id).delete(res); });
        return;
      }
      for (const r of routes) {
        const m = r.method === req.method && r.re.exec(url.pathname);
        if (!m) continue;
        need(r.open || user, 'Please sign in', 401);
        const ctx = { req, res, url, user, sid, ip: ipOf(req), p: m.groups || {} };
        if (req.method === 'GET') return json(res, 200, r.fn(ctx));
        ctx.body = await readBody(req, url.pathname.endsWith('/import') ? 3_000_000 : undefined);
        const { changed: id, ...out } = await (r.own ? r.fn(ctx) : save(() => r.fn(ctx)));
        if (id) { changed(id); await settle(id); }
        return json(res, 200, out);
      }
      need(false, 'Not found', 404);
    } catch (e) {
      const known = e instanceof Fail;
      if (!known && !(e instanceof URIError)) console.error(e);
      if (res.headersSent) return res.end();
      json(res, known ? e.code : 500, { error: known ? e.message : 'Something went wrong. Please try again.', ...(e.extra || {}) });
    }
  });
  // Shifts end and gaps turn urgent just by time passing, so while the server runs it looks once a minute.
  server.tick = async () => {
    if (db.shared) await db.sync();
    await closeEnded();
    for (const { id } of db.all("SELECT id FROM events WHERE fill_mode = 'auto' AND end > ?", Date.now())) await settle(id);
  };
  let ticker = null;
  server.on('listening', () => { ticker = setInterval(() => server.tick().catch(e => console.error('automatic filling', e)), 60_000); ticker.unref(); });
  server.on('close', () => clearInterval(ticker));
  return server;
}

/** PUBLIC_URL, or this computer's address on the local network when the app accepts other devices. */
export function reachable(host, port) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const ip = host === '0.0.0.0' && Object.values(networkInterfaces()).flat().find(x => x.family === 'IPv4' && !x.internal)?.address;
  return ip ? `http://${ip}:${port}` : '';
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const port = Number(process.env.PORT) || 3000, host = process.env.HOST || '127.0.0.1';
  createApp(openDb(process.env.DB || join(ROOT, 'data/app.db')), { publicUrl: reachable(host, port) })
    .listen(port, host, () => console.log(`Running at http://localhost:${port}`));
}
