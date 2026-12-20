#!/usr/bin/env node
// Reads a sign-up CSV, turns each distinct availability text into time slots, and writes:
//   <file>.parsed.csv   every row as it was, plus status, slots, and earliest/latest time
//   <file>.review.csv   the texts a coordinator should look at, with how many rows use each
// Answers are cached per text in <file>.availability-cache.json, so a second run costs nothing and gives the
// same result. Only the availability column, its name and --notes are sent, with phone numbers and emails removed.
// The rules in shared/when.js read what they can; only the rest is sent.
// Uses Gemini 3.5 Flash Lite when GEMINI_API_KEY is set, else Claude Opus 5.5.
//
//   node scripts/parse-availability.js signups.csv --days 2027-05-15..2027-05-16 [--hours 8-22]
//        [--column "Disponibilitate"] [--notes "S1 is Saturday 8-12"] [--dry-run]
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { decode, parseCsv, guessFields } from '../shared/csv.js';
import { eventWindow, fingerprint, keyOf, parseAll, askClaude, askGemini, needsAi, formatSlots, span, toCsv, separatorOf, scrub, MODEL, GEMINI_MODEL } from '../availability.js';

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: { days: { type: 'string' }, hours: { type: 'string', default: '8-22' }, column: { type: 'string' }, notes: { type: 'string', default: '' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
});
const usage = 'Usage: node scripts/parse-availability.js signups.csv --days 2027-05-15..2027-05-16 [--hours 8-22] [--column "Availability"] [--notes "what the AI should know"] [--dry-run]';
if (opt.help || positionals.length !== 1 || !opt.days) { console.log(usage); process.exit(opt.help ? 0 : 1); }

const file = positionals[0], base = file.replace(/\.csv$/i, '');
const ev = eventWindow(opt.days, opt.hours);
const gemini = process.env.GEMINI_API_KEY, model = gemini ? process.env.GEMINI_MODEL || GEMINI_MODEL : MODEL;
const raw = decode(readFileSync(file)), sep = separatorOf(raw);
const [head, ...rows] = parseCsv(raw);
const headers = head.cells;
const col = opt.column ? headers.findIndex(h => h.trim().toLowerCase() === opt.column.trim().toLowerCase()) : guessFields(headers).indexOf('availability');
if (col < 0) {
  console.error(opt.column ? `No column named "${opt.column}". The columns are: ${headers.join(', ')}` : `Could not find the availability column. Name it with --column. The columns are: ${headers.join(', ')}`);
  process.exit(1);
}
ev.about = { question: scrub(headers[col]), notes: scrub(opt.notes.trim()) };
const texts = rows.map(r => r.cells[col] || '');
const distinct = new Map();
// The first spelling of each text is the one shown and sent.
for (const t of texts) if (keyOf(t) && !distinct.has(keyOf(t))) distinct.set(keyOf(t), t);
console.log(`${rows.length} rows, ${distinct.size} distinct availability texts in "${headers[col]}". Event days: ${ev.days.join(', ')}, ${ev.open[0]}:00–${ev.open[1]}:00.`);

const cachePath = `${base}.availability-cache.json`;
const store = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : {};
const fp = fingerprint(ev, model), cache = (store[fp] ??= {});
const missing = [...distinct.keys()].filter(k => !cache[k]);

if (opt['dry-run']) {
  // Shows exactly what would be sent, so anyone can check that no personal data goes out.
  const ask = missing.filter(k => needsAi(distinct.get(k), ev));
  console.log(`${distinct.size - missing.length} already in the cache, ${missing.length - ask.length} read by rules. These ${ask.length} would be sent to ${model}:`);
  for (const k of ask) console.log(`  ${JSON.stringify(scrub(distinct.get(k)))}`);
  process.exit(0);
}

if (missing.length) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = gemini ? null : new Anthropic();
  const save = () => writeFileSync(cachePath, JSON.stringify(store, null, 2) + '\n');
  let n = 0;
  try {
    await parseAll(missing.map(k => distinct.get(k)), ev, {
      cache, rules: true,
      ask: async text => {
        if (gemini) return askGemini(text, ev, { key: gemini, model });
        try { return await askClaude(client, text, ev); } catch (e) {
          // Errors that would repeat for every text (no sign-in, no credits, a request the API rejects): stop at once.
          const every = [Anthropic.CredentialsError, Anthropic.AuthenticationError, Anthropic.PermissionDeniedError, Anthropic.NotFoundError, Anthropic.BadRequestError];
          if (every.some(E => e instanceof E)) e.fatal = true;
          throw e;
        }
      },
      onResult: (text, r) => console.log(`  [${++n}/${missing.length}] ${r.status.padEnd(12)} ${JSON.stringify(text)}${r.slots.length ? ` → ${formatSlots(r.slots)}` : ''}`),
    });
  } catch (e) {
    const signIn = e instanceof Anthropic.CredentialsError || e instanceof Anthropic.AuthenticationError;
    console.error(signIn ? `Not signed in to the Claude API.\nRun "ant auth login" or set ANTHROPIC_API_KEY, then try again.` : `Stopped: ${e.message}`);
    process.exitCode = 1;
  } finally { save(); }
  if (process.exitCode) process.exit();
}

// Join the answers back to every row.
const by = { ok: 0, assumed: 0, needs_review: 0, empty: 0, failed: 0 };
const out = [[...headers, 'availability_status', 'availability_slots', 'available_from', 'available_until', 'availability_note']];
for (const r of rows) {
  const text = r.cells[col] || '', res = keyOf(text) ? cache[keyOf(text)] : null;
  const cells = headers.map((_, i) => r.cells[i] ?? '');
  if (!keyOf(text)) { by.empty++; out.push([...cells, 'empty', '', '', '', 'Nothing written']); continue; }
  if (!res) { by.failed++; out.push([...cells, 'not_parsed', '', '', '', 'The request failed: run the script again']); continue; }
  by[res.status]++;
  const { from, until } = span(res.slots);
  out.push([...cells, res.status, formatSlots(res.slots), from, until, res.note]);
}
// The review list: one line per distinct text, with the rows that use it.
const lines = new Map();
rows.forEach(r => { const k = keyOf(r.cells[col]); if (k) lines.set(k, [...(lines.get(k) || []), r.line]); });
const review = [['availability_text', 'rows', 'row_numbers', 'why', 'best_guess']];
for (const [k, text] of distinct) {
  const res = cache[k];
  if (res && res.status !== 'needs_review') continue;
  review.push([text, lines.get(k).length, lines.get(k).join(' '), res ? res.note : 'Not parsed yet', res ? formatSlots(res.slots) : '']);
}
// A byte order mark, so Excel shows ă, ș, ț and Cyrillic correctly.
writeFileSync(`${base}.parsed.csv`, '\uFEFF' + toCsv(out, sep));
writeFileSync(`${base}.review.csv`, '\uFEFF' + toCsv(review, sep));
console.log(`\n${by.ok} ok, ${by.assumed} assumed, ${by.needs_review} to review, ${by.empty} empty${by.failed ? `, ${by.failed} not parsed (run again)` : ''}.`);
console.log(`Wrote ${base}.parsed.csv and ${base}.review.csv (${review.length - 1} to review).`);
