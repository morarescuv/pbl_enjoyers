// The availability parser without the API: a fake model stands in for Claude, so these run offline and free.
import test from 'node:test';
import assert from 'node:assert/strict';
import { eventWindow, systemPrompt, answerSchema, keyOf, scrub, validate, parseAll, formatSlots, span, toCsv, separatorOf, fingerprint, askOpenRouter, OPENROUTER_MODEL, askGemini, GEMINI_MODEL, withContext, windowFor } from '../availability.js';

// Saturday and Sunday.
const ev = eventWindow('2027-05-15..2027-05-16', '8-22');
const SAT = '2027-05-15', SUN = '2027-05-16';

test('the event window: a range or a list of days, and opening hours', () => {
  assert.deepEqual(ev, { days: [SAT, SUN], open: [8, 22] });
  assert.deepEqual(eventWindow('2027-05-16, 2027-05-15').days, [SAT, SUN]);
  assert.throws(() => eventWindow('15 May'), /not a date/);
  assert.throws(() => eventWindow(SAT, '22-8'), /hours/);
});

test('the prompt names the real days in three languages and uses them in the examples', () => {
  const p = systemPrompt(ev);
  assert.match(p, /Saturday 2027-05-15 \(sâmbătă \/ суббота\)/);
  assert.match(p, /nu pot sâmbătă → \{"status":"ok","slots":\[\{"day":"2027-05-16","start":8,"end":22\}\]/);
  assert.match(p, /sambata 10-13 si 15:30-18/);           // an example without diacritics
  assert.equal(p, systemPrompt(eventWindow('2027-05-15,2027-05-16')), 'same event, same prompt');
  // The schema only allows event days, so the model cannot answer "Friday".
  assert.deepEqual(answerSchema(ev).properties.slots.items.properties.day.enum, [SAT, SUN]);
});

test('a different event or opening hours gets its own cache entries', () => {
  assert.equal(fingerprint(ev), fingerprint(eventWindow('2027-05-15,2027-05-16')));
  assert.notEqual(fingerprint(ev), fingerprint(eventWindow('2027-05-15..2027-05-16', '9-21')));
});

test('the same text written differently is asked only once, but different hours are not merged', () => {
  assert.equal(keyOf('  Sâmbătă   12-16 '), keyOf('sâmbătă 12-16'));
  assert.notEqual(keyOf('sâmbătă 10-14'), keyOf('sâmbătă 10, 14'));
});

test('phone numbers and emails are removed before anything is sent; hours are kept', () => {
  assert.equal(scrub('sunati-ma 0722 123 456, ana.pop@mail.md'), 'sunati-ma [phone removed], [email removed]');
  assert.equal(scrub('+373 69 123 456 seara'), '[phone removed] seara');
  assert.equal(scrub('sâmbătă 10-12 14-16 18-20'), 'sâmbătă 10-12 14-16 18-20');
  assert.equal(scrub('15.05 10:00-14:00'), '15.05 10:00-14:00');
});

test('validate: a good answer passes, sorted and with touching slots merged', () => {
  const r = validate({ status: 'ok', note: '', slots: [{ day: SUN, start: 10, end: 12 }, { day: SAT, start: 12, end: 14 }, { day: SAT, start: 14, end: 16 }] }, ev);
  assert.deepEqual(r, { status: 'ok', note: '', slots: [{ day: SAT, start: 12, end: 16 }, { day: SUN, start: 10, end: 12 }] });
});

test('validate: hours outside opening time are clipped, and the answer is marked as assumed', () => {
  const r = validate({ status: 'ok', note: '', slots: [{ day: SAT, start: 6, end: 10 }] }, ev);
  assert.equal(r.status, 'assumed');
  assert.deepEqual(r.slots, [{ day: SAT, start: 8, end: 10 }]);
  assert.match(r.note, /Clipped/);
});

test('validate: anything that does not make sense goes to review instead of into the plan', () => {
  const bad = [
    { status: 'ok', note: '', slots: [{ day: '2027-05-14', start: 10, end: 12 }] },  // Friday is not an event day
    { status: 'ok', note: '', slots: [{ day: SAT, start: 16, end: 12 }] },           // ends before it starts
    { status: 'ok', note: '', slots: [{ day: SAT, start: 'ten', end: 12 }] },
    { status: 'sure', note: '', slots: [] },
    { status: 'ok', note: '', slots: [] },                                            // ok, but no time at all
    { status: 'ok', note: '', slots: [{ day: SAT, start: 5, end: 7 }] },              // nothing left after clipping
    null,
  ];
  for (const a of bad) assert.equal(validate(a, ev).status, 'needs_review', JSON.stringify(a));
  // The model's own "needs review" keeps its best guess for the coordinator.
  const r = validate({ status: 'needs_review', note: 'Depends on work.', slots: [{ day: SAT, start: 17, end: 22 }] }, ev);
  assert.deepEqual(r, { status: 'needs_review', note: 'Depends on work.', slots: [{ day: SAT, start: 17, end: 22 }] });
});

test('parseAll asks once per distinct text, uses the cache, and does not cache failures', async () => {
  const asked = [];
  const answers = {
    'sâmbătă 12-16': { status: 'ok', note: '', slots: [{ day: SAT, start: 12, end: 16 }] },
    depinde: { status: 'needs_review', note: 'Depends.', slots: [] },
  };
  const ask = async text => { asked.push(text); if (text === 'boom') throw new Error('overloaded'); return answers[keyOf(text)]; };
  const cache = { oricând: { status: 'ok', note: '', slots: [{ day: SAT, start: 8, end: 22 }, { day: SUN, start: 8, end: 22 }] } };
  const texts = ['sâmbătă 12-16', 'Sâmbătă 12-16 ', 'depinde', 'oricând', '', 'boom', 'sâmbătă 12-16'];
  const { asked: n } = await parseAll(texts, ev, { ask, cache, concurrency: 2 });
  assert.equal(n, 3);
  assert.deepEqual(asked.sort(), ['boom', 'depinde', 'sâmbătă 12-16']);
  assert.deepEqual(Object.keys(cache).sort(), ['depinde', 'oricând', 'sâmbătă 12-16']);   // "boom" is retried next run

  // Second run: everything known is skipped.
  asked.length = 0;
  await parseAll(texts, ev, { ask, cache });
  assert.deepEqual(asked, ['boom']);
});

test('a bad sign-in stops the run instead of failing every text', async () => {
  let calls = 0;
  const ask = async () => { calls++; throw Object.assign(new Error('invalid x-api-key'), { fatal: true }); };
  await assert.rejects(parseAll(['a', 'b', 'c', 'd', 'e'], ev, { ask, cache: {}, concurrency: 1 }), /invalid x-api-key/);
  assert.equal(calls, 1);
});

test('output: slots in words, a single range for the app, and CSV Excel can open', () => {
  const slots = [{ day: SAT, start: 10, end: 13 }, { day: SAT, start: 15.5, end: 18 }, { day: SUN, start: 17, end: 22 }];
  assert.equal(formatSlots(slots), '2027-05-15 10:00-13:00; 2027-05-15 15:30-18:00; 2027-05-16 17:00-22:00');
  assert.deepEqual(span(slots), { from: '2027-05-15T10:00', until: '2027-05-16T22:00' });
  assert.deepEqual(span([]), { from: '', until: '' });
  assert.equal(toCsv([['a;b', 'say "hi"', 'ok']], ';'), '"a;b";"say ""hi""";ok\r\n');
  assert.equal(separatorOf('\uFEFFNume;Telefon;Disponibilitate\nAna;1;"12-16, 18"'), ';');
});

test('OpenRouter: same prompt and schema, a few retries when busy, and a wrong key stops at once', async () => {
  const sent = [];
  const reply = (status, data) => async (url, init) => { sent.push({ url, init: { ...init, body: JSON.parse(init.body) } }); return { ok: status < 300, status, json: async () => data }; };
  const answer = { status: 'ok', note: '', slots: [{ day: SAT, start: 12, end: 16 }] };
  const ok = reply(200, { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(answer) } }] });
  assert.deepEqual(await askOpenRouter('sâmbătă 12-16, sunați 0722 123 456', ev, { key: 'k', fetchFn: ok }), answer);
  const { url, init } = sent[0];
  assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(init.headers.authorization, 'Bearer k');
  assert.equal(init.body.model, OPENROUTER_MODEL);
  assert.equal(init.body.messages[0].content, systemPrompt(ev));
  assert.equal(init.body.messages[1].content, 'sâmbătă 12-16, sunați [phone removed]', 'no phone numbers leave');
  assert.deepEqual(init.body.response_format.json_schema.schema, answerSchema(ev));

  let calls = 0;
  const busy = async (u, i) => (++calls < 3 ? { ok: false, status: 429, json: async () => ({}) } : ok(u, i));
  assert.deepEqual(await askOpenRouter('x', ev, { key: 'k', fetchFn: busy, wait: async () => {} }), answer);
  assert.equal(calls, 3);

  await assert.rejects(askOpenRouter('x', ev, { key: 'bad', fetchFn: reply(401, { error: { message: 'No auth credentials found' } }) }), e => e.fatal && /No auth/.test(e.message));
  await assert.rejects(askOpenRouter('x', ev, { key: 'k', fetchFn: reply(503, {}) }), e => !e.fatal);
  const cut = await askOpenRouter('x', ev, { key: 'k', fetchFn: reply(200, { choices: [{ finish_reason: 'length', message: { content: '{"sta' } }] }) });
  assert.equal(cut.status, 'needs_review');
  // Answers from another model are kept apart.
  assert.notEqual(fingerprint(ev), fingerprint(ev, OPENROUTER_MODEL));
});

test('Gemini: the right model, key and schema; busy is tried again, a wrong key stops at once', async () => {
  const answer = { status: 'ok', slots: [{ day: ev.days[0], start: 12, end: 16 }], note: '' };
  const reply = (status, data) => async () => ({ ok: status < 400, status, json: async () => data });
  const said = (text, finishReason = 'STOP') => ({ candidates: [{ finishReason, content: { parts: [{ text: 'hmm', thought: true }, { text }] } }] });
  let sent;
  const ok = async (url, init) => { sent = { url, headers: init.headers, body: JSON.parse(init.body) }; return reply(200, said(JSON.stringify(answer)))(); };
  assert.deepEqual(await askGemini('sâmbătă 12-16, sunați 0722 123 456', ev, { key: 'k', fetchFn: ok }), answer);
  assert.equal(GEMINI_MODEL, 'gemini-3.5-flash-lite');
  assert.ok(sent.url.endsWith('/models/gemini-3.5-flash-lite:generateContent'));
  assert.ok(!sent.url.includes('key='), 'the key is never part of the address');
  assert.equal(sent.headers['x-goog-api-key'], 'k');
  assert.equal(sent.body.contents[0].parts[0].text, 'sâmbătă 12-16, sunați [phone removed]');
  assert.equal(sent.body.systemInstruction.parts[0].text, systemPrompt(ev));
  assert.deepEqual(sent.body.generationConfig.responseJsonSchema, answerSchema(ev));
  for (const code of [429, 503]) {
    let n = 0;
    assert.deepEqual(await askGemini('x', ev, { key: 'k', wait: async () => {}, fetchFn: (...a) => (n++ ? ok(...a) : reply(code, {})()) }), answer);
  }
  await assert.rejects(askGemini('x', ev, { key: 'bad', fetchFn: reply(400, { error: { message: 'API key not valid.' } }) }), e => e.fatal && /not valid/.test(e.message));
  await assert.rejects(askGemini('x', ev, { key: 'k', wait: async () => {}, fetchFn: reply(503, {}) }), e => !e.fatal);
  for (const data of [said('{"sta', 'MAX_TOKENS'), said('', 'SAFETY'), said('not json'), { promptFeedback: { blockReason: 'OTHER' } }]) assert.equal((await askGemini('x', ev, { key: 'k', fetchFn: reply(200, data) })).status, 'needs_review');
});

test('context: the question, the shifts and the notes reach the prompt, without contact details, and change the cache', () => {
  const at = (d, h) => Date.parse(`2027-05-${d}T00:00Z`) + h * 3600e3, event = { start: at(15, 10), end: at(16, 20) };
  const base = windowFor(event, 'UTC'), shift = (d, a, b) => ({ start: at(d, a), end: at(d, b) });
  const about = { event, tz: 'UTC', shifts: [shift(15, 16, 20), shift(15, 10, 16), shift(15, 10, 16), shift(16, 22, 26)] };
  const full = withContext(base, { ...about, question: 'Când NU poți veni?', notes: 'S1 = sâmbătă 8-12. Ana: ana@example.test, 0722 123 456' });
  const p = systemPrompt(full);
  assert.ok(p.includes('Când NU poți veni?'));
  assert.ok(p.includes('Saturday 2027-05-15: 10:00–16:00, 16:00–20:00'), 'in order, each once');
  assert.ok(p.includes('Sunday 2027-05-16: 22:00–02:00'));
  assert.ok(p.includes('from Saturday 2027-05-15 10:00 to Sunday 2027-05-16 20:00'));
  assert.ok(p.includes('S1 = sâmbătă 8-12') && !p.includes('ana@example.test') && !p.includes('0722'));
  assert.ok(p.indexOf('S1 =') > p.indexOf('Examples'), 'the notes come last, so they win');
  assert.equal(fingerprint(full), fingerprint(withContext(base, { ...about, question: 'Când NU poți veni?', notes: 'S1 = sâmbătă 8-12. Ana: ana@example.test, 0722 123 456' })));
  assert.notEqual(fingerprint(full), fingerprint(withContext(base, { ...about, question: 'Când NU poți veni?' })));
  assert.notEqual(fingerprint(full), fingerprint(withContext(base, { ...about, question: 'Când poți veni?', notes: 'S1 = sâmbătă 8-12. Ana: ana@example.test, 0722 123 456' })));
});
