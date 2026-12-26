'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { loadEnv } = require('./env');
const { AppError } = require('./errors');
const { extractText, analyzeQuestions, MAX_QUESTIONS } = require('./parser');
const { parseMultipart, getBoundary } = require('./multipart');
const { generateAnswers } = require('./llm');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_TEXT_CHARS = 50000;
const ALLOWED_EXT = new Set(['.txt', '.pdf', '.docx']);

// Abuse protection for the paid LLM endpoint (in memory, per process).
const hits = new Map(); // ip -> [timestamps]
let active = 0;

function envInt(name, dflt) {
  const n = Number(process.env[name]);
  return n > 0 ? n : dflt;
}

function checkRate(ip) {
  const now = Date.now();
  const windowMs = 60000;
  const list = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  if (list.length >= envInt('RATE_LIMIT_PER_MIN', 10)) {
    hits.set(ip, list);
    throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Please wait a minute. / ઘણી વિનંતીઓ. એક મિનિટ રાહ જુઓ.');
  }
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
  }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function maxUploadBytes() {
  const mb = Number(process.env.MAX_UPLOAD_MB);
  return (mb > 0 ? mb : 5) * 1024 * 1024;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (declared > limit) return reject(tooLarge());
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        chunks.length = 0;
        req.removeAllListeners('data');
        req.resume();
        return reject(tooLarge());
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function tooLarge() {
  return new AppError(413, 'TOO_LARGE', 'File or text is too large. / ફાઇલ અથવા લખાણ ખૂબ મોટું છે.');
}

async function handleAnalyze(req, res) {
  checkRate(req.socket.remoteAddress || 'unknown');
  if (active >= envInt('MAX_CONCURRENT', 3)) {
    throw new AppError(503, 'BUSY', 'Server is busy. Try again shortly. / સર્વર વ્યસ્ત છે. થોડી વારમાં ફરી પ્રયાસ કરો.');
  }
  active++;
  try {
    await analyze(req, res);
  } finally {
    active--;
  }
}

async function analyze(req, res) {
  const ctype = String(req.headers['content-type'] || '');
  const limit = maxUploadBytes();
  let text;
  if (/^multipart\/form-data/i.test(ctype)) {
    const body = await readBody(req, limit + 64 * 1024);
    const parts = parseMultipart(body, getBoundary(ctype));
    const filePart = parts.find((p) => p.name === 'file' && p.filename !== undefined);
    if (!filePart || !filePart.filename) {
      throw new AppError(400, 'NO_INPUT', 'No file provided. / કોઈ ફાઇલ આપી નથી.');
    }
    const ext = path.extname(filePart.filename).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) {
      throw new AppError(415, 'UNSUPPORTED_TYPE', 'Unsupported file type. Use .txt, .docx or .pdf. / અસમર્થિત ફાઇલ પ્રકાર. .txt, .docx અથવા .pdf વાપરો.');
    }
    if (filePart.data.length > limit) throw tooLarge();
    if (filePart.data.length === 0) throw new AppError(400, 'EMPTY', 'The file is empty. / ફાઇલ ખાલી છે.');
    text = extractText(filePart.data, filePart.filename);
  } else if (/^application\/json/i.test(ctype)) {
    const body = await readBody(req, 4 * MAX_TEXT_CHARS);
    let json;
    try { json = JSON.parse(body.toString('utf8')); } catch {
      throw new AppError(400, 'BAD_JSON', 'Invalid JSON. / અમાન્ય JSON.');
    }
    if (!json || typeof json.text !== 'string') {
      throw new AppError(400, 'NO_INPUT', 'Field "text" is required. / "text" ફીલ્ડ જરૂરી છે.');
    }
    if (json.text.length > MAX_TEXT_CHARS) throw tooLarge();
    text = json.text;
  } else {
    throw new AppError(415, 'UNSUPPORTED_TYPE', 'Send multipart/form-data or JSON. / multipart/form-data અથવા JSON મોકલો.');
  }

  if (!text || !text.trim()) {
    throw new AppError(400, 'EMPTY', 'Input is empty. / ઇનપુટ ખાલી છે.');
  }
  if (text.length > MAX_TEXT_CHARS) throw tooLarge();
  const { questions: found, truncated } = analyzeQuestions(text);
  if (found.length === 0) {
    throw new AppError(400, 'NO_QUESTIONS', 'No questions were detected in the transcript. / ટ્રાન્સ્ક્રિપ્ટમાં કોઈ પ્રશ્ન મળ્યો નથી.');
  }
  const ac = new AbortController();
  const onClose = () => { if (!res.writableFinished) ac.abort(); };
  res.on('close', onClose);
  let answers;
  try {
    answers = await generateAnswers(found, process.env, { signal: ac.signal });
  } finally {
    res.off('close', onClose);
  }
  if (ac.signal.aborted) return;
  sendJson(res, 200, {
    truncated,
    maxQuestions: MAX_QUESTIONS,
    questions: found.map((q, i) => ({
      question: q.question,
      candidateAnswer: q.candidateAnswer,
      idealAnswer: answers[i].idealAnswer,
      category: answers[i].category,
    })),
  });
}

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return sendJson(res, 400, { error: 'Bad path' }); }
  if (rel.includes('\0')) return sendJson(res, 400, { error: 'Bad path' });
  if (rel === '/' ) rel = '/index.html';
  const file = path.resolve(PUBLIC_DIR, '.' + rel);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'Not found' });
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

async function handler(req, res) {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/api/health' && req.method === 'GET') return sendJson(res, 200, { status: 'ok' });
    if (pathname === '/api/analyze') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
      return await handleAnalyze(req, res);
    }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
    return sendJson(res, 405, { error: 'Method not allowed' });
  } catch (e) {
    if (e instanceof AppError) return sendJson(res, e.status, { error: e.message, code: e.code });
    console.error('Unexpected error:', e && e.name); // never log transcript or key
    return sendJson(res, 500, { error: 'Internal error. / આંતરિક ભૂલ.', code: 'INTERNAL' });
  }
}

function createServer() {
  return http.createServer(handler);
}

if (require.main === module) {
  loadEnv();
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '127.0.0.1';
  createServer().listen(port, host, () => console.log(`Listening on http://${host}:${port}`));
}

module.exports = { createServer, handler, resetLimits: () => { hits.clear(); } };
