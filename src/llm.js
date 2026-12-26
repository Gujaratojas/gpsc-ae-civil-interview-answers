'use strict';
const { AppError } = require('./errors');
const { SYSTEM_PROMPT, buildUserPrompt } = require('./prompt');

const BATCH_SIZE = 5;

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

async function callOnce(batch, env) {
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
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new AppError(504, timedOut ? 'LLM_TIMEOUT' : 'LLM_UNREACHABLE',
      (timedOut ? 'The AI service timed out. / AI સેવાએ સમયસર જવાબ આપ્યો નથી.' : 'Could not reach the AI service. / AI સેવા સુધી પહોંચી શકાયું નથી.'));
  }
  if (!res.ok) {
    throw new AppError(502, 'LLM_HTTP_' + res.status, `AI service error (${res.status}). / AI સેવામાં ભૂલ (${res.status}).`);
  }
  const json = await res.json().catch(() => null);
  return json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
}

async function answerBatch(batch, env) {
  let arr;
  for (let attempt = 0; attempt < 2; attempt++) {
    const content = await callOnce(batch, env);
    try {
      arr = parseModelJson(content);
      break;
    } catch {
      if (attempt === 1) throw new AppError(502, 'LLM_BAD_JSON', 'The AI returned an unreadable answer. Please try again. / AI નો જવાબ વાંચી શકાયો નથી. ફરી પ્રયાસ કરો.');
    }
  }
  return batch.map((q, i) => {
    const hit = arr[i] || arr.find((x) => x && x.question === q.question) || {};
    return {
      question: q.question,
      idealAnswer: typeof hit.idealAnswer === 'string' ? hit.idealAnswer : '',
      category: typeof hit.category === 'string' ? hit.category : 'General',
    };
  });
}

// Returns [{question, idealAnswer, category}] in input order.
async function generateAnswers(questions, env = process.env) {
  if (env.LLM_MOCK === '1') return questions.map(mockAnswer);
  if (!env.LLM_API_KEY) {
    throw new AppError(503, 'LLM_KEY_MISSING', 'Server is not configured: LLM_API_KEY is missing. / સર્વર ગોઠવાયેલ નથી: LLM_API_KEY ખૂટે છે.');
  }
  const out = [];
  for (let i = 0; i < questions.length; i += BATCH_SIZE) {
    out.push(...(await answerBatch(questions.slice(i, i + BATCH_SIZE), env)));
  }
  return out;
}

module.exports = { generateAnswers, parseModelJson };
