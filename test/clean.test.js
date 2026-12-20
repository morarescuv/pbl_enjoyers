import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanRows, suggestEmail, phoneKey, sameName } from '../shared/clean.js';

test('emails: slips are corrected, good addresses are left alone', () => {
  for (const [bad, good] of Object.entries({ 'ana@gmial.com': 'ana@gmail.com', 'ana@gmail.con': 'ana@gmail.com', 'ana@gmail': 'ana@gmail.com', 'ana@gmail,com': 'ana@gmail.com', 'ana(at)yahoo.com': 'ana@yahoo.com', 'Ana @ gmail.com': 'ana@gmail.com',
    'ana@gmail.com.': 'ana@gmail.com', 'ana@gmail..com': 'ana@gmail.com', 'ana@@mail.ru': 'ana@mail.ru', 'ana@hotmial.com': 'ana@hotmail.com', 'ana@yaho.com': 'ana@yahoo.com', 'ana@example,test': 'ana@example.test' })) assert.equal(suggestEmail(bad), good, bad);
  for (const ok of ['ana@gmail.com', 'a@mail.com', 'a@mail.md', 'a@ymail.com', 'a@yandex.com', 'a@usm.md', 'a@example.test', 'a@yahoo.co.uk', '', 'ana', '@gmail.com', 'ana.gmail.com']) assert.equal(suggestEmail(ok), '', ok);
});
test('phones and names written differently', () => {
  assert.equal(phoneKey('+373 69 000 001'), phoneKey('069000001'));
  assert.equal(phoneKey('0722 123 456'), phoneKey('+40722123456'));
  assert.notEqual(phoneKey('555-0201'), phoneKey('555-0202'));
  assert.equal(phoneKey('123'), '');
  for (const [a, b] of [['Ana Pop', 'POP ANA'], ['Ștefan Rusu', 'Stefan Rusu'], ['Ana Pop', 'Ana Maria Pop'], ['Ana', 'ana']]) assert.ok(sameName(a, b), `${a} / ${b}`);
  for (const [a, b] of [['Ana Pop', 'Ion Pop'], ['Ana', 'Ana Pop'], ['', ''], ['Ana Pop', '']]) assert.ok(!sameName(a, b), `${a} / ${b}`);
});

const row = (line, name, email, phone = '', more = {}) => ({ line, name, email, phone, post: '', availability: '', notes: '', ...more });
test('the same person twice becomes one, and no detail is lost', () => {
  const r = cleanRows([row(2, 'Ana Pop', 'ana@example.test', '069000001', { post: 'Gate', notes: 'Vegetarian' }), row(3, 'Pop Ana', 'ana.pop@example.test', '+373 69 000 001', { availability: 'sâmbătă' }), row(4, 'Ana Pop', 'ana@example.test', '', { notes: 'Has a car' }), row(5, 'Ion Rusu', 'ion@example.test', '')]);
  assert.equal(r.rows.length, 2);
  assert.deepEqual(r.rows[0], { line: 4, name: 'Ana Pop', email: 'ana@example.test', phone: '+373 69 000 001', post: 'Gate', availability: 'sâmbătă', notes: 'Vegetarian\nHas a car\nOther email: ana.pop@example.test' });
  assert.deepEqual(r.merged.map(m => [m.line, m.into]), [[2, 4], [3, 4]]);
  assert.deepEqual(r.check, []);
});
test('one email, and the name once in short: the same person', () => {
  assert.equal(cleanRows([row(2, 'Ana', 'ana@example.test'), row(3, 'Ana Pop', 'ana@example.test')]).rows.length, 1);
});
test('a broken email is saved by the good one of the same person', () => {
  const r = cleanRows([row(2, 'Ana Pop', 'ana@example.test', '069000001'), row(3, 'Ana Pop', 'ana', '069000001')]);
  assert.equal(r.rows[0].email, 'ana@example.test');
});
test('one phone, two names: the organizer decides', () => {
  const rows = [row(2, 'Ana Pop', 'ana@example.test', '069000001'), row(3, 'Ion Pop', 'ion@example.test', '069000001')];
  const a = cleanRows(rows);
  assert.equal(a.rows.length, 2);
  assert.deepEqual(a.check.map(c => [c.kind, c.pair, c.done]), [['same', '2-3', false]]);
  const b = cleanRows(rows, { same: ['2-3'] });
  assert.equal(b.rows.length, 1);
  assert.equal(b.check[0].done, true, 'still shown, so it can be undone');
});
test('a suggested email is used only once accepted, and then also finds duplicates', () => {
  const rows = [row(2, 'Ana Pop', 'ana@gmail.com'), row(3, 'Ana Pop', 'ana@gmial.com', '069000001')];
  const a = cleanRows(rows);
  assert.equal(a.rows.length, 2);
  assert.deepEqual([a.check[0].fix, a.check[0].broken, a.check[0].done], ['ana@gmail.com', false, false]);
  const b = cleanRows(rows, { emails: { 3: 'ana@gmail.com' } });
  assert.equal(b.rows.length, 1);
  assert.equal(b.rows[0].phone, '069000001');
  assert.equal(cleanRows(rows, { emails: { 3: 'someone@else.test' } }).rows.length, 2, 'only the suggestion can be accepted');
});
test('one email, two names: shown, not mixed', () => {
  const r = cleanRows([row(2, 'Ana Pop', 'x@example.test', '1234567'), row(3, 'Ion Rusu', 'x@example.test')]);
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows[1].phone, '');
  assert.equal(r.check[0].kind, 'clash');
});
