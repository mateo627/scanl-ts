// Linear-time scaling benchmark for hostile inputs.
//
// Each hostile shape is generated at 50 KB, 500 KB and 5 MB and scanned with
// a counting callback (no token array is kept). A linear scanner keeps the
// cost per byte roughly flat; a quadratic one would cost ~100x more per byte
// at 5 MB than at 50 KB. The run fails if any shape's per-byte cost at 5 MB
// exceeds MAX_RATIO times its cost at 50 KB or 500 KB.
//
// Writes bench-results.json (sizes, timings, ratios, Node version) as a
// repeatable artifact.

import { writeFileSync } from 'node:fs';
import { lex, ScanError } from '../src/scanner.mjs';
import { analyzeDo } from '../src/do-analyzer.mjs';

const SIZES = [50_000, 500_000, 5_000_000];
const MAX_RATIO = Number(process.env.SCANL_BENCH_MAX_RATIO ?? 8);

const fill = (unit, size) => unit.repeat(Math.max(1, Math.ceil(size / unit.length)));

const SHAPES = {
  'nested block comments': (size) => {
    const k = Math.floor(size / 4);
    return `${'/*'.repeat(k)}${'*/'.repeat(k)}`;
  },
  'near-miss dollar tags inside a dollar string': (size) =>
    `$tag$${fill('$ta$ $tagX$ $tag $TAG$ $$ x$tag ', size)}$tag$`,
  'near-miss dollar tags, never closed (error path)': (size) =>
    `$tag$${fill('$ta$ $tagX$ $tag $t$a$g', size)}`,
  'thousands of distinct near-miss tags': (size) => {
    const parts = [];
    let n = 0;
    let len = 0;
    while (len < size) {
      const s = `$t${n++}$ `;
      parts.push(s);
      len += s.length;
    }
    return `$t$${parts.join('')}$t$`;
  },
  'newline-continued string pieces': (size) => `'a'${fill("\n'bc'", size)}`,
  'continuation look-ahead that fails (long blank run)': (size) => `'a'${' '.repeat(size)}x`,
  'escape string with many escapes': (size) => `E'${fill('\\n\\x41\\101\\u00e9\'\'', size)}'`,
  'operator run cut by comments': (size) => fill('+/**/', size),
  'one long +- operator run': (size) => `*${fill('+-', size)}`,
  'identifiers full of $': (size) => fill('a$b$c$ ', size),
  'U& literals with UESCAPE look-ahead': (size) => fill("U&'!0041' /* c */ UESCAPE '!' ", size),
  'nested DO bodies (analyzer)': (size) => {
    const inner = fill('PERFORM 1; ', size);
    let body = inner;
    for (let d = 8; d >= 2; d--) body = `BEGIN DO $t${d}$ ${body} $t${d}$; END`;
    return `DO $t1$ ${body} $t1$;`;
  },
};

function scanOnce(shape, text) {
  if (shape === 'nested DO bodies (analyzer)') {
    const r = analyzeDo(text);
    if (!r.ok) throw new Error(`analyzer refused: ${JSON.stringify(r.unsupportedReasons[0])}`);
    return r.doBlocks;
  }
  let count = 0;
  try {
    lex(text, { includeTrivia: true }, () => {
      count++;
    });
  } catch (err) {
    if (!(err instanceof ScanError)) throw err;
    count = -1;
  }
  return count;
}

function timeMedian(fn, reps) {
  const samples = [];
  for (let i = 0; i < reps; i++) {
    const t0 = process.hrtime.bigint();
    fn();
    samples.push(Number(process.hrtime.bigint() - t0));
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

const results = [];
let failed = false;
console.log(`scanl bench (node ${process.version}); max allowed per-byte ratio ${MAX_RATIO}`);
for (const [shape, gen] of Object.entries(SHAPES)) {
  const row = { shape, runs: [] };
  for (const size of SIZES) {
    const text = gen(size);
    const reps = size <= 50_000 ? 31 : size <= 500_000 ? 9 : 3;
    scanOnce(shape, text); // warm-up
    const ns = timeMedian(() => scanOnce(shape, text), reps);
    row.runs.push({ bytes: Buffer.byteLength(text), ms: +(ns / 1e6).toFixed(3), nsPerByte: +(ns / Buffer.byteLength(text)).toFixed(3) });
  }
  const [a, b, c] = row.runs.map((r) => r.nsPerByte);
  row.ratioVs50k = +(c / a).toFixed(2);
  row.ratioVs500k = +(c / b).toFixed(2);
  row.linear = row.ratioVs50k <= MAX_RATIO && row.ratioVs500k <= MAX_RATIO;
  if (!row.linear) failed = true;
  results.push(row);
  console.log(
    `${row.linear ? 'ok  ' : 'FAIL'} ${shape.padEnd(52)} ` +
      row.runs.map((r) => `${(r.bytes / 1e6).toFixed(2)}MB ${String(r.ms).padStart(9)}ms`).join(' | ') +
      `  ratio(5MB/50KB)=${row.ratioVs50k} ratio(5MB/500KB)=${row.ratioVs500k}`,
  );
}

writeFileSync(
  new URL('../bench-results.json', import.meta.url),
  `${JSON.stringify({ node: process.version, platform: process.platform, maxRatio: MAX_RATIO, results }, null, 2)}\n`,
);
console.log(failed ? 'bench: FAILED (super-linear scaling detected)' : 'bench: all shapes scale linearly');
process.exitCode = failed ? 1 : 0;
