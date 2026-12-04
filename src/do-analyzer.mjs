// DO block analyzer.
//
// Grammar (PostgreSQL reference, "DO"):  DO [ LANGUAGE lang_name ] code
// where the LANGUAGE clause may come before or after the code string and
// lang_name may be an identifier or a string constant.
//
// The analyzer extracts every DO body (recursively, for DO statements nested
// inside a body) and fails closed: anything it cannot prove safe to reason
// about is reported in `unsupportedReasons` and `ok` becomes false.

import { lex, ScanError } from './scanner.mjs';
import { splitStatements } from './splitter.mjs';

export const DEFAULT_MAX_DEPTH = 8;
export const ALLOWED_LANGUAGES = Object.freeze(['plpgsql', 'sql']);

const BODY_STRING_KINDS = new Set(['standard', 'escape', 'unicode']);

function isSconst(tok) {
  return tok.type === 'dollar_string' || (tok.type === 'string' && BODY_STRING_KINDS.has(tok.kind));
}

function isStatementEnd(tok) {
  return !tok || tok.type === 'semicolon' || tok.type === 'eof';
}

function startsNestedDo(tokens, j) {
  const tk = tokens[j];
  if (tk.type !== 'ident' || tk.value !== 'do') return false;
  const nx = tokens[j + 1];
  return !!nx && (isSconst(nx) || (nx.type === 'ident' && nx.value === 'language'));
}

function analyzeBlock(tokens, i0, depth, ctx, path, scope) {
  const doTok = tokens[i0];
  const block = {
    path,
    depth,
    location: { scope, offset: doTok.start, line: doTok.line, col: doTok.col },
    language: null,
    languageExplicit: false,
    body: null,
    bodyKind: null,
    nested: [],
    unsupportedReasons: [],
  };
  const reason = (code, message, extra = {}) => {
    const r = { code, message, depth, path, ...extra };
    block.unsupportedReasons.push(r);
    ctx.reasons.push(r);
  };

  // Parse the DO clause list: code string and optional LANGUAGE, any order.
  let i = i0 + 1;
  let bodyTok = null;
  for (;;) {
    const tk = tokens[i];
    if (isStatementEnd(tk)) break;
    if (isSconst(tk)) {
      if (bodyTok) reason('duplicate_body', 'DO has more than one code string', { at: tk.text.slice(0, 40) });
      else bodyTok = tk;
      i++;
      continue;
    }
    if (tk.type === 'ident' && tk.value === 'language') {
      const nm = tokens[i + 1];
      if (isStatementEnd(nm)) {
        reason('missing_language_name', 'LANGUAGE is not followed by a language name');
        i++;
        break;
      }
      let name;
      if (nm.type === 'ident' || nm.type === 'quoted_ident' || isSconst(nm)) name = nm.value;
      else {
        reason('unparseable_trailing_clause', 'LANGUAGE is followed by an unexpected token', {
          at: nm.text.slice(0, 40),
        });
        i += 2;
        break;
      }
      if (block.languageExplicit) reason('duplicate_language', 'DO has more than one LANGUAGE clause');
      else {
        block.language = name;
        block.languageExplicit = true;
      }
      i += 2;
      continue;
    }
    reason('unparseable_trailing_clause', 'unexpected token in DO statement', { at: tk.text.slice(0, 40) });
    while (!isStatementEnd(tokens[i])) i++;
    break;
  }
  block.end = i;
  if (!block.languageExplicit) block.language = 'plpgsql';

  if (!bodyTok) {
    reason('missing_body', 'DO has no code string');
    return block;
  }
  block.body = bodyTok.value;
  block.bodyKind = bodyTok.type === 'dollar_string' ? `dollar:${bodyTok.tag}` : bodyTok.kind;

  if (!ALLOWED_LANGUAGES.includes(block.language)) {
    reason('unknown_language', `language "${block.language}" is not analysable (allowed: ${ALLOWED_LANGUAGES.join(', ')})`);
    return block;
  }

  let bodyTokens;
  try {
    bodyTokens = [];
    lex(block.body, { includeTrivia: false }, (t) => bodyTokens.push(t));
  } catch (err) {
    if (!(err instanceof ScanError)) throw err;
    reason('body_scan_error', `DO body does not scan: ${err.reason}`, { error: err.toJSON() });
    return block;
  }

  for (let j = 0; j < bodyTokens.length; j++) {
    const tk = bodyTokens[j];
    if (tk.type === 'ident' && tk.value === 'execute') {
      reason('dynamic_execute', 'DO body runs dynamic SQL with EXECUTE', {
        line: tk.line,
        col: tk.col,
        scope: 'body',
      });
    }
    if (startsNestedDo(bodyTokens, j)) {
      const childPath = [...path, block.nested.length];
      if (depth + 1 > ctx.maxDepth) {
        reason('nesting_too_deep', `DO blocks are nested deeper than ${ctx.maxDepth}`, {
          line: tk.line,
          col: tk.col,
          scope: 'body',
        });
        while (!isStatementEnd(bodyTokens[j])) j++;
        continue;
      }
      const child = analyzeBlock(bodyTokens, j, depth + 1, ctx, childPath, 'parent-body');
      block.nested.push(child);
      j = child.end;
    }
  }
  return block;
}

function strip(block) {
  const { end, ...rest } = block;
  rest.nested = rest.nested.map(strip);
  return rest;
}

/**
 * Analyze every top-level DO statement in `text`.
 * Returns { ok, doBlocks, maxDepthSeen, blocks, unsupportedReasons }.
 * Throws ScanError if the outer text itself does not scan.
 */
export function analyzeDo(text, options = {}) {
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth > 0 ? options.maxDepth : DEFAULT_MAX_DEPTH;
  const { statements } = splitStatements(text, { keepTokens: true });
  const ctx = { maxDepth, reasons: [] };
  const blocks = [];
  for (const stmt of statements) {
    const toks = stmt.tokens;
    if (!(toks[0].type === 'ident' && toks[0].value === 'do')) continue;
    const block = analyzeBlock(toks, 0, 1, ctx, [blocks.length], 'input');
    block.statementIndex = stmt.index;
    blocks.push(strip(block));
  }
  let count = 0;
  let maxSeen = 0;
  const walk = (b) => {
    count++;
    maxSeen = Math.max(maxSeen, b.depth);
    b.nested.forEach(walk);
  };
  blocks.forEach(walk);
  return {
    ok: ctx.reasons.length === 0,
    doBlocks: count,
    maxDepthSeen: maxSeen,
    blocks,
    unsupportedReasons: ctx.reasons,
  };
}
