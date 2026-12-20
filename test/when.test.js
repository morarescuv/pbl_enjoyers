// The corpus of the rules in shared/when.js: what people write, and what it means. One list per answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readWhen, asksWhenNot, aboutWhen } from '../shared/when.js';

const ev = { days: ['2027-05-15', '2027-05-16'], open: [8, 22] }; // Saturday and Sunday
const short = r => r && `${r.status}${r.sure ? '' : '?'} ${r.slots.map(s => `${s.day.endsWith('15') ? 'Sa' : 'Su'}${s.start}-${s.end}`).join(' ')}`.trim();
const corpus = {
  'ok Sa8-22 Su8-22': ['oricând', 'Toată ziua', 'anytime', 'any day', 'weekend', 'tot weekendul', 'весь день', 'в любое время', 'both days, all day', 'sâmbătă și duminică', 'sat & sun', 'sâmbătă-duminică', 'de sâmbătă până duminică', 'сб, вс', 'не могу в пятницу', 'nu pot vineri', 'I am available all day'],
  'ok Sa8-22': ['sâmbătă', 'Sambata toata ziua', 'Saturday', 'only on Saturday', 'в субботу', 'nu pot duminică', 'not on Sunday', "I can't come on Sunday", 'oricând în afară de duminică', 'any time except Sunday', 'кроме воскресенья', '15 mai', 'May 15th', '15.05', '15.05.2027', '2027-05-15', '15 мая', 'sâmbătă 15 mai', 'all day Saturday, not Sunday', 'nu pot duminică, dar pot sâmbătă'],
  'ok Sa12-16': ['sâmbătă 12-16', 'Sambata 12:00 - 16:00', 'sâmb. 12-16', 'sâmbătă, 12.00-16.00', 'sâmbătă între orele 12 și 16', 'Saturday from 12 to 16', 'Saturday between 12 and 16', 'Saturday noon to 4pm', 'sat 12pm-4pm', '12-16 sâmbătă', 'суббота с 12 до 16', 'sâmbătă de la 12 până la 16', 'Sâmbătă: 12–16', 'sâmbătă - 12-16', 'sâmbătă 12h-16h'],
  'ok Sa8-12 Su8-12': ['dimineața', 'mornings', 'утром', 'sambata 8-12, duminica 8-12', 'sâmbătă și duminică dimineața'],
  'assumed Sa8-12 Su8-12': ['dimineata 8-12'],
  'ok Sa10-13 Sa15.5-18 Su17-22': ['sambata 10-13 si 15:30-18 , duminica seara'],
  'ok Sa8-12 Su18-22': ['суббота утром, воскресенье после 18', 'Saturday morning and Sunday after 6pm', 'sâmbătă dimineața, duminică după ora 18', 'morning on Saturday, after 18 on Sunday'],
  'ok Sa8-14': ['sâmbătă până la 14', 'Saturday until 2pm', 'в субботу до 14'],
  'ok Sa12-22 Su8-22': ['nu pot sâmbătă dimineața', 'not Saturday morning'],
  'ok Sa18-22': ['sâmbătă seara 6-10', 'Saturday evening 18-22', 'Saturday evening 6-10'],
  'assumed Sa18-22 Su18-22': ['seara 6-10'],
  'ok Sa14-18': ['Saturday 2-6 pm', 'sambata 2 pm - 6 pm'],
  'assumed Sa14-22 Su14-22': ['from 2 pm', 'de la 14', 'после 14', 'după ora 14', 'after 14:00'],
  'assumed Sa10-14 Su10-14': ['10-14', '10:00-14:00', 'с 10 до 14', 'între 10 și 14'],
  'assumed Sa8-22': ['vineri și sâmbătă', 'Friday, Saturday'],
  // Guesses: a person could have meant something else, so an AI is asked first when there is one.
  'assumed? Sa14-18': ['sâmbătă 2-6'],
  'assumed? Sa8-14': ['sâmbătă 8-2'],
  'assumed? Sa10-14 Su8-22': ['sâmbătă 10-14, duminică'],
  needs_review: ['vineri seara', 'on Friday', '14 mai', 'nu pot în weekend'],
};
for (const [want, texts] of Object.entries(corpus)) test(`reads as ${want}`, () => { for (const t of texts) assert.equal(short(readWhen(t, ev)), want, t); });

test('no answer rather than a wrong one', () => {
  for (const t of ['depinde', 'depinde de serviciu', 'poate sâmbătă', 'maybe Saturday', 'sâmbătă sau duminică', 'Saturday or Sunday', 'S1', 'first shift', 'primul schimb', 'sâmbătă nu pot', 'sâmbătă pot, duminică nu pot', 'nu pot duminică, sâmbătă 10-14',
    'nu pot sâmbătă, duminică', 'nu', 'da', '?', '', 'sâmbătă 10', 'pe la 10', '14.05', '10/14', 'sâmbătă 22-2', 'from Saturday', '10-14 Saturday, 15-18', 'sâmbătă (dacă nu plouă)', 'x'.repeat(400), '0722 123 456', 'Saturday 10-12 but I leave early', 'sâmbătă 25-30']) assert.equal(readWhen(t, ev), null, t);
});
test('one event day: hours without a day are not a guess; the event hours are the whole day', () => {
  const one = { days: ['2027-05-15'], open: [9, 18] };
  assert.equal(short(readWhen('10-14', one)), 'ok Sa10-14');
  assert.equal(short(readWhen('de la 14', one)), 'ok Sa14-18');
  assert.equal(short(readWhen('dimineața', one)), 'ok Sa9-12');
});
test('questions that ask the opposite, and cells that talk about time', () => {
  for (const q of ['When can you NOT come?', 'Când nu poți veni?', 'Когда вы не можете?', "Days you can't help"]) assert.ok(asksWhenNot(q), q);
  for (const q of ['Disponibilitate', 'When can you help?', 'Notes', 'Număr', 'Когда вы можете?']) assert.ok(!asksWhenNot(q), q);
  for (const c of ['sâmbătă', '10-14', 'după-amiaza', 'вечером', '10:00 - 14:00']) assert.ok(aboutWhen(c), c);
  for (const c of ['Ana Pop', '555-0201', '+373 69 000 001', 'a@b.md', '2027-05-01 10:22', 'M', '069-12-34-56']) assert.ok(!aboutWhen(c), c);
});
