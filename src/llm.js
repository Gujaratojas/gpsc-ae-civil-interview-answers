'use strict';
const { AppError } = require('./errors');
const { SYSTEM_PROMPT, buildUserPrompt } = require('./prompt');

const BATCH_SIZE = 5;
const CONCURRENCY = 2;
const MAX_ATTEMPTS = 3;

const HR_RE = /introduc|yourself|strength|weakness|hobb|why gpsc|why do you want|family|tell me about|પરિચય|શોખ|કુટુંબ|તમારા વિશે/i;

function mockAnswer(q) {
  const hr = HR_RE.test(q.question);
  const feedback = q.candidateAnswer ? '\n\nપ્રતિભાવ: તમારો જવાબ સારો છે; concept વધુ સ્પષ્ટ કરો અને IS code નો ઉલ્લેખ કરો.' : '';
  if (hr) {
    return {
      question: q.question,
      category: 'HR',
      idealAnswer:
        'નમસ્તે સર/મેડમ. હું civil engineering નો સ્નાતક છું અને public service માં યોગદાન આપવા માંગુ છું. મારી શક્તિ શીખવાની ઇચ્છા, ટીમવર્ક અને site પર જવાબદારી નિભાવવાની ક્ષમતા છે.' + feedback,
    };
  }
  return {
    question: q.question,
    category: 'Technical',
    idealAnswer:
      'પરિચય: આ વિષય civil engineering માં મહત્વનો છે.\n' +
      '• મુખ્ય મુદ્દા: concrete ની strength, RCC design અને IS 456 ની જોગવાઈઓ ધ્યાનમાં લેવી.\n' +
      '• Slump test દ્વારા workability તપાસાય છે; M25 grade માટે IS 10262 મુજબ mix design થાય છે.\n' +
      '• ઉદાહરણ: bearing capacity ની ચકાસણી foundation design પહેલાં જરૂરી છે.' + feedback,
  };
}

function parseModelJson(text) {
  let s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const a = s.indexOf('[');
  const b = s.lastIndexOf(']');
  if (a >= 0 && b > a) s = s.slice(a, b + 1);
  const data = JSON.parse(s);
  const arr = Array.isArray(data) ? data : data && Array.isArray(data.answers) ? data.answers : null;
  if (!arr) throw new Error('not an array');
  return arr;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

// signal: overall signal (client disconnect or request deadline). clientGone: client-only signal.
async function callOnce(batch, env, signal, clientGone) {
  const base = (env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const timeout = Number(env.LLM_TIMEOUT_MS) || 60000;
  let res;
  try {
    res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.LLM_API_KEY },
      body: JSON.stringify({
        model: env.LLM_MODEL || 'gpt-4o-mini',
        temperature: 0.3,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(batch) },
        ],
      }),
      signal: AbortSignal.any([AbortSignal.timeout(timeout), signal]),
    });
  } catch (e) {
    if (clientGone && clientGone.aborted) throw new AppError(499, 'CLIENT_CLOSED', 'Client closed the request.');
    const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new AppError(504, timedOut ? 'LLM_TIMEOUT' : 'LLM_UNREACHABLE',
      (timedOut ? 'The AI service timed out. / AI સેવાએ સમયસર જવાબ આપ્યો નથી.' : 'Could not reach the AI service. / AI સેવા સુધી પહોંચી શકાયું નથી.'));
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    const err = new AppError(502, 'LLM_HTTP_' + res.status, `AI service error (${res.status}). / AI સેવામાં ભૂલ (${res.status}).`);
    err.transient = res.status === 429 || res.status >= 500;
    throw err;
  }
  const json = await res.json().catch(() => null);
  return json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
}

function badAnswer() {
  const err = new AppError(502, 'LLM_BAD_JSON', 'The AI returned an unreadable answer. Please try again. / AI નો જવાબ વાંચી શકાયો નથી. ફરી પ્રયાસ કરો.');
  err.transient = true;
  return err;
}

// Match model items to input questions by "id" (index in batch); fall back to
// position only when the array length matches. Throws when any answer is missing or empty.
function alignAnswers(batch, arr) {
  const hasIds = arr.every((x) => x && Number.isInteger(x.id));
  if (!hasIds && arr.length !== batch.length) throw badAnswer();
  return batch.map((q, i) => {
    const hit = hasIds ? arr.find((x) => x.id === i) : arr[i];
    if (!hit || typeof hit.idealAnswer !== 'string' || !hit.idealAnswer.trim()) throw badAnswer();
    return {
      question: q.question,
      idealAnswer: hit.idealAnswer,
      category: typeof hit.category === 'string' ? hit.category : 'General',
    };
  });
}

async function answerBatch(batch, env, signal, clientGone) {
  const baseDelay = env.LLM_RETRY_DELAY_MS !== undefined ? Number(env.LLM_RETRY_DELAY_MS) : 1000;
  let lastErr;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(baseDelay * 2 ** (attempt - 1), signal);
    try {
      const content = await callOnce(batch, env, signal, clientGone);
      let arr;
      try { arr = parseModelJson(content); } catch { throw badAnswer(); }
      return alignAnswers(batch, arr);
    } catch (e) {
      if (!(e instanceof AppError) || !e.transient) throw e;
      lastErr = e;
    }
  }
  throw lastErr;
}

// Returns [{question, idealAnswer, category}] in input order.
// opts.signal: abort when the client disconnects.
async function generateAnswers(questions, env = process.env, opts = {}) {
  if (env.LLM_MOCK === '1') return questions.map(mockAnswer);
  if (!env.LLM_API_KEY) {
    throw new AppError(503, 'LLM_KEY_MISSING', 'Server is not configured: LLM_API_KEY is missing. / સર્વર ગોઠવાયેલ નથી: LLM_API_KEY ખૂટે છે.');
  }
  const deadline = Number(env.LLM_DEADLINE_MS) || 180000;
  const clientGone = opts.signal;
  const signals = [AbortSignal.timeout(deadline)];
  if (clientGone) signals.push(clientGone);
  const signal = AbortSignal.any(signals);

  const batches = [];
  for (let i = 0; i < questions.length; i += BATCH_SIZE) batches.push(questions.slice(i, i + BATCH_SIZE));
  const results = new Array(batches.length);
  let next = 0;
  let failure = null;
  const worker = async () => {
    while (!failure && next < batches.length) {
      const idx = next++;
      try {
        results[idx] = await answerBatch(batches[idx], env, signal, clientGone);
      } catch (e) {
        failure = failure || e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));
  if (failure) throw failure;
  return results.flat();
}

module.exports = { generateAnswers, parseModelJson };
