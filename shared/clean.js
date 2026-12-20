// Cleans an imported list before anyone is added: the same person twice becomes one, and what looks wrong is shown
// with a suggestion. Rules only, so names, emails and phone numbers never leave the app. Nothing doubtful is changed
// without the organizer: they decide, and their decisions come back as `fixes`.
import { plain } from './csv.js';

const valid = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const KNOWN = ['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'icloud.com', 'mail.ru', 'yandex.ru', 'inbox.ru', 'list.ru', 'rambler.ru', 'yahoo.ro', 'proton.me', 'protonmail.com', 'live.com'];
// Real addresses that are one letter away from a known one.
const REAL = new Set([...KNOWN, 'mail.com', 'email.com', 'ymail.com', 'gmx.com', 'yandex.com', 'mail.md', 'bk.ru', 'me.com', 'msn.com', 'yahoo.de', 'yahoo.fr', 'yahoo.es', 'yahoo.it', 'yahoo.co.uk', 'hotmail.co.uk', 'hotmail.fr', 'hotmail.it', 'outlook.de', 'outlook.fr', 'live.ru']);

/** Is `a` one slip away from `b`: a letter missing, extra or wrong, or two swapped? */
function slip(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const x = a.slice(i), y = b.slice(i);
  return x.slice(1) === y.slice(1) || x.slice(1) === y || x === y.slice(1) || (x.length > 1 && x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
}
/** A better spelling of an email address, or '' when there is nothing to suggest. */
export function suggestEmail(raw) {
  const was = String(raw ?? '').trim().toLowerCase();
  let s = was.replace(/^mailto:/, '').replace(/\s*(?:\(at\)|\[at\]|\{at\})\s*/g, '@').replace(/\s*(?:\(dot\)|\[dot\])\s*/g, '.').replace(/\s+/g, '').replace(/^[<("']+|[>)"';:,.]+$/g, '').replace(/@+/g, '@');
  const at = s.lastIndexOf('@');
  if (at < 1) return '';
  let host = s.slice(at + 1).replace(/,/g, '.').replace(/\.{2,}/g, '.').replace(/^\./, '');
  if (!REAL.has(host)) host = KNOWN.find(k => k.split('.')[0] === host) || KNOWN.find(k => k.length > 7 && slip(host, k)) || host;
  s = `${s.slice(0, at)}@${host}`;
  return valid(s) && s !== was ? s : '';
}

/** The digits that tell phones apart: without a country code or leading zeros, when there are enough. '' when too short. */
export function phoneKey(phone) {
  const d = String(phone ?? '').replace(/\D/g, '');
  return d.length < 7 ? '' : d.slice(-8);
}
/** The same person's name, written differently: other order, no accents, or a part left out ("Ana Pop", "POP ANA MARIA"). `loose`: one word is enough. */
export function sameName(a, b, loose = false) {
  const [x, y] = [a, b].map(n => new Set(plain(n).split(' ').filter(Boolean)));
  const [few, many] = x.size <= y.size ? [x, y] : [y, x];
  return few.size > 0 && [...few].every(w => many.has(w)) && (loose || few.size > 1 || many.size === 1);
}

/**
 * rows: [{ line, name, email, phone, post, availability, notes }]. fixes: { emails: { line: address }, same: ['2-5'] }.
 * Returns the rows with one left per person, which rows were merged into which, and what to check: kind 'email'
 * (with a `fix`), 'same' (two rows that may be one person, with a `pair`), or 'clash' (one email, two names).
 * An item the organizer has already decided on comes back with `done`.
 */
export function cleanRows(rows, fixes = {}) {
  const emails = fixes.emails || {}, same = new Set(fixes.same || []), check = [], merged = [];
  const list = rows.map(r => {
    const email = String(r?.email ?? '').trim().toLowerCase(), line = Number(r?.line) || 0, fix = suggestEmail(email), taken = emails[line];
    if (fix) check.push({ kind: 'email', line, name: String(r?.name ?? ''), was: email, fix, broken: !valid(email), done: taken === fix });
    return { ...r, line, email: fix && taken === fix ? fix : email };
  });
  // One group per person. A row can connect two groups: the same email as one, the same phone as the other.
  const parent = list.map((_, i) => i), root = i => (parent[i] === i ? i : (parent[i] = root(parent[i]))), join = (i, j) => { parent[root(i)] = root(j); };
  const byEmail = new Map(), byPhone = new Map(), asked = [];
  list.forEach((r, i) => {
    for (const [map, key, kind] of [[byEmail, valid(r.email) && r.email, 'email'], [byPhone, phoneKey(r.phone), 'phone']]) {
      if (!key) continue;
      for (const j of map.get(key) || []) {
        const pair = `${list[j].line}-${r.line}`;
        if (sameName(list[j].name, r.name, kind === 'email')) join(j, i);
        else if (kind === 'phone' && list[j].email !== r.email) { asked.push({ i: j, j: i, pair }); if (same.has(pair)) join(j, i); }
      }
      map.set(key, [...(map.get(key) || []), i]);
    }
  });
  const seen = new Set();
  for (const { i, j, pair } of asked) {
    // Settled by another row, or already asked about the same two people.
    const two = [root(i), root(j)].sort().join();
    if (!same.has(pair) && (root(i) === root(j) || seen.has(two))) continue;
    seen.add(two);
    check.push({ kind: 'same', line: list[j].line, name: String(list[j].name ?? ''), other: { line: list[i].line, name: String(list[i].name ?? '') }, pair, done: same.has(pair) });
  }
  // The last row of a person is the newest answer. What it leaves empty comes from the earlier ones; other contact details go to the notes.
  const people = new Map();
  list.forEach((r, i) => people.set(root(i), [...(people.get(root(i)) || []), r]));
  const out = [];
  for (const all of people.values()) {
    const last = all.at(-1), newest = f => all.findLast(r => String(r[f] ?? '').trim())?.[f] ?? '';
    if (all.length === 1) { out.push(last); continue; }
    const email = all.findLast(r => valid(r.email))?.email ?? last.email, phone = newest('phone');
    const others = [...new Set(all.map(r => r.email).filter(e => e && e !== email && valid(e)))], phones = [...new Map(all.filter(r => String(r.phone ?? '').trim()).map(r => [phoneKey(r.phone) || r.phone, r.phone])).values()].filter(p => (phoneKey(p) || p) !== (phoneKey(phone) || phone));
    const notes = [...new Set(all.map(r => String(r.notes ?? '').trim()).filter(Boolean)), others.length && `Other email: ${others.join(', ')}`, phones.length && `Other phone: ${phones.join(', ')}`].filter(Boolean).join('\n');
    out.push({ ...last, email, phone, post: newest('post'), availability: newest('availability'), notes });
    for (const r of all.slice(0, -1)) merged.push({ line: r.line, into: last.line, name: String(last.name ?? '') });
  }
  out.sort((a, b) => a.line - b.line);
  const last = new Map();
  for (const r of out) { const before = valid(r.email) && last.get(r.email); if (before) check.push({ kind: 'clash', line: r.line, name: String(r.name ?? ''), other: { line: before.line, name: String(before.name ?? '') }, email: r.email }); last.set(r.email, r); }
  return { rows: out, merged: merged.sort((a, b) => a.line - b.line), check: check.sort((a, b) => Number(a.kind !== 'email') - Number(b.kind !== 'email') || a.line - b.line) };
}
