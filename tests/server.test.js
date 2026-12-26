'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createServer } = require('../src/server');
const { makeDocx, multipartBody } = require('./helpers');

process.env.LLM_MOCK = '1';
process.env.MAX_UPLOAD_MB = '1';
process.env.RATE_LIMIT_PER_MIN = '1000';

let server, base;
test.before(async () => {
  server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const upload = (filename, data) => {
  const { body, contentType } = multipartBody(filename, data);
  return fetch(base + '/api/analyze', { method: 'POST', headers: { 'Content-Type': contentType }, body });
};
const postJson = (obj) =>
  fetch(base + '/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });

test('health', async () => {
  const r = await fetch(base + '/api/health');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(await r.json(), { status: 'ok' });
});

test('pasted text success with Gujarati answers', async () => {
  const r = await postJson({ text: 'Board: What is RCC?\nCandidate: reinforced concrete\nBoard: Define slump test?' });
  assert.strictEqual(r.status, 200);
  const j = await r.json();
  assert.strictEqual(j.questions.length, 2);
  assert.strictEqual(j.questions[0].candidateAnswer, 'reinforced concrete');
  assert.match(j.questions[0].idealAnswer, /[\u0A80-\u0AFF]/);
  assert.match(j.questions[0].idealAnswer, /concrete/);
});

test('upload sample.txt success', async () => {
  const data = fs.readFileSync(path.join(__dirname, 'fixtures', 'sample.txt'));
  const r = await upload('sample.txt', data);
  assert.strictEqual(r.status, 200);
  const j = await r.json();
  assert.strictEqual(j.questions.length, 3);
  assert.strictEqual(j.questions[0].category, 'HR');
});

test('upload docx success', async () => {
  const r = await upload('t.docx', makeDocx(['Board: What is curing?']));
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).questions.length, 1);
});

test('unsupported extension 415', async () => {
  const r = await upload('evil.exe', Buffer.from('Board: What is RCC?'));
  assert.strictEqual(r.status, 415);
  assert.ok((await r.json()).error);
});

test('oversize upload 413', async () => {
  const r = await upload('big.txt', Buffer.alloc(2 * 1024 * 1024, 'a'));
  assert.strictEqual(r.status, 413);
});

test('oversize pasted text 413', async () => {
  const r = await postJson({ text: 'a'.repeat(50001) });
  assert.strictEqual(r.status, 413);
});

test('empty input 400', async () => {
  assert.strictEqual((await postJson({ text: '   ' })).status, 400);
  assert.strictEqual((await postJson({})).status, 400);
  assert.strictEqual((await upload('e.txt', Buffer.alloc(0))).status, 400);
});

test('no questions 400', async () => {
  assert.strictEqual((await postJson({ text: 'Just a statement.' })).status, 400);
});

test('missing API key without mock gives 503', async () => {
  const saved = { m: process.env.LLM_MOCK, k: process.env.LLM_API_KEY };
  process.env.LLM_MOCK = '0';
  delete process.env.LLM_API_KEY;
  try {
    const r = await postJson({ text: 'What is RCC?' });
    assert.strictEqual(r.status, 503);
    assert.match((await r.json()).error, /LLM_API_KEY/);
  } finally {
    process.env.LLM_MOCK = saved.m;
    if (saved.k !== undefined) process.env.LLM_API_KEY = saved.k;
  }
});

test('static files and traversal protection', async () => {
  const r = await fetch(base + '/');
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html; charset=utf-8/);
  const t = await fetch(base + '/..%2Fpackage.json');
  assert.ok([403, 404].includes(t.status));
  assert.strictEqual((await fetch(base + '/%2e%2e/package.json')).status === 200, false);
});
