// The same app on an online database (Turso), for hosts such as Vercel that keep no files.
//
// Every running copy works on its own in-memory SQLite database and is brought up to date before each request.
// A change is first rehearsed on that copy, then saved online in one transaction under the next version number.
// When another copy saved first, that number is taken, nothing is stored, and the change is checked again on the
// new data. So the planning rules hold across copies, for example when two people take the last spot at once.
import { openDb, COLUMNS } from './db.js';

const KEEP = 300; // changes kept online for other copies to catch up; older copies load everything again
const TABLES = ['users', 'sessions', 'events', 'posts', 'shifts', 'people', 'assignments', 'activity', 'contributions', 'profiles', 'incidents', 'fill_rejections', 'availability_cache'];
const OWN = {
  _changes: 'CREATE TABLE _changes (version INTEGER PRIMARY KEY, at INTEGER NOT NULL, statements TEXT NOT NULL)',
  _limits: 'CREATE TABLE _limits (key TEXT PRIMARY KEY, n INTEGER NOT NULL, until INTEGER NOT NULL)',
};
// The local copy removes what belongs to a deleted row by itself. Online this does not depend on a server setting.
const TIDY = [
  'DELETE FROM posts WHERE event_id NOT IN (SELECT id FROM events)',
  'DELETE FROM shifts WHERE post_id NOT IN (SELECT id FROM posts)',
  'DELETE FROM people WHERE event_id NOT IN (SELECT id FROM events)',
  'DELETE FROM assignments WHERE shift_id NOT IN (SELECT id FROM shifts) OR person_id NOT IN (SELECT id FROM people)',
  'UPDATE people SET preferred_post_id = NULL WHERE preferred_post_id NOT IN (SELECT id FROM posts)',
  'DELETE FROM sessions WHERE user_id NOT IN (SELECT id FROM users)',
  'DELETE FROM incidents WHERE event_id NOT IN (SELECT id FROM events)',
  'DELETE FROM fill_rejections WHERE event_id NOT IN (SELECT id FROM events)',
  'UPDATE incidents SET post_id = NULL WHERE post_id NOT IN (SELECT id FROM posts)',
  'UPDATE incidents SET person_id = NULL WHERE person_id NOT IN (SELECT id FROM people)',
];
const big = v => (Number.isSafeInteger(v) ? BigInt(v) : v);
const taken = e => /_changes\.version|SQLITE_BUSY|database is locked/.test(`${e?.code} ${e?.message}`);

export async function openShared(client) {
  let local, version = 0;

  /** Creates what is missing online: everything the first time, new tables and columns after an update. */
  async function prepare() {
    const blank = openDb(':memory:');
    const want = [...blank.all("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type = 'table' DESC, rowid"), ...Object.entries(OWN).map(([name, sql]) => ({ name, sql }))];
    const have = new Set((await client.execute('SELECT name FROM sqlite_master')).rows.map(r => r.name));
    const todo = want.filter(x => !have.has(x.name)).map(x => x.sql);
    const old = TABLES.filter(t => have.has(t));
    if (old.length) (await client.batch(old.map(t => `SELECT * FROM ${t} LIMIT 0`), 'read')).forEach((r, i) => {
      for (const [t, c, type] of COLUMNS) if (t === old[i] && !r.columns.includes(c)) todo.unshift(`ALTER TABLE ${t} ADD COLUMN ${c} ${type}`);
    });
    blank.close();
    if (!have.has('_changes')) todo.push("INSERT INTO _changes VALUES (1, 0, '[]')");
    if (todo.length) await client.batch(todo, 'write');
  }

  async function load() {
    const got = await client.batch([...TABLES.map(t => `SELECT * FROM ${t}`), 'SELECT max(version) AS v FROM _changes'], 'read');
    const next = openDb(':memory:');
    next.fill(TABLES.map((t, i) => [t, got[i].columns, got[i].rows]));
    local?.close();
    local = next; version = Number(got.at(-1).rows[0].v);
  }

  function apply(v, statements) {
    if (v !== version + 1) return;
    local.tx(() => { for (const [sql, args] of statements) local.run(sql, ...args); });
    version = v;
  }

  async function sync() {
    const { rows } = await client.execute({ sql: 'SELECT version, statements FROM _changes WHERE version > ? ORDER BY version', args: [BigInt(version)] });
    if (rows.length && Number(rows[0].version) > version + 1) return load();
    for (const r of rows) apply(Number(r.version), JSON.parse(r.statements));
  }

  /** Runs `fn` on the current data and saves what it changed. `check` runs once, also when `fn` fails, before anything is saved. */
  async function write(fn, check) {
    for (let i = 0; i < 12; i++) {
      if (i) { await new Promise(r => setTimeout(r, Math.random() * 40 * i)); await sync(); }
      const at = version, { out, error, statements } = local.rehearse(fn);
      if (!i) await check?.();
      if (error) throw error;
      if (!statements.length) return out;
      const v = at + 1;
      try {
        await client.batch([
          { sql: 'INSERT INTO _changes VALUES (?,?,?)', args: [BigInt(v), BigInt(Date.now()), JSON.stringify(statements)] },
          ...statements.map(([sql, args]) => ({ sql, args: args.map(big) })),
          ...(statements.some(([sql]) => /^\s*DELETE/i.test(sql)) ? TIDY : []),
          { sql: 'DELETE FROM _changes WHERE version <= ?', args: [BigInt(v - KEEP)] },
        ], 'write');
      } catch (e) { if (taken(e)) continue; throw e; }
      apply(v, statements);
      return out;
    }
    throw new Error('The database is too busy');
  }

  /** Counts one attempt for all running copies together and returns the total. */
  async function hit(key, ms) {
    const now = BigInt(Date.now());
    const r = await client.batch([
      { sql: 'DELETE FROM _limits WHERE until < ?', args: [now] },
      { sql: 'INSERT INTO _limits VALUES (?, 1, ?) ON CONFLICT (key) DO UPDATE SET n = n + 1 RETURNING n', args: [key, now + BigInt(ms)] },
    ], 'write');
    return Number(r[1].rows[0].n);
  }
  const forget = key => client.execute({ sql: 'DELETE FROM _limits WHERE key = ?', args: [key] });

  // Two copies may start on an empty database together; the slower one finds everything in place.
  await prepare().catch(() => prepare());
  await load();
  const same = ['get', 'all', 'run', 'insert', 'state', 'record', 'verified', 'allVerified', 'log'];
  return {
    ...Object.fromEntries(same.map(k => [k, (...a) => local[k](...a)])),
    shared: true, sync, write, hit, forget, version: () => version, close: () => { local.close(); client.close(); },
  };
}
