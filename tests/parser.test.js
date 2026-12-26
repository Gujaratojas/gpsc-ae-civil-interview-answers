'use strict';
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('node:zlib');
const { extractText, splitQuestions } = require('../src/parser');
const { parseMultipart, getBoundary } = require('../src/multipart');
const { makeDocx, multipartBody } = require('./helpers');

test('labelled English with candidate answers', () => {
  const r = splitQuestions('Board: What is RCC?\nCandidate: Reinforced cement concrete.\nBoard: Define slump.\nA: Workability measure.');
  assert.strictEqual(r.length, 2);
  assert.strictEqual(r[0].question, 'What is RCC?');
  assert.strictEqual(r[0].candidateAnswer, 'Reinforced cement concrete.');
  assert.strictEqual(r[1].candidateAnswer, 'Workability measure.');
});

test('Gujarati labels', () => {
  const r = splitQuestions('પ્રશ્ન: કોંક્રિટ શું છે?\nઉમેદવાર: સિમેન્ટ, રેતી અને કપચીનું મિશ્રણ.\nપ્રશ્ન: M25 નો અર્થ શું?');
  assert.strictEqual(r.length, 2);
  assert.match(r[0].candidateAnswer, /મિશ્રણ/);
});

test('mixed language and multi-line question', () => {
  const r = splitQuestions('Chairman: bearing capacity શું છે\nઅને તે કેવી રીતે નક્કી થાય?\nજવાબ: SPT test થી.');
  assert.strictEqual(r.length, 1);
  assert.match(r[0].question, /bearing capacity.*નક્કી/);
  assert.strictEqual(r[0].candidateAnswer, 'SPT test થી.');
});

test('numbered and question-mark lines without labels', () => {
  const r = splitQuestions('1. Explain IS 456 provisions\n2) What is curing\nWhy do we use steel in beams?\nSome statement.');
  assert.deepStrictEqual(r.map((x) => x.question), ['Explain IS 456 provisions', 'What is curing', 'Why do we use steel in beams?']);
});

test('no questions', () => {
  assert.deepStrictEqual(splitQuestions('Hello there. Thanks.'), []);
  assert.deepStrictEqual(splitQuestions(''), []);
});

test('dedupe and cap at 40', () => {
  assert.strictEqual(splitQuestions('What is RCC?\nwhat is rcc?\nWhat is RCC?').length, 1);
  const many = Array.from({ length: 60 }, (_, i) => `Question number ${i} about beams?`).join('\n');
  assert.strictEqual(splitQuestions(many).length, 40);
});

test('extractText txt strips BOM', () => {
  assert.strictEqual(extractText(Buffer.from('\uFEFFહેલો'), 'a.TXT'), 'હેલો');
});

test('extractText rejects unsupported type', () => {
  assert.throws(() => extractText(Buffer.from('x'), 'a.exe'), (e) => e.status === 415);
});

test('docx reader (deflate and stored)', () => {
  for (const deflate of [true, false]) {
    const t = extractText(makeDocx(['Board: What is M25 & RCC?', 'પ્રશ્ન: <બીમ> શું?'], deflate), 'x.docx');
    assert.strictEqual(t, 'Board: What is M25 & RCC?\nપ્રશ્ન: <બીમ> શું?\n');
  }
});

test('bad docx gives typed error', () => {
  assert.throws(() => extractText(Buffer.from('not a zip'), 'x.docx'), (e) => e.status === 400);
});

test('pdf text extraction and no-text error', () => {
  const content = '1 0 0 1 0 0 Tm BT (Board: What is a slump test in concrete?) Tj ET BT [(Candidate: it is ) -300 (workability)] TJ ET';
  const pdf = Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n'),
    zlib.deflateSync(Buffer.from(content)),
    Buffer.from('\nendstream\nendobj\n%%EOF'),
  ]);
  const t = extractText(pdf, 'x.pdf');
  assert.match(t, /slump test in concrete\?/);
  assert.match(t, /it is\s+workability/);
  assert.throws(() => extractText(Buffer.from('%PDF-1.4 scanned'), 'x.pdf'), (e) => e.status === 422);
});

test('multipart parser', () => {
  const { body, contentType } = multipartBody('a.txt', Buffer.from('hello\r\nworld'));
  const parts = parseMultipart(body, getBoundary(contentType));
  assert.strictEqual(parts.length, 1);
  assert.strictEqual(parts[0].name, 'file');
  assert.strictEqual(parts[0].filename, 'a.txt');
  assert.strictEqual(parts[0].data.toString(), 'hello\r\nworld');
  assert.throws(() => parseMultipart(Buffer.from('x'), null));
});
