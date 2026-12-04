#!/usr/bin/env node
// scanl CLI: tokenize | split | analyze-do, reading a file or stdin, JSON out.
//
// Exit codes: 0 ok, 1 lexical error (JSON error on stdout),
// 2 analysis refused (unsupportedReasons not empty), 64 usage error.

import { readFileSync } from 'node:fs';
import { tokenize, ScanError } from './scanner.mjs';
import { splitStatements } from './splitter.mjs';
import { analyzeDo } from './do-analyzer.mjs';

const USAGE = `usage: scanl <tokenize|split|analyze-do> [options] [file|-]

  tokenize     print every token as JSON
  split        print top-level statements as JSON
  analyze-do   print DO block analysis as JSON (exit 2 if refused)

options:
  --no-trivia                       tokenize: omit whitespace and comments
  --no-standard-conforming-strings  treat backslashes in '...' as escapes
  --max-depth N                     analyze-do: nesting limit (default 8)
  --pretty                          indent JSON output
`;

function usage(msg) {
  if (msg) process.stderr.write(`scanl: ${msg}\n`);
  process.stderr.write(USAGE);
  process.exit(64);
}

export function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') usage();
  const opts = { includeTrivia: true, standardConformingStrings: true, maxDepth: undefined, pretty: false };
  let file = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--no-trivia') opts.includeTrivia = false;
    else if (a === '--no-standard-conforming-strings') opts.standardConformingStrings = false;
    else if (a === '--pretty') opts.pretty = true;
    else if (a === '--max-depth') {
      const v = Number(rest[++i]);
      if (!Number.isInteger(v) || v < 1) usage('--max-depth needs a positive integer');
      opts.maxDepth = v;
    } else if (a.startsWith('--')) usage(`unknown option ${a}`);
    else if (file === null) file = a;
    else usage('only one input file is accepted');
  }

  let bytes;
  try {
    bytes = readFileSync(file === null || file === '-' ? 0 : file);
  } catch (err) {
    process.stderr.write(`scanl: cannot read input: ${err.code ?? err.message}\n`);
    process.exit(66);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    process.stdout.write(`${JSON.stringify({ error: { code: 'INVALID_UTF8_INPUT', message: 'input is not valid UTF-8' } })}\n`);
    process.exit(1);
  }

  const out = (obj) => process.stdout.write(`${JSON.stringify(obj, null, opts.pretty ? 2 : 0)}\n`);
  try {
    if (cmd === 'tokenize') {
      out({ tokens: tokenize(text, opts) });
    } else if (cmd === 'split') {
      out(splitStatements(text, opts));
    } else if (cmd === 'analyze-do') {
      const r = analyzeDo(text, opts);
      out(r);
      if (!r.ok) process.exitCode = 2;
    } else {
      usage(`unknown command ${cmd}`);
    }
  } catch (err) {
    if (err instanceof ScanError) {
      out({ error: err.toJSON() });
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

main(process.argv.slice(2));
