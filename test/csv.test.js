import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, decode, guessFields, toPeople, complete, looksLikePerson } from '../shared/csv.js';

test('quotes, line breaks in cells, blank lines and separators', () => {
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n"x, ""y""","1\n2"\r\n\r\nz,\n').map(r => r.cells), [['a', 'b'], ['x, "y"', '1\n2'], ['z', '']]);
  assert.deepEqual(parseCsv('a;b\n1,5;2')[1].cells, ['1,5', '2']);
  assert.equal(parseCsv('a\n\nb')[1].line, 3);
  assert.throws(() => parseCsv('a\n"b'), /quotation/);
});
test('Excel encodings', () => {
  assert.equal(decode(new Uint8Array([0xba, 0x61])), 'şa');
  assert.equal(decode(new TextEncoder().encode('ș')), 'ș');
});
test('Romanian and English headers are recognised', () => {
  const h = ['Marca temporală', 'Nume complet', 'Email', 'Telefon', 'Vârsta', 'Disponibilitate', 'Post preferat', 'Mărime tricou', 'Observații'];
  const f = guessFields(h);
  assert.deepEqual(f, ['', 'name', 'email', 'phone', '', 'availability', 'post', '', 'notes']);
  assert.deepEqual(guessFields(['Timestamp', 'Full name', 'E-mail address', 'Phone number', 'Availability']), ['', 'name', 'email', 'phone', 'availability']);
  f[7] = 'notes';
  assert.equal(toPeople(h, [{ line: 2, cells: ['', 'A', 'a@b.c', '', '', '', '', 'M', 'hi'] }], f)[0].notes, 'Mărime tricou: M\nhi');
});
test('columns in three languages, split names, and names nobody foresaw', () => {
  const guess = (h, ...rows) => guessFields(h, rows.map((cells, i) => ({ line: i + 2, cells })));
  assert.deepEqual(guess(['Имя', 'Почта', 'Телефон', 'Когда вы можете помочь?']), ['name', 'email', 'phone', 'availability']);
  assert.deepEqual(guess(['Фамилия', 'Имя', 'Email']), ['last', 'first', 'email']);
  assert.deepEqual(guess(['Nume', 'Prenume', 'E-mail']), ['last', 'first', 'email']);
  assert.deepEqual(guess(['Nume și prenume', 'Adresa de e-mail', 'Număr de telefon', 'Disponibilitate']), ['name', 'email', 'phone', 'availability']);
  assert.deepEqual(guess(['First name', 'Last name', 'E-mail address', 'Mobile', 'When are you free?']), ['first', 'last', 'email', 'phone', 'availability']);
  // What the cells hold decides when the name does not say it.
  assert.deepEqual(guess(['Cum te numești?', 'Contact', 'Nr.', 'Program'], ['Ana Pop', 'a@b.md', '069000001', 'sâmbătă'], ['Ion Rusu', 'i@b.md', '+373 69 000 002', '10-14']), ['name', 'email', 'phone', 'availability']);
  assert.deepEqual(guess(['Phone', 'Emergency phone', 'Email'], ['069000001', '069000002', 'a@b.md']), ['phone', '', 'email']);
  assert.deepEqual(toPeople(['a', 'b'], [{ line: 2, cells: ['Ana', 'Pop'] }], ['first', 'last'])[0].name, 'Ana Pop');
  assert.ok(complete(['last', 'email']) && !complete(['name']));
  assert.ok(looksLikePerson(['Ana Pop', 'a@b.md']) && looksLikePerson(['Ana', '069000001']) && !looksLikePerson(['Nume', 'Email', 'Zile 15.05.2027']));
});
