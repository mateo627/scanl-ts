// Mutation proof: every scanner, splitter and DO guard is protected by a test.
//
// For each mutant, src/ and tests/ are copied to a throwaway directory, one
// realistic bug is injected (each anchor must match exactly once), and the
// test suite is run against the mutated copy. The mutant must be "killed"
// (the suite must fail). The unmutated copy must pass first, so a broken
// harness cannot pass by accident.
//
// Writes mutation-results.json as a repeatable artifact.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir, availableParallelism } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const MUTANTS = [
  // scanner.mjs
  ['scanner', 'bare CR no longer ends a -- comment', [['const NEWLINE_SEARCH = /[\\n\\r]/g;', 'const NEWLINE_SEARCH = /\\n/g;']]],
  ['scanner', 'block comments stop nesting (ANSI behaviour)', [["depth += m[0] === '/*' ? 1 : -1;", "depth += m[0] === '/*' ? 0 : -1;"]]],
  ['scanner', 'unterminated block comment accepted', [["if (!m) fail('UNTERMINATED_BLOCK_COMMENT'", "if (!m) return n;\n      if (false) fail('UNTERMINATED_BLOCK_COMMENT'"]]],
  ['scanner', "'' no longer escapes a quote", [['if (t.charCodeAt(k + 1) === 39) {\n        i = k + 2;', 'if (t.charCodeAt(k + 1) === -1) {\n        i = k + 2;']]],
  ['scanner', 'newline continuation ignored', [['if (next < 0) return { end: k + 1, segs };', 'return { end: k + 1, segs };']]],
  ['scanner', 'same-line literals joined without a newline', [['const nl = t.charCodeAt(i);', "if (t.charCodeAt(i) === 39) return i + 1;\n    const nl = t.charCodeAt(i);"]]],
  ['scanner', 'continuation pieces lose backslash mode', [
    ['const search = backslashEscapes ? QUOTE_BS_SEARCH : QUOTE_SEARCH;', 'let search = backslashEscapes ? QUOTE_BS_SEARCH : QUOTE_SEARCH;'],
    ['segStart = i = next;', 'segStart = i = next;\n      search = QUOTE_SEARCH;'],
  ]],
  ['scanner', 'UESCAPE clause ignored', [["if (!UESCAPE_RE.test(t)) return '\\\\';", "return '\\\\';"]]],
  ['scanner', 'UESCAPE character not validated', [[`/[0-9A-Fa-f+'" \\t\\n\\r\\f\\v]/.test(ch)`, 'false']]],
  ['scanner', 'U& escapes decoded per piece instead of after joining', [
    ["extra.value = decodeUnicode(raw.replace(/''/g, \"'\"), esc, p);", "extra.value = r.segs.map(([a, b]) => decodeUnicode(t.slice(a, b).replace(/''/g, \"'\"), esc, p)).join('');"],
  ]],
  ['scanner', 'any dollar tag closes the string', [['if (mm && mm[0] === delim) end = k + delim.length;', 'if (mm) end = k + mm[0].length;']]],
  ['scanner', 'near-miss tag does not give back its final $', [['else i = mm ? k + mm[0].length - 1 : k + 1;', 'else i = mm ? k + mm[0].length : k + 1;']]],
  ['scanner', '$ no longer allowed inside identifiers', [['const IDENT_RE = /[A-Za-z_\\u0080-\\uffff][A-Za-z_0-9$\\u0080-\\uffff]*/y;', 'const IDENT_RE = /[A-Za-z_\\u0080-\\uffff][A-Za-z_0-9\\u0080-\\uffff]*/y;']]],
  ['scanner', 'numeric trailing junk accepted', [["if (kind === 'real' ? isIdentCont(d) : isIdentStart(d)) junk(p);", 'if (false) junk(p);']]],
  ['scanner', 'operator swallows a comment start', [['const e = Math.min(cutPos, runEnd);', 'const e = runEnd;']]],
  ['scanner', 'trailing +/- not split from operators', [['if (nchars > 1 && isPlusMinus(t.charCodeAt(e - 1)) && !(specPos < e - 1)) {', 'if (false) {']]],
  ['scanner', 'identifiers not downcased', [['value: downcaseAscii(t.slice(p, end))', 'value: t.slice(p, end)']]],
  ['scanner', 'zero-length quoted identifier accepted', [["if (value.length === 0) fail('ZERO_LENGTH_IDENTIFIER'", "if (false) fail('ZERO_LENGTH_IDENTIFIER'"]]],
  ['scanner', 'invalid UTF-8 from byte escapes accepted', [['return UTF8_STRICT.decode(all);', 'return new TextDecoder().decode(all);']]],
  ['scanner', 'CRLF counted as two lines', [['if (pos === 0 || t.charCodeAt(pos - 1) !== 13) line++;', 'line++;']]],
  ['scanner', 'two-byte UTF-8 characters counted as one byte', [['else if (c < 0x800) byte += 2;', 'else if (c < 0x800) byte += 1;']]],
  // splitter.mjs
  ['splitter', 'parentheses not tracked', [["if (tok.text === '(') cur.paren++;", "if (false) cur.paren++;"]]],
  ['splitter', 'trailing statement without semicolon dropped', [['if (cur) finish(cur.last, false);', '/* dropped */']]],
  ['splitter', 'BEGIN ATOMIC body not tracked', [["if (w === 'begin') cur.begin++;", "if (false) cur.begin++;"]]],
  ['splitter', 'CASE ... END inside BEGIN ATOMIC not tracked', [['if (cur.begin >= 1) cur.begin++;', 'if (false) cur.begin++;']]],
  ['splitter', 'COPY FROM STDIN not flagged', [['if (cur.copy === 3) {', 'if (cur.copy === 99) {']]],
  ['splitter', 'empty statements emitted', [["if (tok.type === 'semicolon' && !cur) return; // empty statement", '']]],
  // do-analyzer.mjs
  ['do-analyzer', 'unknown language accepted', [['if (!ALLOWED_LANGUAGES.includes(block.language)) {', 'if (false) {']]],
  ['do-analyzer', 'nesting limit off by one', [['if (depth + 1 > ctx.maxDepth) {', 'if (depth + 1 > ctx.maxDepth + 1) {']]],
  ['do-analyzer', 'dynamic EXECUTE accepted', [["if (tk.type === 'ident' && tk.value === 'execute') {", 'if (false) {']]],
  ['do-analyzer', 'unparseable trailing clause ignored', [["reason('unparseable_trailing_clause', 'unexpected token in DO statement', { at: tk.text.slice(0, 40) });", '']]],
  ['do-analyzer', 'duplicate body accepted', [["if (bodyTok) reason('duplicate_body'", "if (false) reason('duplicate_body'"]]],
  ['do-analyzer', 'body scan errors swallowed', [["reason('body_scan_error', `DO body does not scan: ${err.reason}`, { error: err.toJSON() });", '']]],
  ['do-analyzer', 'nested DO blocks not analysed', [['if (startsNestedDo(bodyTokens, j)) {', 'if (false) {']]],
  ['do-analyzer', 'ON CONFLICT DO NOTHING treated as nested DO', [["return !!nx && (isSconst(nx) || (nx.type === 'ident' && nx.value === 'language'));", 'return !!nx;']]],
  // cli.mjs
  ['cli', 'analyze-do exits 0 when refused', [['if (!r.ok) process.exitCode = 2;', '']]],
];

const FILE = {
  scanner: 'src/scanner.mjs',
  splitter: 'src/splitter.mjs',
  'do-analyzer': 'src/do-analyzer.mjs',
  cli: 'src/cli.mjs',
};

function prepare(mutant) {
  const dir = mkdtempSync(join(tmpdir(), 'scanl-mut-'));
  cpSync(join(ROOT, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(ROOT, 'tests'), join(dir, 'tests'), { recursive: true });
  if (mutant) {
    const [file, , edits] = mutant;
    const path = join(dir, FILE[file]);
    let src = readFileSync(path, 'utf8');
    for (const [find, repl] of edits) {
      const count = src.split(find).length - 1;
      if (count !== 1) throw new Error(`anchor for "${mutant[1]}" matched ${count} times: ${find}`);
      src = src.replace(find, () => repl);
    }
    writeFileSync(path, src);
  }
  return dir;
}

function runSuite(dir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', join('tests', 'scanl.test.mjs')], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const failing = [...out.matchAll(/^\s*(?:not ok \d+ - |✖ )(.+?)(?: \([\d.]+m?s\))?$/gm)]
        .map((m) => m[1])
        .filter((name) => !/^failing tests:?$/i.test(name))
        .slice(0, 3);
      resolve({ code, failing });
    });
  });
}

async function main() {
  const base = prepare(null);
  const baseline = await runSuite(base);
  rmSync(base, { recursive: true, force: true });
  if (baseline.code !== 0) {
    console.error('mutation-test: unmutated suite fails; fix the suite first');
    process.exit(1);
  }
  console.log('baseline: unmutated suite passes');

  const results = new Array(MUTANTS.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2))) }, async () => {
    while (next < MUTANTS.length) {
      const idx = next++;
      const m = MUTANTS[idx];
      const dir = prepare(m);
      try {
        const r = await runSuite(dir);
        results[idx] = { file: FILE[m[0]], mutant: m[1], killed: r.code !== 0, killedBy: r.failing };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  await Promise.all(workers);

  let survivors = 0;
  for (const r of results) {
    if (!r.killed) survivors++;
    console.log(`${r.killed ? 'killed  ' : 'SURVIVED'} [${r.file}] ${r.mutant}${r.killed ? `  <- ${r.killedBy[0] ?? 'suite exit code'}` : ''}`);
  }
  writeFileSync(
    join(ROOT, 'mutation-results.json'),
    `${JSON.stringify({ node: process.version, total: results.length, killed: results.length - survivors, survivors, results }, null, 2)}\n`,
  );
  console.log(`mutation-test: ${results.length - survivors}/${results.length} mutants killed`);
  process.exitCode = survivors === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
