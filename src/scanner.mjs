// scanl-ts: single-pass, linear-time PostgreSQL SQL scanner.
//
// Written from the public PostgreSQL lexical-structure documentation
// ("SQL Syntax > Lexical Structure") and the public scan.l rule set.
// Every lexeme is recognised with a sticky (/y) regular expression or a
// forward-only search, so each input character is examined a bounded number
// of times. See FAILURE_MODES.md for the guarantees and their limits.

const WS_RE = /[ \t\n\r\f\v]+/y;
const HSPACE_RE = /[ \t\f\v]*/y;
const SPACE_RE = /[ \t\n\r\f\v]*/y;
const IDENT_RE = /[A-Za-z_\u0080-\uffff][A-Za-z_0-9$\u0080-\uffff]*/y;
const DOLQ_RE = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z_0-9\u0080-\uffff]*)?\$/y;
const DIGITS_RE = /[0-9][0-9_]*/y;
const HEX_RUN_RE = /[0-9A-Fa-f_]*/y;
const OCT_RUN_RE = /[0-7_]*/y;
const BIN_RUN_RE = /[01_]*/y;
const OPS_RE = /[~!@#^&|`?+\-*/%<>=]+/y;
const OP_CHARS = new Set([...'~!@#^&|`?+-*/%<>='].map((ch) => ch.charCodeAt(0)));
const UESCAPE_RE =/uescape(?![A-Za-z_0-9$\u0080-\uffff])/iy;

const NEWLINE_SEARCH = /[\n\r]/g;
const COMMENT_SEARCH = /\/\*|\*\//g;
const CUT_SEARCH = /\/\*|--/g;
const SPECIAL_SEARCH = /[~!@#^&|`?%]/g;
const QUOTE_SEARCH = /'/g;
const QUOTE_BS_SEARCH = /['\\]/g;
const DQUOTE_SEARCH = /"/g;

const UTF8 = new TextEncoder();
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });

export class ScanError extends Error {
  constructor(code, message, where) {
    super(`${message} (line ${where.line}, column ${where.col})`);
    this.name = 'ScanError';
    this.code = code;
    this.reason = message;
    this.offset = where.offset;
    this.byteOffset = where.byteOffset;
    this.line = where.line;
    this.col = where.col;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.reason,
      offset: this.offset,
      byteOffset: this.byteOffset,
      line: this.line,
      col: this.col,
    };
  }
}

function isIdentStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 0x80;
}

function isIdentCont(c) {
  return isIdentStart(c) || (c >= 48 && c <= 57) || c === 36;
}

function isDigit(c) {
  return c >= 48 && c <= 57;
}

function isHexChar(ch) {
  return ch !== undefined && /^[0-9A-Fa-f]$/.test(ch);
}

function isPlusMinus(c) {
  return c === 43 || c === 45;
}

function downcaseAscii(s) {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

function badDigitRun(run) {
  return run.endsWith('_') || run.includes('__');
}

const SIMPLE_ESCAPES = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

/**
 * Low-level scanner. Calls `emit(token)` for every token, in order, ending
 * with an `eof` token. Throws ScanError on the first lexical error.
 */
export function lex(text, options = {}, emit) {
  if (typeof text !== 'string') throw new TypeError('lex: text must be a string');
  if (typeof emit !== 'function') throw new TypeError('lex: emit must be a function');
  const includeTrivia = options.includeTrivia !== false;
  const scs = options.standardConformingStrings !== false;
  const t = text;
  const n = t.length;

  // Incremental position cursor: only ever moves forward, so the total
  // line/column/byte bookkeeping is O(n).
  let cPos = 0;
  let cByte = 0;
  let cLine = 1;
  let cCol = 1;

  function advance(target) {
    let pos = cPos;
    let byte = cByte;
    let line = cLine;
    let col = cCol;
    while (pos < target) {
      const c = t.charCodeAt(pos);
      if (c === 13) {
        line++;
        col = 1;
        byte++;
      } else if (c === 10) {
        if (pos === 0 || t.charCodeAt(pos - 1) !== 13) line++;
        col = 1;
        byte++;
      } else {
        col++;
        if (c < 0x80) byte++;
        else if (c < 0x800) byte += 2;
        else if (c >= 0xd800 && c <= 0xdbff && pos + 1 < n && (t.charCodeAt(pos + 1) & 0xfc00) === 0xdc00) {
          byte += 4;
          pos++;
        } else byte += 3;
      }
      pos++;
    }
    cPos = pos;
    cByte = byte;
    cLine = line;
    cCol = col;
  }

  function where(pos) {
    if (pos > cPos) advance(pos);
    return { offset: cPos, byteOffset: cByte, line: cLine, col: cCol };
  }

  function fail(code, message, pos) {
    throw new ScanError(code, message, where(pos));
  }

  function push(type, start, end, extra) {
    if (start > cPos) advance(start);
    const byteStart = cByte;
    const line = cLine;
    const col = cCol;
    advance(end);
    const tok = {
      type,
      text: t.slice(start, end),
      start,
      end,
      byteStart,
      byteEnd: cByte,
      line,
      col,
      endLine: cLine,
      endCol: cCol,
    };
    if (extra) Object.assign(tok, extra);
    emit(tok);
  }

  function findNewline(i) {
    NEWLINE_SEARCH.lastIndex = i;
    const m = NEWLINE_SEARCH.exec(t);
    return m ? m.index : n;
  }

  // Nested /* ... */ comment. Returns the index just past the final "*/".
  function blockCommentEnd(p) {
    let depth = 1;
    let i = p + 2;
    while (depth > 0) {
      COMMENT_SEARCH.lastIndex = i;
      const m = COMMENT_SEARCH.exec(t);
      if (!m) fail('UNTERMINATED_BLOCK_COMMENT', 'unterminated /* comment', p);
      i = m.index + 2;
      depth += m[0] === '/*' ? 1 : -1;
    }
    return i;
  }

  // quotecontinue: whitespace containing at least one newline (line comments
  // allowed), then another quote. Returns the index after that quote, or -1.
  function quoteContinue(i) {
    for (;;) {
      HSPACE_RE.lastIndex = i;
      i += HSPACE_RE.exec(t)[0].length;
      if (t.charCodeAt(i) === 45 && t.charCodeAt(i + 1) === 45) {
        i = findNewline(i);
        continue;
      }
      break;
    }
    const nl = t.charCodeAt(i);
    if (nl !== 10 && nl !== 13) return -1;
    i++;
    for (;;) {
      SPACE_RE.lastIndex = i;
      i += SPACE_RE.exec(t)[0].length;
      if (t.charCodeAt(i) === 45 && t.charCodeAt(i + 1) === 45) {
        const e = findNewline(i);
        if (e >= n) return -1;
        i = e + 1;
        continue;
      }
      break;
    }
    return t.charCodeAt(i) === 39 ? i + 1 : -1;
  }

  // Scan a quoted literal body starting just after its opening quote.
  // Returns { end, segs } where segs are the raw [start, end) body ranges of
  // the literal and of every newline-separated continuation.
  function scanQuoted(bodyStart, backslashEscapes, openPos) {
    const segs = [];
    let segStart = bodyStart;
    let i = bodyStart;
    const search = backslashEscapes ? QUOTE_BS_SEARCH : QUOTE_SEARCH;
    for (;;) {
      search.lastIndex = i;
      const m = search.exec(t);
      if (!m) fail('UNTERMINATED_QUOTED_STRING', 'unterminated quoted string', openPos);
      const k = m.index;
      if (t.charCodeAt(k) === 92) {
        if (k + 1 >= n) fail('UNTERMINATED_QUOTED_STRING', 'unterminated quoted string', openPos);
        i = k + 2;
        continue;
      }
      if (t.charCodeAt(k + 1) === 39) {
        i = k + 2;
        continue;
      }
      segs.push([segStart, k]);
      const next = quoteContinue(k + 1);
      if (next < 0) return { end: k + 1, segs };
      segStart = i = next;
    }
  }

  function rawJoin(segs) {
    let s = '';
    for (const [a, b] of segs) s += t.slice(a, b);
    return s;
  }

  function skipTrivia(i) {
    for (;;) {
      WS_RE.lastIndex = i;
      const m = WS_RE.exec(t);
      if (m) {
        i += m[0].length;
        continue;
      }
      const c = t.charCodeAt(i);
      if (c === 45 && t.charCodeAt(i + 1) === 45) {
        i = findNewline(i);
        continue;
      }
      if (c === 47 && t.charCodeAt(i + 1) === 42) {
        i = blockCommentEnd(i);
        continue;
      }
      return i;
    }
  }

  // Optional "UESCAPE 'c'" after a U& literal (looked ahead, not consumed).
  function lookUescape(endPos) {
    const kw = skipTrivia(endPos);
    UESCAPE_RE.lastIndex = kw;
    if (!UESCAPE_RE.test(t)) return '\\';
    const q = skipTrivia(kw + 7);
    if (t.charCodeAt(q) !== 39) {
      fail('INVALID_UESCAPE', 'UESCAPE must be followed by a simple string literal', kw);
    }
    const r = scanQuoted(q + 1, !scs, q);
    const ch = rawJoin(r.segs).replace(/''/g, "'");
    if (ch.length !== 1 || ch.charCodeAt(0) >= 0x80 || /[0-9A-Fa-f+'" \t\n\r\f\v]/.test(ch)) {
      fail('INVALID_UESCAPE', 'invalid Unicode escape character', q);
    }
    return ch;
  }

  function decodeUnicode(raw, esc, pos) {
    const out = [];
    let run = 0;
    let i = 0;
    const bad = (msg) => fail('INVALID_UNICODE_ESCAPE', msg, pos);
    const readEscape = (k) => {
      if (raw[k + 1] === '+') {
        const h = raw.slice(k + 2, k + 8);
        if (!/^[0-9A-Fa-f]{6}$/.test(h)) return null;
        return { cp: parseInt(h, 16), next: k + 8 };
      }
      const h = raw.slice(k + 1, k + 5);
      if (!/^[0-9A-Fa-f]{4}$/.test(h)) return null;
      return { cp: parseInt(h, 16), next: k + 5 };
    };
    for (;;) {
      const k = raw.indexOf(esc, i);
      if (k < 0) break;
      out.push(raw.slice(run, k));
      if (raw[k + 1] === esc) {
        out.push(esc);
        i = run = k + 2;
        continue;
      }
      const e = readEscape(k);
      if (!e) bad('invalid Unicode escape');
      let { cp, next } = e;
      if (cp >= 0xd800 && cp <= 0xdbff) {
        const lo = raw[next] === esc ? readEscape(next) : null;
        if (!lo || lo.cp < 0xdc00 || lo.cp > 0xdfff) bad('invalid Unicode surrogate pair');
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo.cp - 0xdc00);
        next = lo.next;
      } else if (cp >= 0xdc00 && cp <= 0xdfff) {
        bad('invalid Unicode surrogate pair');
      }
      if (cp === 0 || cp > 0x10ffff) bad('invalid Unicode escape value');
      out.push(String.fromCodePoint(cp));
      i = run = next;
    }
    out.push(raw.slice(run));
    return out.join('');
  }

  // C-style escapes for E'...' strings. Bytes from octal and hex escapes are
  // assembled first and the whole value must then be valid UTF-8.
  function decodeEscapes(raw, pos) {
    if (raw.indexOf('\\') < 0) return raw.replace(/''/g, "'");
    const chunks = [];
    let pending = [];
    const flush = () => {
      if (pending.length) {
        chunks.push(Uint8Array.from(pending));
        pending = [];
      }
    };
    const text = (s) => {
      if (s.length) {
        flush();
        chunks.push(UTF8.encode(s));
      }
    };
    const L = raw.length;
    let i = 0;
    let run = 0;
    while (i < L) {
      const c = raw.charCodeAt(i);
      if (c === 39) {
        text(raw.slice(run, i));
        text("'");
        i += 2;
        run = i;
        continue;
      }
      if (c !== 92) {
        i++;
        continue;
      }
      text(raw.slice(run, i));
      const d = raw[i + 1];
      if (d >= '0' && d <= '7') {
        let j = i + 1;
        let v = 0;
        while (j < i + 4 && j < L && raw[j] >= '0' && raw[j] <= '7') {
          v = v * 8 + (raw.charCodeAt(j) - 48);
          j++;
        }
        v &= 0xff;
        if (v === 0) fail('NUL_IN_STRING', 'invalid byte sequence: 0x00 is not allowed in a string', pos);
        pending.push(v);
        i = j;
      } else if (d === 'x' && isHexChar(raw[i + 2])) {
        let j = i + 2;
        let v = 0;
        while (j < i + 4 && j < L && isHexChar(raw[j])) {
          v = v * 16 + parseInt(raw[j], 16);
          j++;
        }
        if (v === 0) fail('NUL_IN_STRING', 'invalid byte sequence: 0x00 is not allowed in a string', pos);
        pending.push(v);
        i = j;
      } else if (d === 'u' || d === 'U') {
        const read = (k) => {
          const len = raw[k + 1] === 'u' ? 4 : raw[k + 1] === 'U' ? 8 : 0;
          if (raw[k] !== '\\' || !len) return null;
          const h = raw.slice(k + 2, k + 2 + len);
          if (h.length !== len || !/^[0-9A-Fa-f]+$/.test(h)) return null;
          return { cp: parseInt(h, 16), next: k + 2 + len };
        };
        const e = read(i);
        if (!e) fail('INVALID_UNICODE_ESCAPE', 'invalid Unicode escape', pos);
        let { cp, next } = e;
        if (cp >= 0xd800 && cp <= 0xdbff) {
          const lo = read(next);
          if (!lo || lo.cp < 0xdc00 || lo.cp > 0xdfff) {
            fail('INVALID_UNICODE_ESCAPE', 'invalid Unicode surrogate pair', pos);
          }
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo.cp - 0xdc00);
          next = lo.next;
        } else if (cp >= 0xdc00 && cp <= 0xdfff) {
          fail('INVALID_UNICODE_ESCAPE', 'invalid Unicode surrogate pair', pos);
        }
        if (cp === 0 || cp > 0x10ffff) fail('INVALID_UNICODE_ESCAPE', 'invalid Unicode escape value', pos);
        text(String.fromCodePoint(cp));
        i = next;
      } else {
        const cp = raw.codePointAt(i + 1);
        const ch = String.fromCodePoint(cp);
        text(SIMPLE_ESCAPES[ch] ?? ch);
        i += 1 + ch.length;
      }
      run = i;
    }
    text(raw.slice(run));
    flush();
    let total = 0;
    for (const ch of chunks) total += ch.length;
    const all = new Uint8Array(total);
    let off = 0;
    for (const ch of chunks) {
      all.set(ch, off);
      off += ch.length;
    }
    try {
      return UTF8_STRICT.decode(all);
    } catch {
      return fail('INVALID_BYTE_SEQUENCE', 'invalid byte sequence for encoding UTF8', pos);
    }
  }

  function stringLiteral(p, bodyStart, kind) {
    const escapes = kind === 'escape' || (!scs && kind !== 'unicode');
    const r = scanQuoted(bodyStart, escapes, p);
    const raw = rawJoin(r.segs);
    const extra = { kind, continuations: r.segs.length - 1 };
    if (kind === 'unicode') {
      if (!scs) fail('UNSAFE_UNICODE_STRING', 'unsafe use of string constant with Unicode escapes', p);
      const esc = lookUescape(r.end);
      extra.uescape = esc;
      extra.value = decodeUnicode(raw.replace(/''/g, "'"), esc, p);
    } else if (escapes) {
      extra.value = decodeEscapes(raw, p);
    } else {
      extra.value = raw.replace(/''/g, "'");
    }
    push('string', p, r.end, extra);
    return r.end;
  }

  function quotedIdent(p, bodyStart, unicode) {
    let i = bodyStart;
    let k;
    for (;;) {
      DQUOTE_SEARCH.lastIndex = i;
      const m = DQUOTE_SEARCH.exec(t);
      if (!m) fail('UNTERMINATED_QUOTED_IDENTIFIER', 'unterminated quoted identifier', p);
      k = m.index;
      if (t.charCodeAt(k + 1) === 34) {
        i = k + 2;
        continue;
      }
      break;
    }
    let value = t.slice(bodyStart, k).replace(/""/g, '"');
    const end = k + 1;
    const extra = { kind: unicode ? 'unicode' : 'standard' };
    if (unicode) {
      const esc = lookUescape(end);
      extra.uescape = esc;
      value = decodeUnicode(value, esc, p);
    }
    if (value.length === 0) fail('ZERO_LENGTH_IDENTIFIER', 'zero-length delimited identifier', p);
    extra.value = value;
    push('quoted_ident', p, end, extra);
    return end;
  }

  function junk(pos) {
    fail('TRAILING_JUNK', 'trailing junk after numeric literal', pos);
  }

  function number(p) {
    const c = t.charCodeAt(p);
    if (c === 48 && p + 1 < n) {
      const x = t.charCodeAt(p + 1) | 0x20;
      const re = x === 0x78 ? HEX_RUN_RE : x === 0x6f ? OCT_RUN_RE : x === 0x62 ? BIN_RUN_RE : null;
      if (re) {
        re.lastIndex = p + 2;
        const body = re.exec(t)[0];
        if (!body.length || body.startsWith('__') || badDigitRun(body) || body === '_') junk(p);
        const end = p + 2 + body.length;
        if (end < n && isIdentCont(t.charCodeAt(end))) junk(p);
        const radix = x === 0x78 ? 16 : x === 0x6f ? 8 : 2;
        push('number', p, end, { kind: 'integer', radix });
        return end;
      }
    }
    let q = p;
    let kind = 'integer';
    if (c !== 46) {
      DIGITS_RE.lastIndex = p;
      const run = DIGITS_RE.exec(t)[0];
      if (badDigitRun(run)) junk(p);
      q = p + run.length;
    }
    if (t.charCodeAt(q) === 46 && !(c !== 46 && t.charCodeAt(q + 1) === 46)) {
      kind = 'numeric';
      q++;
      if (isDigit(t.charCodeAt(q))) {
        DIGITS_RE.lastIndex = q;
        const run = DIGITS_RE.exec(t)[0];
        if (badDigitRun(run)) junk(p);
        q += run.length;
      }
    }
    const e = t.charCodeAt(q) | 0x20;
    if (e === 0x65) {
      let r = q + 1;
      if (isPlusMinus(t.charCodeAt(r))) r++;
      if (isDigit(t.charCodeAt(r))) {
        DIGITS_RE.lastIndex = r;
        const run = DIGITS_RE.exec(t)[0];
        if (badDigitRun(run)) junk(p);
        q = r + run.length;
        kind = 'real';
      }
    }
    if (q < n) {
      const d = t.charCodeAt(q);
      if (kind === 'real' ? isIdentCont(d) : isIdentStart(d)) junk(p);
    }
    push('number', p, q, { kind, radix: 10 });
    return q;
  }

  // Operator run with the scan.l truncation rules: never swallow the start
  // of a comment, and drop a trailing + or - unless the operator also
  // contains one of ~ ! @ # ^ & | ` ? %. Cached cursors keep this linear even
  // for runs that split into many tokens.
  let runEnd = -1;
  let cutPos = -1;
  let specPos = -1;
  let segEnd = -1;
  let segTail = -1;
  function operator(p) {
    if (p >= runEnd) {
      OPS_RE.lastIndex = p;
      runEnd = p + OPS_RE.exec(t)[0].length;
    }
    if (cutPos < p) {
      CUT_SEARCH.lastIndex = p;
      const m = CUT_SEARCH.exec(t);
      cutPos = m ? m.index : Infinity;
    }
    if (specPos < p) {
      SPECIAL_SEARCH.lastIndex = p;
      const m = SPECIAL_SEARCH.exec(t);
      specPos = m ? m.index : Infinity;
    }
    const e = Math.min(cutPos, runEnd);
    let nchars = e - p;
    if (nchars > 1 && isPlusMinus(t.charCodeAt(e - 1)) && !(specPos < e - 1)) {
      if (segEnd !== e) {
        segEnd = e;
        let k = e;
        while (k > p && isPlusMinus(t.charCodeAt(k - 1))) k--;
        segTail = k;
      }
      nchars = Math.max(segTail - p, 1);
    }
    push('operator', p, p + nchars);
    return p + nchars;
  }

  let p = 0;
  while (p < n) {
    const c = t.charCodeAt(p);

    if (c === 32 || (c >= 9 && c <= 13)) {
      WS_RE.lastIndex = p;
      const end = p + WS_RE.exec(t)[0].length;
      if (includeTrivia) push('whitespace', p, end);
      p = end;
      continue;
    }

    if (c === 45 && t.charCodeAt(p + 1) === 45) {
      const end = findNewline(p);
      if (includeTrivia) push('line_comment', p, end);
      p = end;
      continue;
    }

    if (c === 47 && t.charCodeAt(p + 1) === 42) {
      const end = blockCommentEnd(p);
      if (includeTrivia) push('block_comment', p, end);
      p = end;
      continue;
    }

    if (c === 39) {
      p = stringLiteral(p, p + 1, 'standard');
      continue;
    }

    if (c === 34) {
      p = quotedIdent(p, p + 1, false);
      continue;
    }

    if (c === 36) {
      DOLQ_RE.lastIndex = p;
      const m = DOLQ_RE.exec(t);
      if (m) {
        const delim = m[0];
        let i = p + delim.length;
        let end = -1;
        while (end < 0) {
          const k = t.indexOf('$', i);
          if (k < 0) fail('UNTERMINATED_DOLLAR_STRING', 'unterminated dollar-quoted string', p);
          DOLQ_RE.lastIndex = k;
          const mm = DOLQ_RE.exec(t);
          if (mm && mm[0] === delim) end = k + delim.length;
          else i = mm ? k + mm[0].length - 1 : k + 1;
        }
        push('dollar_string', p, end, {
          tag: delim,
          value: t.slice(p + delim.length, end - delim.length),
        });
        p = end;
        continue;
      }
      if (isDigit(t.charCodeAt(p + 1))) {
        DIGITS_RE.lastIndex = p + 1;
        const run = DIGITS_RE.exec(t)[0];
        const end = p + 1 + run.length;
        if (badDigitRun(run) || (end < n && isIdentStart(t.charCodeAt(end)))) junk(p);
        push('param', p, end, { value: Number(run.replace(/_/g, '')) });
        p = end;
        continue;
      }
      push('other', p, p + 1);
      p++;
      continue;
    }

    if (isIdentStart(c)) {
      const lc = c | 0x20;
      const next = t.charCodeAt(p + 1);
      if (next === 39) {
        if (lc === 0x65) {
          p = stringLiteral(p, p + 2, 'escape');
          continue;
        }
        if (lc === 0x62) {
          p = stringLiteral(p, p + 2, 'bit');
          continue;
        }
        if (lc === 0x78) {
          p = stringLiteral(p, p + 2, 'hex');
          continue;
        }
        if (lc === 0x6e) {
          p = stringLiteral(p, p + 2, 'national');
          continue;
        }
      }
      if (lc === 0x75 && next === 38) {
        const q = t.charCodeAt(p + 2);
        if (q === 39) {
          p = stringLiteral(p, p + 3, 'unicode');
          continue;
        }
        if (q === 34) {
          p = quotedIdent(p, p + 3, true);
          continue;
        }
      }
      IDENT_RE.lastIndex = p;
      const end = p + IDENT_RE.exec(t)[0].length;
      push('ident', p, end, { value: downcaseAscii(t.slice(p, end)) });
      p = end;
      continue;
    }

    if (isDigit(c) || (c === 46 && isDigit(t.charCodeAt(p + 1)))) {
      p = number(p);
      continue;
    }

    if (c === 58) {
      const d = t.charCodeAt(p + 1);
      const len = d === 58 || d === 61 ? 2 : 1;
      push('punct', p, p + len);
      p += len;
      continue;
    }

    if (c === 46) {
      const len = t.charCodeAt(p + 1) === 46 ? 2 : 1;
      push('punct', p, p + len);
      p += len;
      continue;
    }

    if (c === 59) {
      push('semicolon', p, p + 1);
      p++;
      continue;
    }

    if (c === 44 || c === 40 || c === 41 || c === 91 || c === 93) {
      push('punct', p, p + 1);
      p++;
      continue;
    }

    if (OP_CHARS.has(c)) {
      p = operator(p);
      continue;
    }

    push('other', p, p + 1);
    p++;
  }

  push('eof', n, n);
}

/** Tokenize the whole input and return the token array (ends with `eof`). */
export function tokenize(text, options = {}) {
  const out = [];
  lex(text, options, (tok) => out.push(tok));
  return out;
}

export const TRIVIA_TYPES = new Set(['whitespace', 'line_comment', 'block_comment']);

export function isStringToken(tok) {
  return tok.type === 'string' || tok.type === 'dollar_string';
}
