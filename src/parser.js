'use strict';
const zlib = require('node:zlib');
const path = require('node:path');
const { AppError } = require('./errors');

const MAX_QUESTIONS = 40;
const MAX_INFLATED = 10 * 1024 * 1024;

function tooBig() {
  return new AppError(413, 'TOO_LARGE', 'File content is too large once decompressed. / ફાઇલની સામગ્રી ખૂબ મોટી છે.');
}

function isLimit(e) {
  return e && e.code === 'ERR_BUFFER_TOO_LARGE';
}
const PASTE_HINT =
  'Please paste the transcript text or upload a .txt or .docx file. / ' +
  'કૃપા કરીને ટ્રાન્સ્ક્રિપ્ટનો લખાણ પેસ્ટ કરો અથવા .txt અથવા .docx ફાઇલ અપલોડ કરો.';

// ---------- XML helpers ----------
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (m, e) => {
    switch (e) {
      case 'lt': return '<';
      case 'gt': return '>';
      case 'amp': return '&';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try { return String.fromCodePoint(cp); } catch { return m; }
      }
    }
  });
}

// ---------- minimal ZIP reader ----------
function readZipEntry(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    if (name === wanted) {
      if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error('bad local header');
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.slice(start, start + csize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_INFLATED });
      throw new Error('unsupported compression');
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

function extractDocx(buf) {
  let xml;
  try {
    const entry = readZipEntry(buf, 'word/document.xml');
    if (!entry) throw new Error('missing document.xml');
    xml = entry.toString('utf8');
  } catch (e) {
    if (isLimit(e)) throw tooBig();
    throw new AppError(400, 'BAD_DOCX', 'Could not read this .docx file. / આ .docx ફાઇલ વાંચી શકાઈ નથી. ' + PASTE_HINT);
  }
  const paras = xml.split(/<\/w:p>/);
  const lines = [];
  for (const para of paras) {
    let line = '';
    const re = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g;
    let m;
    while ((m = re.exec(para))) {
      if (m[1] !== undefined) line += decodeEntities(m[1]);
      else if (m[0].startsWith('<w:tab')) line += '\t';
      else line += '\n';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

// ---------- best-effort PDF ----------
function pdfLiteral(s) {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\\') { out.push(c.charCodeAt(0) & 0xff); continue; }
    const n = s[++i];
    if (n === undefined) break;
    const map = { n: 10, r: 13, t: 9, b: 8, f: 12 };
    if (n in map) out.push(map[n]);
    else if (/[0-7]/.test(n)) {
      let o = n;
      while (o.length < 3 && /[0-7]/.test(s[i + 1] || '')) o += s[++i];
      out.push(parseInt(o, 8) & 0xff);
    } else if (n === '\n' || n === '\r') { if (n === '\r' && s[i + 1] === '\n') i++; }
    else out.push(n.charCodeAt(0) & 0xff);
  }
  return decodePdfBytes(Buffer.from(out));
}

function decodePdfBytes(b) {
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return b.slice(2).swap16().toString('utf16le');
  if (b.length >= 4 && b.length % 2 === 0 && b.filter((x, i) => i % 2 === 0 && x === 0).length > b.length / 4) {
    return Buffer.from(b).swap16().toString('utf16le');
  }
  return b.toString('latin1');
}

function pdfHex(h) {
  let hex = h.replace(/\s+/g, '');
  if (hex.length % 2) hex += '0';
  return decodePdfBytes(Buffer.from(hex, 'hex'));
}

function extractPdf(buf) {
  const latin = buf.toString('latin1');
  const re = /stream\r?\n/g;
  let m;
  const chunks = [];
  let total = 0;
  while ((m = re.exec(latin))) {
    const start = m.index + m[0].length;
    const end = latin.indexOf('endstream', start);
    if (end < 0) break;
    const raw = buf.slice(start, end);
    re.lastIndex = end;
    let content;
    const opts = { maxOutputLength: MAX_INFLATED };
    try { content = zlib.inflateSync(raw, opts); } catch (e) {
      if (isLimit(e)) throw tooBig();
      try { content = zlib.inflateSync(raw.slice(0, Math.max(0, raw.length - 1)), opts); } catch (e2) {
        if (isLimit(e2)) throw tooBig();
        content = raw;
      }
    }
    total += content.length;
    if (total > MAX_INFLATED) throw tooBig();
    const s = content.toString('latin1');
    if (!/\b(Tj|TJ)\b/.test(s)) continue;
    const tok = /\[((?:\\[\s\S]|[^\]\\])*)\]\s*TJ|(\((?:\\[\s\S]|[^\\)])*\)|<[0-9A-Fa-f\s]*>)\s*(?:Tj|'|")|\bET\b/g;
    let t;
    let text = '';
    while ((t = tok.exec(s))) {
      if (t[1] !== undefined) {
        const item = /\(((?:\\[\s\S]|[^\\)])*)\)|<([0-9A-Fa-f\s]*)>|(-?\d+(?:\.\d+)?)/g;
        let i;
        while ((i = item.exec(t[1]))) {
          if (i[1] !== undefined) text += pdfLiteral(i[1]);
          else if (i[2] !== undefined) text += pdfHex(i[2]);
          else if (parseFloat(i[3]) < -200) text += ' ';
        }
        text += '\n';
      } else if (t[2] !== undefined) {
        text += (t[2][0] === '(' ? pdfLiteral(t[2].slice(1, -1)) : pdfHex(t[2].slice(1, -1))) + '\n';
      } else {
        text += '\n';
      }
    }
    chunks.push(text);
  }
  const out = chunks.join('\n').replace(/\u0000/g, '').replace(/\n{3,}/g, '\n\n').trim();
  if (out.replace(/\s/g, '').length < 20) {
    throw new AppError(422, 'PDF_NO_TEXT', 'Could not extract text from this PDF. / આ PDF માંથી લખાણ મળ્યું નથી. ' + PASTE_HINT);
  }
  return out;
}

// ---------- public: extractText ----------
function extractText(buffer, filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (ext === '.txt') return buffer.toString('utf8').replace(/^\uFEFF/, '');
  if (ext === '.docx') return extractDocx(buffer);
  if (ext === '.pdf') return extractPdf(buffer);
  throw new AppError(415, 'UNSUPPORTED_TYPE', 'Unsupported file type. Use .txt, .docx or .pdf. / અસમર્થિત ફાઇલ પ્રકાર. .txt, .docx અથવા .pdf વાપરો.');
}

// ---------- public: splitQuestions ----------
const Q_LABEL = /^\s*(?:board(?:\s*member)?|member|chair(?:man|person)?|panel(?:ist)?|interviewer|question|q|પ્રશ્ન|બોર્ડ|સભ્ય|અધ્યક્ષ|ચેરમેન)\s*\d*\s*[:：\-–—]\s*(.*)$/i;
const A_LABEL = /^\s*(?:(?:candidate|answer|ans|ઉમેદવાર|જવાબ|ઉત્તર)\s*\d*\s*[:：\-–—]|a\s*\d*\s*[:：])\s*(.*)$/i;
// Interviewer pleasantries that carry no question (only checked when there is no question mark).
const CHATTER = /^(?:thank|thanks|okay|alright|all right|you may|you can go|please (?:sit|take|go)|sit down|welcome|that'?s all|that is all|best of luck|આભાર|ધન્યવાદ|બેસો|તમે જઈ શકો)/i;

function isChatter(q) {
  if (/[?？]/.test(q)) return false;
  if (q.split(/\s+/).length < 2) return true;
  // Strip leading discourse markers ("Okay,", "Alright.") so a short real question after one is kept.
  const r = q.replace(/^(?:(?:okay|ok|alright|all right)\b[\s,.!:;\-–—]*)+/i, '').trim();
  if (!r) return true;
  return CHATTER.test(r) && r.split(/\s+/).length < 8;
}
const NUMBERED = /^\s*(?:Q\.?\s*)?\d+\s*[.)]\s+(.*)$/i;

function clean(s) {
  return s.replace(/\s+/g, ' ').trim();
}

function analyzeQuestions(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const hasLabels = lines.some((l) => Q_LABEL.test(l));
  const items = [];
  let cur = null;
  let mode = null; // 'q' | 'a'

  if (hasLabels) {
    for (const line of lines) {
      let m;
      if ((m = Q_LABEL.exec(line))) {
        cur = { question: m[1], candidateAnswer: '' };
        items.push(cur);
        mode = 'q';
      } else if ((m = A_LABEL.exec(line))) {
        if (cur) { cur.candidateAnswer += ' ' + m[1]; mode = 'a'; }
      } else if (cur && line.trim()) {
        if (mode === 'a') cur.candidateAnswer += ' ' + line;
        else cur.question += ' ' + line;
      }
    }
  } else {
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      const m = NUMBERED.exec(t);
      const isQ = m || /[?？]\s*$/.test(t);
      let a;
      if (isQ) {
        cur = { question: m ? m[1] : t, candidateAnswer: '' };
        items.push(cur);
        mode = 'q';
      } else if ((a = A_LABEL.exec(t)) && cur) {
        cur.candidateAnswer += ' ' + a[1];
        mode = 'a';
      } else if (cur && mode === 'a') {
        cur.candidateAnswer += ' ' + t;
      }
    }
  }

  const seen = new Set();
  const out = [];
  for (const it of items) {
    const question = clean(it.question);
    if (question.replace(/[^\p{L}\p{N}]/gu, '').length < 4) continue;
    const key = question.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (hasLabels && isChatter(question)) continue;
    if (out.length >= MAX_QUESTIONS) return { questions: out, truncated: true };
    out.push({ question, candidateAnswer: clean(it.candidateAnswer) });
  }
  return { questions: out, truncated: false };
}

function splitQuestions(text) {
  return analyzeQuestions(text).questions;
}

module.exports = { extractText, splitQuestions, analyzeQuestions, readZipEntry, MAX_QUESTIONS };
