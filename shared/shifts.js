// Reads a list of shifts from a spreadsheet: a day, hours, a post and how many people, in Romanian, English or Russian.
// Times are in the time zone of whoever runs this, so the browser does it, as it does for the shift form.
import { plain } from './csv.js';
import { readWhen } from './when.js';

export const SHIFT_FIELDS = { day: 'Day', start: 'Start', end: 'End', hours: 'Hours (from and to)', post: 'Post', min: 'Minimum', max: 'Maximum' };
export const shiftsComplete = f => f.includes('post') && (f.includes('hours') || (f.includes('start') && f.includes('end')));

const RULES = [
  ['', /^(id|nr|no|nr crt|cod|code|код|№)$/],
  ['max', /\bmax|макс/], ['min', /\bmin\b|\bminim|мин$|миним|needed|required|necesar|people|persoane|oameni|volunt|\bnumar|человек|людей|количество/],
  ['hours', /interval|\bhours\b|\borar\b|\bore\b|\btime slot|часы|время работы/],
  ['start', /\bstart|\bincep|\bfrom\b|\bde la\b|начал/], ['end', /\bend|\bsfarsit|\bfinal|\buntil\b|\bpana\b|\bto\b|конец|окончан/],
  ['day', /\bday\b|\bdate\b|\bdata\b|\bzi(ua)?\b|день|дата/],
  ['post', /\bpost|\brol|\brole\b|position|\btask|\bloc(atie)?\b|activitate|пост|роль|должность|место/],
];
/** Which column is which, from the names. Each field is used once. */
export function guessShiftFields(headers) {
  const out = [];
  for (const h of headers.map(plain)) { const f = h && RULES.find(([, re]) => re.test(h))?.[0]; out.push(f && !out.includes(f) ? f : ''); }
  return out;
}

const pad = n => String(n).padStart(2, '0');
const keyOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** Every day the event touches, as YYYY-MM-DD. */
export function daysOf(event) {
  const out = [], last = keyOf(new Date(event.end - 1));
  for (let d = new Date(event.start); out.at(-1) !== last && out.length < 400; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) out.push(keyOf(d));
  return out;
}
/** "08:00", "8.30", "8", "2 pm", "20h" → hours, or null. */
export function hourOf(text) {
  const m = /^(\d{1,2})(?:[:.](\d{2})(?::\d{2})?)?\s*(?:h|ч)?\s*(am|pm|a\.m\.|p\.m\.)?$/i.exec(String(text).trim());
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2] || 0), half = m[3]?.[0].toLowerCase();
  if (min > 59 || h > 24 || (h === 24 && min) || (half && (h < 1 || h > 12))) return null;
  return (half ? (h % 12) + (half === 'p' ? 12 : 0) : h) + min / 60;
}
const at = (day, h) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d, Math.floor(h), Math.round((h % 1) * 60)).getTime(); };

const dayStart = t => new Date(t).setHours(0, 0, 0, 0), addDays = (t, n) => { const d = new Date(t); return d.setDate(d.getDate() + n); };
/**
 * New times for the event when the list has days it does not have, or null. A list often says only "Saturday", so a
 * new event made for today would refuse every row. `move`: nothing is planned yet and no day fits, so the whole event
 * can go to the next such days. Otherwise it grows by as few days as possible. Dates count only within two months.
 */
export function fitEvent(rows, fields, event, canMove) {
  const days = daysOf(event), first = dayStart(event.start), near = Array.from({ length: 121 }, (_, i) => keyOf(new Date(addDays(first, i - 60)))), week = new Set(), dates = new Set();
  let fits = false;
  for (const text of new Set(rows.map(r => r.cells[fields.indexOf('day')] || ''))) {
    const r = text && readWhen(text, { days: near, open: [0, 24] });
    if (!r || !r.sure || r.status !== 'ok') continue;
    const on = [...new Set(r.slots.map(s => s.day))], names = new Set(on.map(d => new Date(`${d}T12:00`).getDay()));
    if (names.size > 4) continue; // "every day" asks for nothing new
    if (names.size < on.length) for (const n of names) week.add(n); else for (const d of on) dates.add(d);
  }
  const weekdays = list => new Set(list.map(d => new Date(`${d}T12:00`).getDay())), has = list => [...week].every(n => weekdays(list).has(n)) && [...dates].every(d => list.includes(d));
  if (has(days)) return null;
  fits = days.some(d => dates.has(d) || week.has(new Date(`${d}T12:00`).getDay()));
  const at0 = near.indexOf(days[0]), move = canMove && !fits;
  let best = null;
  for (let a = move ? at0 : 0; a < near.length; a++) for (let b = a; b < near.length; b++) {
    if (!move && (a > at0 || b < at0 + days.length - 1)) continue;
    if (best && b - a >= best.b - best.a + (a > best.a && !move ? 1 : 0)) break; // shorter first, then later when growing, sooner when moving
    if (has(near.slice(a, b + 1))) { best = { a, b }; break; }
  }
  if (!best) return null;
  const last = dayStart(event.end - 1), end = addDays(last, best.b - (at0 + days.length - 1)) + (event.end - last);
  return { start: addDays(event.start, best.a - at0), end, move };
}

/**
 * The rows as shifts: { ready: [{ line, post, start, end, needed }], skipped: [{ line, name, reason }] }.
 * `use` says which number counts as the people needed: 'min' or 'max'. One row with two days gives two shifts.
 */
export function toShifts(rows, fields, event, use = 'min') {
  const days = daysOf(event), ready = [], skipped = [];
  for (const { line, cells } of rows) {
    const get = f => cells[fields.indexOf(f)] || '', post = get('post'), dayText = get('day');
    const skip = reason => skipped.push({ line, name: [post, dayText].filter(Boolean).join(', '), reason });
    if (!post) { skip('No post'); continue; }
    const pair = get('hours').split(/\s*[-–—]\s*|\s+(?:to|la|до)\s+/), a = hourOf(get('start') || pair[0] || ''), b = hourOf(get('end') || pair[1] || '');
    if (a === null || b === null || a === 24 || a === b) { skip('The hours are not clear'); continue; }
    let on = days;
    if (dayText || days.length > 1) {
      if (!dayText) { skip('No day'); continue; }
      // The same reader as for availability, with a whole day as its hours: "Sâmbătă", "15 mai", "Sat and Sun", "2027-05-15".
      const r = readWhen(dayText, { days, open: [0, 24] });
      if (r?.status === 'needs_review') { skip(`${dayText} is not a day of this event`); continue; }
      if (r?.status !== 'ok' || !r.sure || r.slots.some(s => s.start || s.end !== 24)) { skip(`The day “${dayText}” is not clear or not in this event`); continue; }
      on = [...new Set(r.slots.map(s => s.day))];
      if (new Set(on.map(d => new Date(`${d}T12:00`).getDay())).size < on.length) { skip(`This event has ${dayText} more than once. Write the date instead.`); continue; }
    }
    const n = get(use) || get(use === 'max' ? 'min' : 'max'), needed = !n ? 1 : /^\d{1,3}$/.test(n) ? Number(n) : 0;
    if (!needed || needed > 500) { skip('The number of people is not clear'); continue; }
    // 20:00 to 02:00 ends the next day.
    for (const day of on) ready.push({ line, post, start: at(day, a), end: at(day, b > a ? b : b + 24), needed });
  }
  return { ready, skipped };
}
