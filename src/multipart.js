'use strict';
const { AppError } = require('./errors');

function getBoundary(contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  return m ? m[1] || m[2] : null;
}

// Parses a complete multipart/form-data body. Returns [{name, filename, contentType, data}].
function parseMultipart(body, boundary) {
  if (!boundary) throw new AppError(400, 'BAD_MULTIPART', 'Invalid upload / અમાન્ય અપલોડ.');
  const delim = Buffer.from('--' + boundary);
  const parts = [];
  let pos = body.indexOf(delim);
  if (pos < 0) throw new AppError(400, 'BAD_MULTIPART', 'Invalid upload / અમાન્ય અપલોડ.');
  for (;;) {
    pos += delim.length;
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break; // closing --
    if (body[pos] === 0x0d) pos += 2;
    else if (body[pos] === 0x0a) pos += 1;
    const headerEnd = body.indexOf('\r\n\r\n', pos);
    if (headerEnd < 0) break;
    const headers = body.slice(pos, headerEnd).toString('utf8');
    const next = body.indexOf(Buffer.from('\r\n--' + boundary), headerEnd + 4);
    if (next < 0) break;
    const data = body.slice(headerEnd + 4, next);
    const disp = /content-disposition:[^\r\n]*/i.exec(headers);
    const name = disp && /\bname="([^"]*)"/i.exec(disp[0]);
    const fn = disp && /\bfilename="([^"]*)"/i.exec(disp[0]);
    const ct = /content-type:\s*([^\r\n]+)/i.exec(headers);
    parts.push({
      name: name ? name[1] : '',
      filename: fn ? fn[1] : undefined,
      contentType: ct ? ct[1].trim() : undefined,
      data,
    });
    pos = next + 2; // at "--boundary"
  }
  return parts;
}

module.exports = { parseMultipart, getBoundary };
