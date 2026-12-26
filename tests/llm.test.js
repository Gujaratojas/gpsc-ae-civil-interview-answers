'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const zlib = require('node:zlib');
const { generateAnswers, parseModelJson } = require('../src/llm');
const { extractText, analyzeQuestions, splitQuestions } = require('../src/parser');
const { makeZip } = require('./helpers');
const { createServer, resetLimits } = require('../src/server');

// Fake OpenAI-compatible server. handler(callIndex, body, res) writes the response.
async function fake(handler) {
  let calls = 0;
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => handler(calls++, JSON.parse(b), res));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    srv,
    get calls() { return calls; },
    env: { LLM_API_KEY: 'k', LLM_BASE_URL: `http://127.0.0.1:${srv.address().port}/v1`, LLM_RETRY_DELAY_MS: '1', LLM_TIMEOUT_MS: '2000' },
    close: () => srv.close(),
  };
}
const reply = (res, content, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(status === 200 ? { choices: [{ message: { content } }] } : { error: 'x' }));
};
const userQs = (body) => JSON.parse(body.messages[1].content.split('\n')[1]);
const okFor = (body) => JSON.stringify(userQs(body).map((q) => ({ id: q.id, question: q.question, idealAnswer: 'ans ' + q.question, category: 'Technical' })));
const qs = (n) => Array.from({ length: n }, (_, i) => ({ question: 'Q' + i + ' text', candidateAnswer: '' }));

test('parseModelJson handles fences and wrapper objects', () => {
  assert.deepStrictEqual(parseModelJson('```json\n[{"a":1}]\n```'), [{ a: 1 }]);
  assert.deepStrictEqual(parseModelJson('{"answers":[{"a":1}]}'), [{ a: 1 }]);
  assert.throws(() => parseModelJson('nope'));
});

test('batches 12 questions into 3 calls and keeps order', async () => {
  const f = await fake((i, body, res) => reply(res, '```json\n' + okFor(body) + '\n```'));
  try {
    const out = await generateAnswers(qs(12), f.env);
    assert.strictEqual(f.calls, 3);
    assert.deepStrictEqual(out.map((o) => o.idealAnswer), qs(12).map((q) => 'ans ' + q.question));
  } finally { f.close(); }
});

test('reordered ids are matched by id', async () => {
  const f = await fake((i, body, res) => reply(res, JSON.stringify(JSON.parse(okFor(body)).reverse())));
  try {
    const out = await generateAnswers(qs(3), f.env);
    assert.deepStrictEqual(out.map((o) => o.question), qs(3).map((q) => q.question));
    assert.strictEqual(out[0].idealAnswer, 'ans Q0 text');
  } finally { f.close(); }
});

test('short array is retried, then succeeds', async () => {
  const f = await fake((i, body, res) => reply(res, i === 0 ? '[{"question":"x","idealAnswer":"y"}]' : okFor(body)));
  try {
    const out = await generateAnswers(qs(3), f.env);
    assert.strictEqual(f.calls, 2);
    assert.strictEqual(out.length, 3);
  } finally { f.close(); }
});

test('persistent short array fails with LLM_BAD_JSON, not blanks', async () => {
  const f = await fake((i, body, res) => reply(res, '[]'));
  try {
    await assert.rejects(generateAnswers(qs(2), f.env), { code: 'LLM_BAD_JSON' });
    assert.strictEqual(f.calls, 3);
  } finally { f.close(); }
});

test('bad JSON then success', async () => {
  const f = await fake((i, body, res) => reply(res, i === 0 ? 'sorry' : okFor(body)));
  try {
    assert.strictEqual((await generateAnswers(qs(1), f.env)).length, 1);
    assert.strictEqual(f.calls, 2);
  } finally { f.close(); }
});

test('429 and 500 are retried', async () => {
  const f = await fake((i, body, res) => (i === 0 ? reply(res, '', 429) : i === 1 ? reply(res, '', 500) : reply(res, okFor(body))));
  try {
    assert.strictEqual((await generateAnswers(qs(1), f.env)).length, 1);
    assert.strictEqual(f.calls, 3);
  } finally { f.close(); }
});

test('persistent 500 gives LLM_HTTP_500; 401 is not retried', async () => {
  let f = await fake((i, body, res) => reply(res, '', 500));
  try {
    await assert.rejects(generateAnswers(qs(1), f.env), { code: 'LLM_HTTP_500' });
    assert.strictEqual(f.calls, 3);
  } finally { f.close(); }
  f = await fake((i, body, res) => reply(res, '', 401));
  try {
    await assert.rejects(generateAnswers(qs(1), f.env), { code: 'LLM_HTTP_401' });
    assert.strictEqual(f.calls, 1);
  } finally { f.close(); }
});

test('timeout maps to LLM_TIMEOUT', async () => {
  const f = await fake(() => {});
  try {
    await assert.rejects(generateAnswers(qs(1), { ...f.env, LLM_TIMEOUT_MS: '100' }), { code: 'LLM_TIMEOUT' });
  } finally { f.srv.closeAllConnections(); f.close(); }
});

test('overall deadline stops the request', async () => {
  const f = await fake(() => {});
  try {
    await assert.rejects(generateAnswers(qs(1), { ...f.env, LLM_DEADLINE_MS: '100' }), { code: 'LLM_TIMEOUT' });
  } finally { f.srv.closeAllConnections(); f.close(); }
});

test('client abort stops further calls', async () => {
  const f = await fake(() => {});
  const ac = new AbortController();
  try {
    const p = generateAnswers(qs(20), f.env, { signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(p, { code: 'CLIENT_CLOSED' });
    assert.ok(f.calls <= 2);
  } finally { f.srv.closeAllConnections(); f.close(); }
});

test('unreachable provider maps to LLM_UNREACHABLE', async () => {
  await assert.rejects(generateAnswers(qs(1), { LLM_API_KEY: 'k', LLM_BASE_URL: 'http://127.0.0.1:1/v1' }), { code: 'LLM_UNREACHABLE' });
});

test('decompression bombs are rejected with 413', () => {
  const big = zlib.deflateRawSync(Buffer.alloc(12 * 1024 * 1024));
  assert.ok(big.length < 100000);
  const docx = makeZip([{ name: 'word/document.xml', data: Buffer.alloc(12 * 1024 * 1024), deflate: true }]);
  assert.throws(() => extractText(docx, 'a.docx'), { status: 413 });
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4\nstream\n'), zlib.deflateSync(Buffer.alloc(12 * 1024 * 1024)), Buffer.from('\nendstream\n')]);
  assert.throws(() => extractText(pdf, 'a.pdf'), { status: 413 });
});

test('chatter is not billed as questions; "A-frame" is not an answer label', () => {
  const r = splitQuestions('Board: What is RCC?\nCandidate: Reinforced concrete.\nA-frame structures are common.\nBoard: Thank you, you may go');
  assert.strictEqual(r.length, 1);
  assert.match(r[0].candidateAnswer, /A-frame/);
});

test('technical questions starting with chatter-like words are kept', () => {
  const r = splitQuestions('Board Member 1: Fine aggregate - explain its grading.\nBoard Member 2: Good curing practices, describe them\nBoard: Ok');
  assert.strictEqual(r.length, 2);
  assert.match(r[0].question, /^Fine aggregate/);
});

test('leading Okay/Alright does not drop short real questions', () => {
  const r = splitQuestions('Board Member 1: Okay, tell me about prestressed concrete losses\nBoard Member 2: Alright. Okay, thank you\nBoard Member 1: Okay,');
  assert.strictEqual(r.length, 1);
  assert.match(r[0].question, /prestressed concrete losses/);
});

test('server: BUSY 503 when concurrency cap is reached', async () => {
  const f = await fake((i, body, res) => { setTimeout(() => reply(res, okFor(body)), 300); });
  const saved = {};
  for (const [k, v] of Object.entries({ ...f.env, MAX_CONCURRENT: '1', LLM_MOCK: '' })) { saved[k] = process.env[k]; process.env[k] = v; }
  resetLimits();
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const post = () => fetch(`http://127.0.0.1:${server.address().port}/api/analyze`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'What is RCC?' }) });
  try {
    const first = post();
    await new Promise((r) => setTimeout(r, 100));
    const second = await post();
    assert.strictEqual(second.status, 503);
    assert.strictEqual((await second.json()).code, 'BUSY');
    assert.strictEqual((await first).status, 200);
  } finally {
    server.close();
    f.close();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    resetLimits();
  }
});

test('truncation is reported', () => {
  const many = Array.from({ length: 45 }, (_, i) => `What is item ${i}?`).join('\n');
  const r = analyzeQuestions(many);
  assert.strictEqual(r.questions.length, 40);
  assert.strictEqual(r.truncated, true);
  assert.strictEqual(analyzeQuestions('What is RCC?').truncated, false);
});

test('server: rate limit returns 429 and truncated flag is in the response', async () => {
  process.env.LLM_MOCK = '1';
  process.env.RATE_LIMIT_PER_MIN = '2';
  resetLimits();
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/api/analyze`;
  const post = (text) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  try {
    const many = Array.from({ length: 45 }, (_, i) => `What is item ${i}?`).join('\n');
    const r1 = await post(many);
    assert.strictEqual(r1.status, 200);
    assert.strictEqual((await r1.json()).truncated, true);
    assert.strictEqual((await post('What is RCC?')).status, 200);
    const r3 = await post('What is RCC?');
    assert.strictEqual(r3.status, 429);
    assert.strictEqual((await r3.json()).code, 'RATE_LIMITED');
  } finally {
    server.close();
    process.env.RATE_LIMIT_PER_MIN = '1000';
    resetLimits();
  }
});
