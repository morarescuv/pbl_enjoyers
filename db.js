import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { GRACE, dueAt } from './shared/rules.js';
import { verified } from './shared/rewards.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, pass TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, location TEXT NOT NULL DEFAULT '',
  start INTEGER NOT NULL, end INTEGER NOT NULL, slug TEXT NOT NULL UNIQUE, apply_open INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS shifts (
  id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  start INTEGER NOT NULL, end INTEGER NOT NULL, needed INTEGER NOT NULL
);
-- A volunteer's participation in one event. The same email in another event is
-- the same human, which is how double bookings across events are caught.
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('pending','approved','declined')),
  preferred_post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL,
  avail_start INTEGER, avail_end INTEGER, notes TEXT NOT NULL DEFAULT '',
  token TEXT NOT NULL UNIQUE, created INTEGER NOT NULL,
  UNIQUE (event_id, email)
);
CREATE TABLE IF NOT EXISTS assignments (
  id INTEGER PRIMARY KEY, shift_id INTEGER NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  checked_in_at INTEGER, checked_out_at INTEGER, no_show INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  UNIQUE (shift_id, person_id)
);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL, post_id INTEGER, at INTEGER NOT NULL,
  actor TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL
);
-- Verified shifts, the only source of XP and badges (shared/rewards.js). They name the event and post
-- themselves, so volunteers keep what they earned when an organizer later deletes a shift or an event.
CREATE TABLE IF NOT EXISTS contributions (
  key TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, event_key TEXT NOT NULL, event_name TEXT NOT NULL, event_end INTEGER NOT NULL,
  shift_key TEXT NOT NULL, post TEXT NOT NULL, start INTEGER NOT NULL, ms INTEGER NOT NULL, on_time INTEGER NOT NULL, team INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS contributions_email ON contributions(email);
-- Problems on site that an organizer has to solve, reported by a volunteer or an organizer.
-- status: open (nobody yet), handling (an organizer is on it), solved.
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL, kind TEXT NOT NULL, text TEXT NOT NULL, urgent INTEGER NOT NULL DEFAULT 0,
  person_id INTEGER REFERENCES people(id) ON DELETE SET NULL, reporter TEXT NOT NULL, at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','handling','solved')), handler TEXT NOT NULL DEFAULT '', solved_at INTEGER, solution TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS incidents_event ON incidents(event_id, status);
-- Plans an organizer rejected and volunteers who said no to a spot, so automatic filling never offers them again.
CREATE TABLE IF NOT EXISTS fill_rejections (
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE, sig TEXT NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (event_id, sig)
);
-- What the model understood of an availability text, per event window (the fingerprint), so each text is read once.
-- See availability.js. Holds only the text and the answer, never who wrote it.
CREATE TABLE IF NOT EXISTS availability_cache (
  fp TEXT NOT NULL, key TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (fp, key)
);
CREATE TABLE IF NOT EXISTS profiles (email TEXT PRIMARY KEY, ranked INTEGER NOT NULL DEFAULT 1, showcase TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS activity_event ON activity(event_id, id);
CREATE INDEX IF NOT EXISTS assignments_person ON assignments(person_id);
CREATE INDEX IF NOT EXISTS shifts_post ON shifts(post_id);
-- The audit trail is append-only, enforced by the database itself.
CREATE TRIGGER IF NOT EXISTS activity_no_update BEFORE UPDATE ON activity BEGIN SELECT RAISE(ABORT, 'activity is append-only'); END;
CREATE TRIGGER IF NOT EXISTS activity_no_delete BEFORE DELETE ON activity BEGIN SELECT RAISE(ABORT, 'activity is append-only'); END;
`;

// Columns added after the first version, so older databases keep working.
export const COLUMNS = [
  ['people', 'avail_text', "TEXT NOT NULL DEFAULT ''"],
  ['people', 'pass', "TEXT NOT NULL DEFAULT ''"],               // volunteer password hash, empty = link only
  ['events', 'info', "TEXT NOT NULL DEFAULT ''"],                // what volunteers should know
  ['events', 'self_signup', 'INTEGER NOT NULL DEFAULT 1'],       // may volunteers choose their own shifts
  ['assignments', 'wants_cover', 'INTEGER NOT NULL DEFAULT 0'],  // asked for a replacement, still responsible
  ['assignments', 'urgent_at', 'INTEGER'],                       // something came up: the spot opened at this time and everyone was alerted
  ['assignments', 'urgent_reason', "TEXT NOT NULL DEFAULT ''"],    // what happened, for the organizers only
  ['assignments', 'urgent_by', "TEXT NOT NULL DEFAULT ''"],        // who raised it: the volunteer, or the organizer they called
  ['assignments', 'rating', 'INTEGER'],                          // 1 to 5 stars from an organizer, once the shift is done
  ['contributions', 'rating', 'INTEGER'],
  ['events', 'meet', "TEXT NOT NULL DEFAULT ''"], ['events', 'contact', "TEXT NOT NULL DEFAULT ''"],
  ['events', 'contact_phone', "TEXT NOT NULL DEFAULT ''"], ['events', 'bring', "TEXT NOT NULL DEFAULT ''"],
  ['events', 'fill_mode', "TEXT NOT NULL DEFAULT 'off'"],        // automatic filling: off, suggest, auto (see shared/planner.js)
  ['assignments', 'placed_by', "TEXT NOT NULL DEFAULT ''"],       // 'auto' or 'suggested' when the planner put them there
  ['assignments', 'ack', 'INTEGER NOT NULL DEFAULT 1'],           // 0 until a volunteer placed by the planner says they will come
  ['assignments', 'auto_out', 'INTEGER NOT NULL DEFAULT 0'],      // 1 when the app checked them out at the end of the shift
  ['events', 'door', "TEXT NOT NULL DEFAULT ''"],                // the secret in the check-in code on display; empty until it is first shown
  ['assignments', 'moved_from', 'INTEGER'],                       // the shift a swap moved them from
  // Availability read from what they wrote: a JSON list of [start, end], and how sure it is (see availability.js):
  // ok, assumed, needs_review, or confirmed once the volunteer checked it. avail_start/avail_end keep the whole span.
  ['people', 'avail_slots', "TEXT NOT NULL DEFAULT ''"],
  ['people', 'avail_status', "TEXT NOT NULL DEFAULT ''"],
  ['people', 'avail_note', "TEXT NOT NULL DEFAULT ''"],
  ['people', 'import_batch', "TEXT NOT NULL DEFAULT ''"],        // the import that added them, so it can be undone
  ['events', 'ai_notes', "TEXT NOT NULL DEFAULT ''"],            // what the organizers tell the AI that reads availability
  ['people', 'confirmed_at', 'INTEGER'],                         // an imported volunteer checked their details and agreed to their use
];

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  const firstRewards = !raw.prepare("SELECT 1 FROM sqlite_master WHERE name = 'contributions'").get();
  raw.exec(SCHEMA);
  for (const [table, column, type] of COLUMNS) if (!raw.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)) raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  const cache = new Map();
  const st = sql => cache.get(sql) || (cache.set(sql, raw.prepare(sql)), cache.get(sql));
  let noted = null; // while rehearsing: the statements that changed something
  const note = (sql, a) => { noted?.push([sql, a]); };
  const db = {
    get: (sql, ...a) => st(sql).get(...a),
    all: (sql, ...a) => st(sql).all(...a),
    run: (sql, ...a) => { const r = st(sql).run(...a); note(sql, a); return r; },
    insert: (sql, ...a) => Number(db.run(sql, ...a).lastInsertRowid),
    tx(fn) {
      raw.exec('BEGIN IMMEDIATE');
      try { const r = fn(); raw.exec('COMMIT'); return r; }
      catch (e) { raw.exec('ROLLBACK'); throw e; }
    },
    /** Runs `fn`, undoes it again and tells which statements it used (see cloud.js). */
    rehearse(fn) {
      raw.exec('BEGIN IMMEDIATE');
      noted = [];
      try { return { out: fn(), statements: noted }; }
      catch (error) { return { error, statements: [] }; }
      finally { noted = null; raw.exec('ROLLBACK'); }
    },
    /** Fills an empty database with [table, columns, rows]. */
    fill(tables) {
      raw.exec('PRAGMA foreign_keys = OFF; BEGIN');
      for (const [t, cols, rows] of tables) {
        const add = raw.prepare(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
        for (const r of rows) add.run(...cols.map((_, i) => r[i]));
      }
      raw.exec('COMMIT; PRAGMA foreign_keys = ON');
    },
    close: () => raw.close(),
  };

  /** Everything about one event, in the shape shared/rules.js expects. */
  db.state = eventId => {
    const e = db.get('SELECT * FROM events WHERE id = ?', eventId);
    if (!e) return null;
    const posts = db.all('SELECT id, name, location, notes FROM posts WHERE event_id = ? ORDER BY name COLLATE NOCASE', eventId);
    const shifts = db.all(`SELECT s.id, s.post_id AS postId, s.start, s.end, s.needed FROM shifts s
      JOIN posts p ON p.id = s.post_id WHERE p.event_id = ? ORDER BY s.start, s.id`, eventId);
    const people = db.all(`SELECT id, name, email, phone, status, preferred_post_id AS preferredPostId,
      avail_start AS availStart, avail_end AS availEnd, avail_text AS availText, avail_slots AS availSlots, avail_status AS availStatus, avail_note AS availNote,
      import_batch AS importBatch, confirmed_at AS confirmedAt, notes, token, created, pass <> '' AS hasLogin
      FROM people WHERE event_id = ? ORDER BY name COLLATE NOCASE`, eventId);
    for (const p of people) p.availSlots = p.availSlots ? JSON.parse(p.availSlots).map(([start, end]) => ({ start, end })) : [];
    const assignments = db.all(`SELECT a.id, a.shift_id AS shiftId, a.person_id AS personId,
      a.checked_in_at AS checkedInAt, a.checked_out_at AS checkedOutAt, a.no_show AS noShow, a.created, a.wants_cover AS wantsCover, a.rating,
      a.urgent_at AS urgentAt, a.urgent_reason AS urgentReason, a.urgent_by AS urgentBy,
      a.placed_by AS placedBy, a.ack, a.moved_from AS movedFrom, a.auto_out AS autoOut
      FROM assignments a JOIN people p ON p.id = a.person_id WHERE p.event_id = ? ORDER BY a.id`, eventId);
    const busy = db.all(`SELECT me.id AS personId, s.start, s.end, po.name || ' (' || e.name || ')' AS label
      FROM people me JOIN people other ON other.email = me.email AND other.event_id <> me.event_id
      JOIN assignments a ON a.person_id = other.id AND a.no_show = 0 AND a.checked_out_at IS NULL
      JOIN shifts s ON s.id = a.shift_id JOIN posts po ON po.id = s.post_id JOIN events e ON e.id = po.event_id
      WHERE me.event_id = ? AND s.end > ? AND s.start < ?`, eventId, e.start, e.end);
    for (const p of people) p.busy = busy.filter(b => b.personId === p.id).map(({ start, end, label }) => ({ start, end, label }));
    return {
      event: { id: e.id, name: e.name, location: e.location, start: e.start, end: e.end, slug: e.slug, door: e.door, applyOpen: !!e.apply_open, selfSignup: !!e.self_signup, fillMode: e.fill_mode, aiNotes: e.ai_notes, info: e.info, meet: e.meet, contact: e.contact, contactPhone: e.contact_phone, bring: e.bring },
      posts, shifts, people,
      assignments: assignments.map(a => ({ ...a, noShow: !!a.noShow, wantsCover: !!a.wantsCover, ack: !!a.ack })),
      fillRejections: db.all('SELECT sig FROM fill_rejections WHERE event_id = ?', eventId).map(r => r.sig),
      // What automatic filling did lately, for the organizers to see.
      autoNews: db.all("SELECT id, at, text FROM activity WHERE event_id = ? AND kind = 'auto' AND at > ? ORDER BY id DESC LIMIT 20", eventId, Date.now() - 12 * 3600_000),
      incidents: db.all(`SELECT id, post_id AS postId, kind, text, urgent, person_id AS personId, reporter, at, status, handler, solved_at AS solvedAt, solution
        FROM incidents WHERE event_id = ? ORDER BY at DESC`, eventId).map(i => ({ ...i, urgent: !!i.urgent })),
    };
  };

  /** Brings the verified-shift record of one assignment in line with its attendance. */
  db.record = assignmentId => {
    const a = db.get(`SELECT a.id, a.created, a.checked_in_at AS checkedInAt, a.checked_out_at AS checkedOutAt, a.no_show AS noShow, a.rating,
      s.id AS shiftId, s.start, s.end, s.needed, p.email, p.name, po.name AS post, e.slug, e.name AS event, e.end AS eventEnd
      FROM assignments a JOIN shifts s ON s.id = a.shift_id JOIN posts po ON po.id = s.post_id JOIN events e ON e.id = po.event_id JOIN people p ON p.id = a.person_id WHERE a.id = ?`, assignmentId);
    const key = `${a.id}-${a.created}`, shiftKey = `${a.slug}-${a.shiftId}`, ms = verified(a, a);
    if (ms) db.run(`INSERT OR REPLACE INTO contributions (key, email, name, event_key, event_name, event_end, shift_key, post, start, ms, on_time, at, rating) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      key, a.email, a.name, a.slug, a.event, a.eventEnd, shiftKey, a.post, a.start, ms, a.checkedInAt <= dueAt(a, a) + GRACE ? 1 : 0, a.checkedOutAt, a.rating);
    else db.run('DELETE FROM contributions WHERE key = ?', key);
    // The team challenge: every spot of a shift for two or more was filled by someone who came.
    const came = db.get('SELECT count(*) AS n FROM assignments WHERE shift_id = ? AND checked_in_at IS NOT NULL AND no_show = 0', a.shiftId).n;
    db.run('UPDATE contributions SET team = ? WHERE shift_key = ?', a.needed > 1 && came >= a.needed ? 1 : 0, shiftKey);
  };
  // An event that still exists may have been renamed or extended since.
  const VERIFIED = `SELECT c.email, c.name, c.event_key AS eventKey, coalesce(e.name, c.event_name) AS eventName, coalesce(e.end, c.event_end) AS eventEnd,
    c.post, c.start, c.ms, c.on_time AS onTime, c.team, c.at, c.rating FROM contributions c LEFT JOIN events e ON e.slug = c.event_key`;
  db.verified = email => db.all(`${VERIFIED} WHERE c.email = ?`, email);
  db.allVerified = () => db.all(`${VERIFIED} ORDER BY c.at`);
  if (firstRewards) db.tx(() => { for (const a of db.all('SELECT id FROM assignments WHERE checked_out_at IS NOT NULL')) db.record(a.id); });

  db.log = (eventId, actor, kind, text, postId = null) =>
    db.run('INSERT INTO activity (event_id, post_id, at, actor, kind, text) VALUES (?,?,?,?,?,?)', eventId, postId, Date.now(), actor, kind, text);
  return db;
}
