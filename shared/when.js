// Reads when someone can help ("sâmbătă 12-16", "nu pot duminică", "после 16") by rules alone, in Romanian, English
// and Russian: no AI, no key, the same answer every time. Two ideas come from other projects:
//   Recognizers-Text: first find the pieces in the text (extract), then work out what they mean together (resolve).
//   Duckling: a guess, such as "2-6" meaning the afternoon, is allowed but marked, so something better may replace it.
// It is strict on purpose: one word it does not know and it gives no answer, so it never skips over a "maybe".
// Its examples are the corpus in test/when.test.js. A new way of writing belongs there first.

/** Part of the cache key of what was read: raise it when a rule changes. */
export const RULES = 'rules-2';
/** What words like "morning" mean, in hours. Change them here and the rules, the AI's prompt and the cache follow. */
export const PARTS_OF_DAY = { morning: [8, 12], afternoon: [12, 17], evening: [17, 22] };

/** Lower case, without accents, so "sâmbătă", "Sambata" and "SÂMBĂTĂ" are one word. */
const bare = s => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’‘`]/g, "'");

// ---- the words, per kind of piece ----
const DAYS = [
  ['Sunday', 'sunday|sundays|sun|duminica|duminici|dum|воскресенье|воскресенья|воскресение|вс'],
  ['Monday', 'monday|mondays|mon|luni|lunea|понедельник|понедельника|пн'],
  ['Tuesday', 'tuesday|tuesdays|tue|tues|marti|martea|вторник|вторника|вт'],
  ['Wednesday', 'wednesday|wednesdays|wed|miercuri|miercurea|среда|среду|среды|ср'],
  ['Thursday', 'thursday|thursdays|thu|thur|thurs|joi|joia|четверг|четверга|чт'],
  ['Friday', 'friday|fridays|fri|vineri|vinerea|пятница|пятницу|пятницы|пт'],
  ['Saturday', 'saturday|saturdays|sat|sambata|simbata|sambete|samb|simb|sam|суббота|субботу|субботы|сб'],
];
const MONTHS = ['january|jan|ianuarie|ian|января', 'february|feb|februarie|февраля', 'march|mar|martie|марта', 'april|apr|aprilie|апреля', 'may|mai|мая', 'june|jun|iunie|июня',
  'july|jul|iulie|июля', 'august|aug|августа', 'september|sept|sep|septembrie|сентября', 'october|oct|octombrie|октября', 'november|nov|noiembrie|noi|ноября', 'december|dec|decembrie|декабря'];
const WORDS = [
  ['part', 'morning', 'morning|mornings|dimineata|diminetile|утро|утром|по утрам|в первой половине дня|prima parte a zilei|prima jumatate a zilei'],
  ['part', 'afternoon', 'afternoon|afternoons|after lunch|dupa amiaza|dupa-amiaza|dupa masa|dupa-masa|dupamasa|dupa pranz|a doua parte a zilei|a doua jumatate a zilei|днем|после обеда|во второй половине дня'],
  ['part', 'evening', 'evening|evenings|seara|serile|вечер|вечером|по вечерам'],
  ['all', 0, 'all day|all day long|whole day|the whole day|full day|anytime|any time|whenever|always|toata ziua|intreaga zi|oricand|oricind|oricare ora|orice ora|tot timpul|mereu|non stop|весь день|целый день|в любое время|любое время|когда угодно|всегда'],
  ['days', 'every', 'every day|everyday|any day|all days|both days|each day|in fiecare zi|fiecare zi|zilnic|orice zi|oricare zi|toate zilele|ambele zile|amandoua zilele|каждый день|любой день|в любой день|все дни|оба дня'],
  ['days', 'weekend', 'weekend|weekends|the weekend|all weekend|whole weekend|in weekend|tot weekendul|weekendul|выходные|на выходных|в выходные|все выходные'],
  ['not', 0, "not|can't|cant|cannot|can not|could not|i can't come|not available|unavailable|not free|busy|except|except for|but not|all but|nu|nu pot|nu pot veni|nu sunt disponibil|nu sunt disponibila|nu sunt liber|nu sunt libera|indisponibil|indisponibila|ocupat|ocupata|in afara de|inafara de|cu exceptia|exceptand|mai putin|fara|не|не могу|не смогу|кроме|занят|занята"],
  ['can', 0, 'can|i can|available|free|pot|disponibil|disponibila|liber|libera|могу|смогу|свободен|свободна|доступен|доступна'],
  ['from', 0, 'from|after|since|starting|starting from|starting at|de la|dupa|dupa ora|incepand cu|incepand de la|с|со|после|от|начиная с'],
  ['until', 0, 'until|till|til|before|up to|pana la|pana in|pana|inainte de|до'],
  ['to', 0, 'to|through|la'],
  ['between', 0, 'between|intre'],
  ['noon', 0, 'noon|midday|lunch|pranz|amiaza|полдень|полудня|обеда'],
  ['and', 0, 'and|si|и|as well as|plus|precum si'],
  ['comma', 0, 'but|dar|insa|но|а'],
  ['skip', 0, "i|i'm|im|i am|am|me|we|is|it|be|will|would|help|come|work|volunteer|on|in|at|the|of|only|just|please|hours|hour|o'clock|around the clock|between the hours|eu|sunt|as|putea|veni|vin|sa vin|ajuta|ajut|sa ajut|doar|numai|pe|in|ora|orele|ore|intervalul|in intervalul|de|я|мы|буду|быть|помочь|помогать|прийти|приходить|работать|только|в|во|на"],
];
const alts = s => s.split('|').sort((a, b) => b.length - a.length).map(w => bare(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
const END = '(?![\\p{L}\\p{N}])';
// Longer phrases win over the shorter ones inside them: "dupa amiaza" is an afternoon, "dupa 18" is a start.
const LEXICON = [...DAYS.map(([, w], i) => ['day', i, w]), ...WORDS]
  .flatMap(([kind, value, words]) => words.split('|').map(w => ({ kind, value, word: bare(w) })))
  .sort((a, b) => b.word.length - a.word.length);
const AM = alts("a.m.|a.m|am|in the morning|de dimineata|dimineata|утра"), PM = alts('p.m.|p.m|pm|in the afternoon|in the evening|de seara|seara|dupa-amiaza|dupa amiaza|dupa masa|вечера|дня');
const month = MONTHS.map(alts), anyMonth = month.join('|');
const RE = {
  iso: /(\d{4})-(\d\d)-(\d\d)(?!\d)/y,
  dots: /(\d{1,2})([./])(\d{1,2})(?:\2(\d{4}))?(?![\d:])/y,
  dayMonth: new RegExp(`(\\d{1,2})(?:st|nd|rd|th|-?го|-?е)?\\s+(?:of\\s+)?(${anyMonth})${END}`, 'yu'),
  monthDay: new RegExp(`(${anyMonth})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?![\\p{L}\\p{N}:.-])`, 'yu'),
  time: new RegExp(`(\\d{1,2})(?:[:.h](\\d{2}))?(?:\\s*(?:hours|hrs|h|часов|часа|час|ч))?(?:\\s*(?:(${AM})|(${PM})))?${END}`, 'yu'),
};
const weekday = d => new Date(`${d}T00:00Z`).getUTCDay();
const listed = days => [...new Set(days)].join(' and ');

// ---- step 1: extract ----
/** The text as pieces, or null when something in it is not understood. */
function extract(text, ev) {
  const s = bare(text), out = [];
  const at = (re, i) => { re.lastIndex = i; return re.exec(s); };
  const onDate = (m, d, y) => ev.days.filter(x => Number(x.slice(5, 7)) === Number(m) && Number(x.slice(8)) === Number(d) && (!y || x.startsWith(y)));
  const date = (days, label) => out.push({ kind: 'day', days, missing: days.length ? [] : [label], date: true });
  for (let i = 0; i < s.length;) {
    if (/\s/.test(s[i]) && s[i] !== '\n') { i++; continue; }
    let m;
    if ((m = at(RE.iso, i))) { date(onDate(m[2], m[3], m[1]), m[0]); i += m[0].length; continue; }
    if ((m = at(RE.dayMonth, i)) || (m = at(RE.monthDay, i))) {
      const [d, name] = /^\d/.test(m[1]) ? [m[1], m[2]] : [m[2], m[1]];
      date(onDate(month.findIndex(x => new RegExp(`^(?:${x})$`, 'u').test(name)) + 1, d), m[0]); i += m[0].length; continue;
    }
    if ((m = at(RE.dots, i))) {
      const days = onDate(m[3], m[1], m[4]), us = m[2] === '/' ? onDate(m[1], m[3], m[4]) : [];
      if (days.length || us.length || m[4]) { date(days.length ? days : us, m[0]); i += m[0].length; continue; }
      if (m[2] === '/' || !['00', '15', '30', '45'].includes(m[3])) return null; // 14.05: a date or five past two?
    }
    if ((m = at(RE.time, i))) {
      const h = Number(m[1]), min = Number(m[2] || 0), half = m[3] ? 'am' : m[4] ? 'pm' : '';
      if (h > 24 || min > 59 || (h === 24 && min) || (half === 'am' && h > 11) || (h === 12 && m[4] && !/^(p|дня)/.test(m[4]))) return null;
      out.push({ kind: 'time', h: h + min / 60 + (half === 'pm' && h < 12 ? 12 : 0), half, exact: !!half || /^0/.test(m[1]) || h > 12 }); i += m[0].length; continue;
    }
    const w = LEXICON.find(x => s.startsWith(x.word, i) && !/[\p{L}\p{N}]/u.test(s[i + x.word.length] || ''));
    if (w) {
      i += w.word.length;
      if (w.kind === 'skip') continue;
      if (w.kind === 'noon') out.push({ kind: 'time', h: 12, half: '', exact: true });
      else if (w.kind === 'day') { const days = ev.days.filter(d => weekday(d) === w.value); out.push({ kind: 'day', days, index: w.value, missing: days.length ? [] : [DAYS[w.value][0]] }); }
      else if (w.kind === 'days') { const days = w.value === 'every' ? ev.days : ev.days.filter(d => [0, 6].includes(weekday(d))); out.push({ kind: 'day', days, missing: days.length ? [] : ['The weekend'] }); }
      else out.push({ kind: w.kind, value: w.value });
      continue;
    }
    const c = s[i++];
    if (',;.\n/'.includes(c)) out.push({ kind: 'comma' });
    else if ('&+'.includes(c)) out.push({ kind: 'and' });
    else if ('-–—'.includes(c)) out.push({ kind: 'dash' });
    else if (!':!'.includes(c)) return null;
  }
  return out;
}

// ---- step 2: resolve ----
/** Two hours as a range. `guess` when morning or afternoon had to be guessed. */
function hours(a, b, open) {
  let from = a.h, to = b.h, guess = false;
  if (b.half === 'pm' && !a.half && from < 12 && from + 12 < to) from += 12;                // 2-6 pm
  if (!b.exact && to === 0) to = 24;
  if (a.half === 'pm' && !b.half && to < 12) { to += 12; guess = true; }
  if (!a.half && !b.half && !a.exact && !b.exact) {
    if (to <= from && to < 12) { to += 12; guess = true; }                                  // 8-2
    else if (from < open[0] && to <= 12 && to + 12 <= 24) { from += 12; to += 12; guess = true; } // 2-6
  }
  return from < to && to <= 24 ? { from, to, guess } : null;
}

/** One stretch of text without a "not" in it: [{ days, times }], where a missing one means every day or all day. */
function groups(list, ev) {
  const [lo, hi] = ev.open, items = [];
  let i = 0, sep = '';
  const kind = n => list[n]?.kind, joins = ['dash', 'to', 'until'];
  const late = t => (!t.exact && t.h < lo && t.h + 12 <= hi ? { h: t.h + 12, guess: true } : { h: t.h, guess: false });
  function span() {
    const t = list[i];
    if (t.kind === 'between' && kind(i + 1) === 'time' && ['and', ...joins].includes(kind(i + 2)) && kind(i + 3) === 'time') { i += 4; return hours(list[i - 3], list[i - 1], ev.open); }
    const s = t.kind === 'from' ? 1 : 0;
    if (kind(i + s) === 'time' && joins.includes(kind(i + s + 1)) && kind(i + s + 2) === 'time') { i += s + 3; return hours(list[i - 3], list[i - 1], ev.open); }
    if (s && kind(i + 1) === 'time') { i += 2; const x = late(list[i - 1]); return { from: x.h, to: hi, guess: x.guess }; }
    if (t.kind === 'until' && kind(i + 1) === 'time') { i += 2; const x = late(list[i - 1]); return { from: lo, to: x.h, guess: x.guess }; }
    return null;
  }
  /** "seara 6-10": the part of the day says which half of the day the hours are in. */
  function within(part, r) {
    const [a, b] = PARTS_OF_DAY[part], fits = x => x.from < b + 2 && x.to > a;
    if (fits(r)) return { ...r, guess: false };
    const x = { from: r.from + 12, to: r.to + 12, guess: false };
    return x.to <= 24 && fits(x) ? x : null;
  }
  while (i < list.length) {
    const t = list[i];
    if (t.kind === 'comma' || t.kind === 'and') { sep = sep === 'comma' ? sep : t.kind; i++; continue; }
    if (t.kind === 'dash') { i++; continue; } // "Saturday - 10-14"
    const s = t.kind === 'from' && kind(i + 1) === 'day' ? 1 : 0;
    if (kind(i + s) === 'day') {
      let day = list[i + s];
      const end = joins.includes(kind(i + s + 1)) && list[i + s + 2];
      if (end?.kind === 'day') {
        if (day.index !== undefined && end.index !== undefined) {
          const want = [];
          for (let d = day.index; ; d = (d + 1) % 7) { want.push(d); if (d === end.index) break; }
          day = { days: ev.days.filter(d => want.includes(weekday(d))), missing: [...day.missing, ...end.missing] };
        } else if (day.date && end.date && day.days.length && end.days.length) day = { days: ev.days.filter(d => d >= day.days[0] && d <= end.days[0]), missing: [] };
        else return null;
        i += 2;
      } else if (s) return null; // "from Saturday": until when?
      i += s + 1;
      items.push({ ...day, kind: 'day', sep });
    } else {
      let time;
      if (t.kind === 'all') { i++; time = { from: lo, to: hi, word: true }; } else if (t.kind === 'part') {
        i++;
        const r = i < list.length && kind(i) !== 'all' && kind(i) !== 'part' ? span() : null;
        const [a, b] = PARTS_OF_DAY[t.value];
        time = r ? within(t.value, r) : { from: Math.max(a, lo), to: Math.min(b, hi), word: true };
      } else {
        time = span();
        if (time && kind(i) === 'part') time = within(list[i++].value, time);
      }
      if (!time) return null;
      items.push({ ...time, kind: 'time', sep });
    }
    sep = '';
  }
  // Neighbours of one kind belong together: "Saturday and Sunday", "10-13 and 15-18".
  const runs = [];
  for (const x of items) {
    const last = runs.at(-1);
    if (last?.kind !== x.kind) { runs.push({ kind: x.kind, list: [x], comma: false }); continue; }
    if (x.sep) { last.list.push(x); last.comma ||= x.sep === 'comma'; continue; }
    const before = last.list.at(-1), both = x.kind === 'day' ? before.days.filter(d => x.days.includes(d)) : [];
    if (!both.length) return null;
    last.list[last.list.length - 1] = { ...before, days: both }; // "Saturday 15 May" is one day
  }
  if (!runs.length) return null;
  const daysOf = r => ({ days: [...new Set(r.list.flatMap(x => x.days))], missing: r.list.flatMap(x => x.missing), comma: r.comma });
  if (runs.length === 1) return [runs[0].kind === 'day' ? { ...daysOf(runs[0]), times: null } : { days: null, missing: [], times: runs[0].list }];
  const out = [], dayFirst = runs[0].kind === 'day';
  if (!dayFirst && runs.length % 2) return null; // "10-14 Saturday, 15-18": whose hours are the last ones?
  for (let n = 0; n < runs.length; n += 2) {
    const [d, t] = dayFirst ? [runs[n], runs[n + 1]] : [runs[n + 1], runs[n]];
    out.push({ ...daysOf(d), times: t?.list || null, guess: !t });
  }
  return out;
}

/**
 * What the rules make of a text: { status, slots, note, sure }, or null when they do not understand all of it.
 * `sure` is false when a person could have meant something else, so an AI may have a look first.
 * `ev` is the event window: its days (YYYY-MM-DD) and the hours of a working day.
 */
export function readWhen(text, ev) {
  if (!String(text ?? '').trim() || text.length > 300) return null;
  const pieces = extract(text, ev);
  if (!pieces?.length) return null;
  // What follows a "not" is taken away, until a "but I can".
  const yes = [], no = [];
  let into = yes, after = false;
  for (const p of pieces) {
    if (p.kind === 'not') { if (no.length) return null; into = no; } else if (p.kind === 'can') { if (into === no) { if (!no.length) return null; into = yes; after = true; } } else into.push(p);
  }
  const negative = pieces.some(p => p.kind === 'not'), real = list => list.some(p => !['comma', 'and', 'dash'].includes(p.kind));
  if ((negative && !real(no)) || (after && !real(yes)) || (!negative && !real(yes))) return null;
  const plus = real(yes) ? groups(yes, ev) : [{ days: null, missing: [], times: null }], minus = negative ? groups(no, ev) : [];
  if (!plus || !minus || minus.length > 1 || minus.some(g => g.comma)) return null; // "not Sunday, Saturday 10-14": where does the "not" end?
  const [lo, hi] = ev.open, notes = [], missing = plus.flatMap(g => g.missing);
  let sure = true, assumed = false;
  const slots = new Map(ev.days.map(d => [d, []]));
  for (const g of plus) {
    if (g.guess || g.times?.some(t => t.guess)) { sure = false; assumed = true; }
    if (!g.days && ev.days.length > 1 && g.times?.some(t => !t.word)) { assumed = true; notes.push('No day given: every event day.'); }
    for (const d of g.days || ev.days) slots.get(d).push(...(g.times || [{ from: lo, to: hi }]).map(t => [t.from, t.to]));
  }
  if (!sure) notes.push('Morning or afternoon, or the hours of a day, had to be guessed.');
  if (missing.length) { assumed = true; notes.push(`${listed(missing)} ${new Set(missing).size > 1 ? 'are' : 'is'} not in this event.`); }
  for (const g of minus) {
    if (g.times?.some(t => t.guess)) sure = false;
    for (const d of g.days || ev.days) for (const t of g.times || [{ from: 0, to: 24 }]) {
      slots.set(d, slots.get(d).flatMap(([a, b]) => [[a, Math.min(b, t.from)], [Math.max(a, t.to), b]].filter(([x, y]) => x < y)));
    }
  }
  const list = [...slots].flatMap(([day, all]) => all.filter(([a, b]) => a < b).map(([start, end]) => ({ day, start, end })));
  if (!list.length) return { status: 'needs_review', slots: [], note: notes.filter(n => /not in this event/.test(n)).join(' ') || 'No time left to help.', sure };
  return { status: assumed ? 'assumed' : 'ok', slots: list, note: notes.join(' '), sure };
}

/** Does the question ask when they can NOT come? Then "Saturday" means the opposite, which is left to the AI. */
export const asksWhenNot = question => new RegExp(`(?<![\\p{L}])(?:not|can't|cant|cannot|unavailable|busy|except|nu|indisponibil\\p{L}*|ocupat\\p{L}*|не|занят\\p{L}*|недоступ\\p{L}*)${END}`, 'u').test(bare(question));

const HINT = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...DAYS.map(d => d[1]), ...WORDS.filter(w => ['part', 'all', 'days'].includes(w[0])).map(w => w[2])].map(alts).join('|')})${END}`, 'u');
/** Does this cell talk about days or hours? Used to recognise the column, however it is called. */
export const aboutWhen = cell => { const s = bare(cell); return s.length < 200 && !/@|\d{4}/.test(s) && (HINT.test(s) || /(?<![\d-])\d{1,2}(?::\d\d)?\s*[-–—]\s*\d{1,2}(?::\d\d)?(?!\d|[-–])/.test(s)); };
