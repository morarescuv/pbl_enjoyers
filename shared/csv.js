// Reads a volunteer list exported from a form or spreadsheet.
import { aboutWhen } from './when.js';

/** UTF-8 when valid, otherwise the Central European encoding Excel often uses. */
export function decode(buffer) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { return new TextDecoder('windows-1250').decode(buffer); }
}

/** Returns [{ line, cells }], where line is the row number a spreadsheet would show. */
export function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  const first = text.split(/\r?\n/, 1)[0].replace(/"[^"]*"/g, '');
  const sep = [',', ';', '\t'].reduce((a, b) => (first.split(b).length > first.split(a).length ? b : a));
  const rows = [];
  let cells = [], cell = '', quoted = false;
  const endCell = () => { cells.push(cell.trim()); cell = ''; };
  const endRow = () => { endCell(); rows.push(cells); cells = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
    } else if (c === '"' && !cell.trim()) { quoted = true; cell = ''; }
    else if (c === sep) endCell();
    else if (c === '\n') endRow();
    else if (c !== '\r') cell += c;
  }
  if (quoted) throw new Error('This file has an unclosed quotation mark, so it cannot be read safely');
  if (cell || cells.length) endRow();
  return rows.map((r, i) => ({ line: i + 1, cells: r })).filter(r => r.cells.some(Boolean));
}

export const plain = s => String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export const FIELDS = { name: 'Full name', first: 'First name', last: 'Last name', email: 'Email', phone: 'Phone', post: 'Preferred post', availability: 'Availability', notes: 'Notes' };
/** A list can be imported once it is known which columns hold the name and the email. */
export const complete = fields => fields.includes('email') && ['name', 'first', 'last'].some(f => fields.includes(f));

const isEmail = c => /\S+\s*(?:@|\(at\)|\[at\])\s*\S+/i.test(c);
const isPhone = c => /^[+\d][\d\s().\/-]{5,}$/.test(c) && c.replace(/\D/g, '').length >= 7 && !/^\d{1,4}[./-]\d{1,2}[./-]\d{2,4}/.test(c);
// Rules for a column: what its name says, and what its cells look like. Each gives points and the best match wins, so
// "Contact" with addresses in it is the email, and a question nobody foresaw is found by the answers below it.
const RULES = [
  ['', 9, /timestamp|marca temporala|marcaj de timp|отметка времени|username|user name|event name|nume eveniment/],
  ['name', 6, /full name|nume complet|numele complet|nume si prenume|numele si prenumele|prenume si nume|first and last name|name and surname|фио|имя и фамилия|фамилия и имя|фамилия имя|имя фамилия/],
  ['first', 5, /first name|given name|\bprenume/], ['last', 5, /last name|surname|family name|nume de familie|numele de familie|фамилия/],
  ['name', 3, /\bname\b|\bnume|имя|te numesti|te cheama|зовут/],
  ['email', 4, /e ?mail|почт|мейл|имеил/], ['phone', 4, /phone|telefon|mobil|\btel\b|whatsapp|viber|телефон|мобильн/],
  ['availability', 5, /availab|disponib|доступн/],
  ['availability', 4, /when .*(free|help|come|can|volunteer)|(cand|ce zile|ce ore|ce interval).*(pot|esti|ajut|veni|liber)|когда|в какие (дни|часы)|time slot|interval orar|свободное время/],
  ['post', 3, /\bpost|\brol|role\b|position|\btask|responsabilit|activitate|роль|должность|задач/],
  ['notes', 3, /note|observ|comment|coment|anything else|altceva|примеч|коммент|пожелан/],
];
const CELLS = [['email', isEmail, 5], ['phone', isPhone, 3], ['availability', aboutWhen, 3]];

/** Guesses a field for each column, from its name and, when `rows` are given, its cells. Only notes may be used by several. */
export function guessFields(headers, rows = []) {
  const heads = headers.map(h => plain(h)), scores = [];
  heads.forEach((h, i) => {
    const points = {};
    for (const [f, n, re] of RULES) if (re.test(h)) points[f] = Math.max(points[f] || 0, n);
    if (points['']) return;
    const cells = rows.slice(0, 200).map(r => r.cells[i]).filter(Boolean);
    for (const [f, is, n] of cells.length ? CELLS : []) {
      const share = cells.filter(is).length / cells.length;
      if (share >= 0.5) points[f] = (points[f] || 0) + n; else if (share < 0.1 && cells.length >= 5 && f !== 'availability' && points[f]) points[f] -= 2;
    }
    for (const [f, n] of Object.entries(points)) scores.push({ i, f, n });
  });
  const out = headers.map(() => '');
  for (const { i, f } of scores.sort((a, b) => b.n - a.n || a.i - b.i)) if (!out[i] && (f === 'notes' || !out.includes(f))) out[i] = f;
  // "Nume" next to "Prenume", or "Имя" next to "Фамилия": the plain word is the other half of the name.
  const name = out.indexOf('name');
  if (name >= 0 && out.includes('first') && !out.includes('last')) out[name] = 'last';
  else if (name >= 0 && out.includes('last') && !out.includes('first')) out[name] = 'first';
  return out;
}

/** A file without a row of column names starts with a person: their details must not be taken for names of columns. */
export const looksLikePerson = headers => headers.some(h => isEmail(h) || isPhone(h));

export function toPeople(headers, rows, fields) {
  return rows.map(({ line, cells }) => {
    const get = f => cells[fields.indexOf(f)] || '';
    const notes = fields.map((f, i) => (f === 'notes' && cells[i] ? (/note|observ|comment|coment|примеч|коммент/.test(plain(headers[i])) ? cells[i] : `${headers[i]}: ${cells[i]}`) : '')).filter(Boolean).join('\n');
    return { line, name: get('name') || [get('first'), get('last')].filter(Boolean).join(' '), email: get('email'), phone: get('phone'), post: get('post'), availability: get('availability'), notes };
  });
}
