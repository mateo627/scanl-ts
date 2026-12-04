// Top-level statement splitter built on the scanner.
//
// A statement ends at a semicolon that is outside parentheses and outside
// the BEGIN ... END body of a SQL-standard routine
// (CREATE [OR REPLACE] FUNCTION|PROCEDURE ... BEGIN ATOMIC ... END).
// Semicolons inside strings, dollar-quoted bodies, quoted identifiers and
// comments never split, because they are inside a single token.

import { lex, TRIVIA_TYPES } from './scanner.mjs';

const ROUTINE_WORDS = new Set(['function', 'procedure']);

function routineHeader(words) {
  if (words[0] !== 'create') return false;
  if (ROUTINE_WORDS.has(words[1])) return true;
  return words[1] === 'or' && words[2] === 'replace' && ROUTINE_WORDS.has(words[3]);
}

/**
 * Split SQL text into top-level statements.
 * Returns { statements, unsupportedReasons }.
 * Each statement: { index, text, start, end, byteStart, byteEnd, line, col,
 *   endLine, endCol, terminated, keyword, tokens? }
 * Comment-only and empty statements (";;") produce no entry.
 */
export function splitStatements(text, options = {}) {
  const keepTokens = options.keepTokens === true;
  const statements = [];
  const unsupportedReasons = [];
  let cur = null;

  const startStatement = (tok) => {
    cur = {
      start: tok.start,
      byteStart: tok.byteStart,
      line: tok.line,
      col: tok.col,
      words: [],
      wordsDone: false,
      paren: 0,
      begin: 0,
      routine: false,
      tokens: [],
      last: tok,
      copy: 0,
    };
  };

  const finish = (endTok, terminated) => {
    const index = statements.length;
    const stmt = {
      index,
      text: text.slice(cur.start, endTok.end),
      start: cur.start,
      end: endTok.end,
      byteStart: cur.byteStart,
      byteEnd: endTok.byteEnd,
      line: cur.line,
      col: cur.col,
      endLine: endTok.endLine,
      endCol: endTok.endCol,
      terminated,
      keyword: cur.words[0] ?? null,
    };
    if (!terminated && (cur.paren > 0 || cur.begin > 0)) {
      stmt.incomplete = true;
      unsupportedReasons.push({
        code: 'unterminated_block',
        statementIndex: index,
        message: 'input ended inside parentheses or a BEGIN ... END routine body',
      });
    }
    if (cur.copy === 3) {
      unsupportedReasons.push({
        code: 'copy_from_stdin',
        statementIndex: index,
        message: 'COPY ... FROM STDIN is followed by non-SQL data that this splitter does not read',
      });
    }
    if (keepTokens) stmt.tokens = cur.tokens;
    statements.push(stmt);
    cur = null;
  };

  lex(text, { ...options, includeTrivia: false }, (tok) => {
    if (TRIVIA_TYPES.has(tok.type)) return;
    if (tok.type === 'eof') {
      if (cur) finish(cur.last, false);
      return;
    }
    if (tok.type === 'semicolon' && !cur) return; // empty statement
    if (!cur) startStatement(tok);
    cur.last = tok;
    if (keepTokens) cur.tokens.push(tok);

    if (tok.type === 'other' && tok.text === '\\' && cur.start === tok.start) {
      unsupportedReasons.push({
        code: 'psql_meta_command',
        statementIndex: statements.length,
        message: 'psql backslash meta-commands are not SQL',
      });
    }

    if (tok.type === 'ident') {
      const w = tok.value;
      if (!cur.wordsDone && cur.words.length < 4) {
        cur.words.push(w);
        if (cur.words.length === 2 || cur.words.length === 4) cur.routine = routineHeader(cur.words);
      }
      if (cur.words[0] === 'copy') {
        if (w === 'from' && cur.copy === 0 && cur.paren === 0) cur.copy = 2;
        else if (w === 'stdin' && cur.copy === 2) cur.copy = 3;
        else if (cur.copy === 2) cur.copy = 1;
      }
      if (cur.routine && cur.paren === 0) {
        if (w === 'begin') cur.begin++;
        else if (w === 'case') {
          if (cur.begin >= 1) cur.begin++;
        } else if (w === 'end') {
          if (cur.begin > 0) cur.begin--;
        }
      }
    } else {
      cur.wordsDone = true;
      if (cur.copy === 2) cur.copy = 1;
    }

    if (tok.type === 'punct') {
      if (tok.text === '(') cur.paren++;
      else if (tok.text === ')' && cur.paren > 0) cur.paren--;
      return;
    }

    if (tok.type === 'semicolon' && cur.paren === 0 && cur.begin === 0) finish(tok, true);
  });

  return { statements, unsupportedReasons };
}
