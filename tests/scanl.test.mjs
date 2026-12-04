import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokenize, ScanError, splitStatements, analyzeDo } from '../src/index.mjs';

const R = String.raw;
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.mjs');

const sig = (sql, opts = {}) => tokenize(sql, { includeTrivia: false, ...opts }).filter((t) => t.type !== 'eof');
const kinds = (sql, opts) => sig(sql, opts).map((t) => `${t.type}:${t.text}`);
const one = (sql, opts) => {
  const toks = sig(sql, opts);
  assert.equal(toks.length, 1, `expected one token for ${JSON.stringify(sql)}, got ${JSON.stringify(toks.map((t) => t.text))}`);
  return toks[0];
};
const scanError = (sql, code, opts) => {
  assert.throws(
    () => tokenize(sql, opts),
    (err) => err instanceof ScanError && err.code === code,
    `expected ${code} for ${JSON.stringify(sql)}`,
  );
};

describe('line comments', () => {
  test('a bare CR terminates a -- comment', () => {
    const toks = tokenize('select 1 -- note\rselect 2');
    const c = toks.find((t) => t.type === 'line_comment');
    assert.equal(c.text, '-- note');
    const second = toks.filter((t) => t.type === 'ident')[1];
    assert.equal(second.value, 'select');
    assert.equal(second.line, 2);
    assert.equal(second.col, 1);
  });

  test('LF terminates a -- comment and is not part of it', () => {
    const c = tokenize('-- a\nx').find((t) => t.type === 'line_comment');
    assert.equal(c.text, '-- a');
  });

  test('comment at end of input without newline', () => {
    assert.deepEqual(kinds('x --tail'), ['ident:x']);
    assert.equal(tokenize('x --tail').find((t) => t.type === 'line_comment').text, '--tail');
  });

  test('an operator never swallows the start of a comment', () => {
    assert.deepEqual(kinds('a+--c\nb'), ['ident:a', 'operator:+', 'ident:b']);
    assert.deepEqual(kinds('a*/*c*/b'), ['ident:a', 'operator:*', 'ident:b']);
  });
});

describe('block comments', () => {
  test('nested /* /* */ */ comments are one token', () => {
    const toks = tokenize('/* a /* b */ c */ x');
    assert.equal(toks[0].type, 'block_comment');
    assert.equal(toks[0].text, '/* a /* b */ c */');
    assert.deepEqual(kinds('/* a /* b */ c */ x'), ['ident:x']);
  });

  test('unbalanced nesting is unterminated (ANSI SQL would end at the first */)', () => {
    scanError('/* a /* b */ x', 'UNTERMINATED_BLOCK_COMMENT');
  });

  test('stars and slashes inside comments', () => {
    assert.deepEqual(kinds('/**/ /***/ /* **/ /*/ */ y'), ['ident:y']);
  });

  test('deep nesting', () => {
    const depth = 500;
    assert.deepEqual(kinds(`${'/*'.repeat(depth)}${'*/'.repeat(depth)}z`), ['ident:z']);
    scanError(`${'/*'.repeat(depth)}${'*/'.repeat(depth - 1)}z`, 'UNTERMINATED_BLOCK_COMMENT');
  });
});

describe('plain strings', () => {
  test("'' escapes a quote", () => {
    assert.equal(one("'it''s'").value, "it's");
  });

  test('newline-separated literals are one constant', () => {
    const t = one("'foo'\n   'bar'");
    assert.equal(t.value, 'foobar');
    assert.equal(t.continuations, 1);
  });

  test('a bare CR also counts as the separating newline', () => {
    assert.equal(one("'foo'\r'bar'").value, 'foobar');
  });

  test('a -- comment may sit between continuation pieces', () => {
    assert.equal(one("'a' -- c1\n -- c2\n 'b'").value, 'ab');
  });

  test('literals on the same line are NOT joined', () => {
    assert.deepEqual(kinds("'a' 'b'"), ["string:'a'", "string:'b'"]);
  });

  test('a block comment breaks the continuation', () => {
    assert.deepEqual(kinds("'a'\n/* c */'b'"), ["string:'a'", "string:'b'"]);
  });

  test('backslash is literal with standard_conforming_strings on', () => {
    assert.equal(one(R`'a\nb'`).value, R`a\nb`);
  });

  test('backslash escapes apply when standard_conforming_strings is off', () => {
    assert.equal(one(R`'a\nb'`, { standardConformingStrings: false }).value, 'a\nb');
  });

  test('unterminated string reports the opening position', () => {
    try {
      tokenize("select\n  'abc");
      assert.fail('expected ScanError');
    } catch (err) {
      assert.equal(err.code, 'UNTERMINATED_QUOTED_STRING');
      assert.equal(err.line, 2);
      assert.equal(err.col, 3);
    }
    scanError("'abc''", 'UNTERMINATED_QUOTED_STRING');
  });
});

describe("E'...' escape strings", () => {
  test('C-style escapes', () => {
    assert.equal(one(R`E'a\nb\tc\\d\'e'`).value, "a\nb\tc\\d'e");
    assert.equal(one(R`e'\b\f\r\v\q'`).value, '\b\f\r\vq');
  });

  test('octal, hex and Unicode escapes', () => {
    assert.equal(one(R`E'\101\x41A\U00000041'`).value, 'AAAA');
    assert.equal(one(R`E'\xC3\xA9'`).value, 'é');
    assert.equal(one(R`E'😀'`).value, '\u{1F600}');
    assert.equal(one(R`E'\xg'`).value, 'xg');
  });

  test('invalid byte sequences and NUL fail closed', () => {
    scanError(R`E'\xC3'`, 'INVALID_BYTE_SEQUENCE');
    scanError(R`E'\0'`, 'NUL_IN_STRING');
    scanError(R`E'\x00'`, 'NUL_IN_STRING');
    scanError(R`E'\u12'`, 'INVALID_UNICODE_ESCAPE');
    scanError(R`E'\uD83D'`, 'INVALID_UNICODE_ESCAPE');
    scanError(R`E'\uDE00'`, 'INVALID_UNICODE_ESCAPE');
    scanError(R`E'\U00110000'`, 'INVALID_UNICODE_ESCAPE');
  });

  test('backslash mode carries across newline continuations', () => {
    const t = one("E'line1\\n'\n'line2\\t'");
    assert.equal(t.value, 'line1\nline2\t');
    assert.equal(t.continuations, 1);
  });

  test("an escaped quote in a continuation piece does not end the literal", () => {
    assert.equal(one("E'a'\n'b\\'c'").value, "ab'c");
    // The same text without E: the continuation is a standard string, so
    // the backslash is literal, the next quote closes it, and the final
    // quote opens a literal that never ends.
    scanError("'a'\n'b\\'c'", 'UNTERMINATED_QUOTED_STRING');
  });

  test('E must be directly followed by the quote', () => {
    assert.deepEqual(kinds("e 'x'"), ['ident:e', "string:'x'"]);
    assert.deepEqual(kinds("ee'x'"), ['ident:ee', "string:'x'"]);
  });
});

describe("U&'...' Unicode strings", () => {
  test('default escape character', () => {
    assert.equal(one(R`U&'d\0061t\+000061'`).value, 'data');
    assert.equal(one(R`u&'\\'`).value, '\\');
    assert.equal(one(R`U&'\D83D\DE00'`).value, '\u{1F600}');
  });

  test('custom UESCAPE', () => {
    const toks = sig(R`U&'d!0061t!+000061' UESCAPE '!'`);
    assert.equal(toks[0].value, 'data');
    assert.equal(toks[0].uescape, '!');
    assert.deepEqual(toks.slice(1).map((t) => t.type), ['ident', 'string']);
  });

  test('UESCAPE decodes after joining continuations', () => {
    assert.equal(sig("U&'d!00'\n'61t' UESCAPE '!'")[0].value, 'dat');
    assert.equal(sig(R`U&'\00'` + "\n'41'")[0].value, 'A');
  });

  test('comments may separate UESCAPE from its literal', () => {
    assert.equal(sig("U&'#0041' /* c */ uescape -- c\n '#'")[0].value, 'A');
  });

  test('invalid UESCAPE characters are refused', () => {
    for (const bad of ["'+'", "'a'", "'F'", "' '", "''''", "'ab'", "'\"'"]) {
      scanError(`U&'x' UESCAPE ${bad}`, 'INVALID_UESCAPE');
    }
    scanError("U&'x' UESCAPE 1", 'INVALID_UESCAPE');
  });

  test('invalid Unicode escapes are refused', () => {
    scanError(R`U&'\12'`, 'INVALID_UNICODE_ESCAPE');
    scanError(R`U&'\+12'`, 'INVALID_UNICODE_ESCAPE');
    scanError(R`U&'\0000'`, 'INVALID_UNICODE_ESCAPE');
    scanError(R`U&'\D83D'`, 'INVALID_UNICODE_ESCAPE');
    scanError(R`U&'\D83Dx'`, 'INVALID_UNICODE_ESCAPE');
  });

  test('refused when standard_conforming_strings is off', () => {
    scanError("U&'x'", 'UNSAFE_UNICODE_STRING', { standardConformingStrings: false });
  });

  test('U& quoted identifiers', () => {
    const t = one(R`U&"d\0061t"`);
    assert.equal(t.type, 'quoted_ident');
    assert.equal(t.value, 'dat');
    assert.equal(sig(R`U&"x!0041" UESCAPE '!'`)[0].value, 'xA');
  });

  test('U & with spaces is not a Unicode literal', () => {
    assert.deepEqual(kinds("U & 'x'"), ['ident:U', 'operator:&', "string:'x'"]);
  });
});

describe('other literal prefixes', () => {
  test('bit, hex and national strings', () => {
    assert.equal(one("B'0101'").kind, 'bit');
    assert.equal(one("x'1F'").kind, 'hex');
    assert.equal(one("x'1F'\n'2E'").value, '1F2E');
    assert.equal(one("N'abc'").kind, 'national');
  });
});

describe('dollar quoting', () => {
  test('dollar strings are distinct from plain strings', () => {
    const t = one("$$it's ; -- not a comment$$");
    assert.equal(t.type, 'dollar_string');
    assert.equal(t.value, "it's ; -- not a comment");
    assert.equal(one("'$$'").type, 'string');
    assert.equal(one("$$a''b$$").value, "a''b");
  });

  test('tagged strings ignore near-miss tags', () => {
    const t = one('$tag$ a $ta$ b $tagX$ c $TAG$ d $tag $xtag$ e$tag$');
    assert.equal(t.tag, '$tag$');
    assert.equal(t.value, ' a $ta$ b $tagX$ c $TAG$ d $tag $xtag$ e');
  });

  test('a near-miss tag can share its last $ with the real closing tag', () => {
    assert.equal(one('$tag$ a $x$tag$').value, ' a $x');
    assert.equal(one('$$ a $b$$').value, ' a $b');
  });

  test('a different tag nests', () => {
    const t = one('$a$ x $b$ y $b$ z $a$');
    assert.equal(t.value, ' x $b$ y $b$ z ');
  });

  test('$ inside identifiers never starts a dollar quote', () => {
    assert.deepEqual(kinds('foo$bar'), ['ident:foo$bar']);
    assert.deepEqual(kinds('foo$$bar$$'), ['ident:foo$$bar$$']);
    assert.deepEqual(kinds('x$1'), ['ident:x$1']);
    // The identifier owns "$abc$"; the later $abc$ opens a string that never closes.
    scanError('a$abc$ x $abc$', 'UNTERMINATED_DOLLAR_STRING');
  });

  test('parameters and lone dollars', () => {
    assert.deepEqual(kinds('$1 $23'), ['param:$1', 'param:$23']);
    assert.deepEqual(kinds('$a b'), ['other:$', 'ident:a', 'ident:b']);
    scanError('$1abc', 'TRAILING_JUNK');
    scanError('$1_', 'TRAILING_JUNK');
  });

  test('unterminated dollar strings', () => {
    scanError('$tag$ body $tag', 'UNTERMINATED_DOLLAR_STRING');
    scanError('$$', 'UNTERMINATED_DOLLAR_STRING');
  });

  test('tags may not start with a digit', () => {
    assert.deepEqual(kinds('$1$'), ['param:$1', 'other:$']);
  });
});

describe('identifiers', () => {
  test('unquoted identifiers are downcased (ASCII only)', () => {
    const t = one('FooBAR');
    assert.equal(t.value, 'foobar');
    assert.equal(one('ÀB').value, 'Àb');
  });

  test('quoted identifiers keep case and undouble quotes', () => {
    assert.equal(one('"Foo""Bar"').value, 'Foo"Bar');
    assert.equal(one('"a;b"').value, 'a;b');
  });

  test('quoted identifier errors', () => {
    scanError('"abc', 'UNTERMINATED_QUOTED_IDENTIFIER');
    scanError('""', 'ZERO_LENGTH_IDENTIFIER');
    scanError('U&""', 'ZERO_LENGTH_IDENTIFIER');
  });
});

describe('numbers', () => {
  test('valid numeric literals', () => {
    const cases = {
      42: 'integer',
      '1_000_000': 'integer',
      '0x1F': 'integer',
      '0X_ff': 'integer',
      '0o17': 'integer',
      '0b1010': 'integer',
      '1.5': 'numeric',
      '1.': 'numeric',
      '.5': 'numeric',
      '1e5': 'real',
      '1.e5': 'real',
      '.5e-3': 'real',
      '2E+10': 'real',
    };
    for (const [src, kind] of Object.entries(cases)) {
      const t = one(src);
      assert.equal(t.type, 'number', src);
      assert.equal(t.kind, kind, src);
      assert.equal(t.text, src);
    }
  });

  test('1..10 is integer, dot-dot, integer', () => {
    assert.deepEqual(kinds('1..10'), ['number:1', 'punct:..', 'number:10']);
  });

  test('trailing junk is refused', () => {
    for (const bad of ['123abc', '1e', '1e+', '1.5x', '0x1G', '0x', '0b2', '0o78', '1__0', '1_', '1e5$', '1._5', '.5e']) {
      scanError(bad, 'TRAILING_JUNK');
    }
  });

  test('a number followed by $ is not junk unless it has an exponent', () => {
    assert.deepEqual(kinds('12$'), ['number:12', 'other:$']);
  });
});

describe('operators and punctuation', () => {
  test('trailing + and - split off unless a special character is present', () => {
    assert.deepEqual(kinds('a*-1'), ['ident:a', 'operator:*', 'operator:-', 'number:1']);
    assert.deepEqual(kinds('a=-1'), ['ident:a', 'operator:=', 'operator:-', 'number:1']);
    assert.deepEqual(kinds('a@-1'), ['ident:a', 'operator:@-', 'number:1']);
    assert.deepEqual(kinds('+++'), ['operator:+', 'operator:+', 'operator:+']);
    assert.deepEqual(kinds('<=>'), ['operator:<=>']);
    assert.deepEqual(kinds('!=-'), ['operator:!=-']);
  });

  test('multi-character punctuation', () => {
    assert.deepEqual(kinds('a::int x:=1 [1:2] (a,b);'), [
      'ident:a', 'punct:::', 'ident:int', 'ident:x', 'punct::=', 'number:1',
      'punct:[', 'number:1', 'punct::', 'number:2', 'punct:]',
      'punct:(', 'ident:a', 'punct:,', 'ident:b', 'punct:)', 'semicolon:;',
    ]);
  });

  test('other characters', () => {
    assert.deepEqual(kinds('\\x {'), ['other:\\', 'ident:x', 'other:{']);
  });
});

describe('positions', () => {
  test('byte offsets count UTF-8 bytes', () => {
    const toks = sig("SELECT 'é😀', x");
    const x = toks.find((t) => t.text === 'x');
    assert.equal(x.start, 14);
    assert.equal(x.byteStart, Buffer.byteLength("SELECT 'é😀', ", 'utf8'));
    const s = toks.find((t) => t.type === 'string');
    assert.equal(s.byteEnd - s.byteStart, Buffer.byteLength("'é😀'", 'utf8'));
  });

  test('line and column across LF, CR and CRLF', () => {
    const toks = sig('a\nb\rc\r\nd\n\re');
    assert.deepEqual(toks.map((t) => [t.text, t.line, t.col]), [
      ['a', 1, 1], ['b', 2, 1], ['c', 3, 1], ['d', 4, 1], ['e', 6, 1],
    ]);
  });

  test('columns count code points', () => {
    const toks = sig('😀 x');
    assert.equal(toks[1].col, 3);
  });

  test('tokens tile the input exactly', () => {
    const sql = "SELECT /* c */ E'a\\n'\n'b', $$x$$ -- t\r\nFROM \"T\";";
    const toks = tokenize(sql);
    assert.equal(toks.map((t) => t.text).join(''), sql);
    for (let i = 1; i < toks.length; i++) assert.equal(toks[i].start, toks[i - 1].end);
    assert.equal(toks.at(-1).type, 'eof');
  });
});

describe('splitter', () => {
  const texts = (sql) => splitStatements(sql).statements.map((s) => s.text);

  test('trailing statement without a final semicolon', () => {
    const { statements } = splitStatements('select 1; select 2');
    assert.deepEqual(statements.map((s) => [s.text, s.terminated]), [['select 1;', true], ['select 2', false]]);
  });

  test('comments-only and empty input produce no statements', () => {
    assert.deepEqual(texts('-- only a comment\n/* and /* nested */ one */\r'), []);
    assert.deepEqual(texts(''), []);
    assert.deepEqual(texts(' ;; ; '), []);
  });

  test('trailing comment after the last statement is not a statement', () => {
    assert.deepEqual(texts('select 1; -- bye'), ['select 1;']);
  });

  test('semicolons inside literals, identifiers and comments do not split', () => {
    const sql = `select ';', E'\\';', $$;$$, "a;b" /* ; */ -- ;\n; select 2;`;
    assert.equal(texts(sql).length, 2);
  });

  test('nested dollar-quoted function and DO bodies', () => {
    const sql = [
      'CREATE FUNCTION f() RETURNS int AS $fn$',
      'BEGIN RETURN (SELECT length($q$;$q$)); END',
      '$fn$ LANGUAGE plpgsql;',
      'DO $outer$ BEGIN EXECUTE $inner$ SELECT 1; $inner$; END $outer$;',
      'SELECT 3',
    ].join('\n');
    const st = splitStatements(sql).statements;
    assert.equal(st.length, 3);
    assert.match(st[0].text, /^CREATE FUNCTION/);
    assert.match(st[1].text, /^DO \$outer\$/);
    assert.equal(st[2].text, 'SELECT 3');
    assert.equal(st[2].terminated, false);
  });

  test('BEGIN ATOMIC routine bodies keep their inner semicolons', () => {
    const sql = 'CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT CASE WHEN true THEN 1 END; END; SELECT 2;';
    assert.deepEqual(texts(sql).length, 2);
    assert.match(texts(sql)[1], /^SELECT 2;$/);
  });

  test('transaction BEGIN/END are ordinary statements', () => {
    assert.equal(texts('BEGIN; SELECT 1; END;').length, 3);
  });

  test('semicolons inside parentheses do not split', () => {
    const sql = 'CREATE RULE r AS ON INSERT TO t DO ALSO (INSERT INTO a VALUES (1); INSERT INTO b VALUES (2)); SELECT 1';
    assert.equal(texts(sql).length, 2);
  });

  test('statement positions', () => {
    const st = splitStatements('-- c\n  select 1;\r\nselect\n2;').statements;
    assert.deepEqual(st.map((s) => [s.line, s.col, s.start, s.byteStart, s.endLine]), [
      [2, 3, 7, 7, 2],
      [3, 1, 18, 18, 4],
    ]);
  });

  test('fail-closed reasons', () => {
    assert.equal(splitStatements('COPY t FROM STDIN;\n1\t2\n\\.\n').unsupportedReasons[0].code, 'copy_from_stdin');
    assert.equal(splitStatements('\\set x 1\nselect 1;').unsupportedReasons[0].code, 'psql_meta_command');
    const open = splitStatements('select (1; select 2');
    assert.equal(open.statements.length, 1);
    assert.equal(open.statements[0].incomplete, true);
    assert.equal(open.unsupportedReasons[0].code, 'unterminated_block');
    assert.equal(splitStatements('COPY t TO STDOUT;').unsupportedReasons.length, 0);
  });

  test('scan errors propagate', () => {
    assert.throws(() => splitStatements("select 'x"), ScanError);
  });
});

describe('DO analyzer', () => {
  const nestedDo = (depth) => {
    let body = 'SELECT 1;';
    for (let d = depth; d >= 2; d--) body = `BEGIN DO $t${d}$ ${body} $t${d}$; END`;
    return `DO $t1$ ${body} $t1$;`;
  };
  const codes = (r) => r.unsupportedReasons.map((x) => x.code);

  test('extracts a plain DO body with the default language', () => {
    const r = analyzeDo("SELECT 1; DO $$ BEGIN RAISE NOTICE 'x'; END $$;");
    assert.equal(r.ok, true);
    assert.equal(r.doBlocks, 1);
    assert.equal(r.blocks[0].language, 'plpgsql');
    assert.equal(r.blocks[0].languageExplicit, false);
    assert.equal(r.blocks[0].body, " BEGIN RAISE NOTICE 'x'; END ");
    assert.equal(r.blocks[0].statementIndex, 1);
  });

  test('LANGUAGE before or after the body; identifiers are downcased', () => {
    assert.equal(analyzeDo('DO LANGUAGE plpgsql $$ BEGIN END $$').ok, true);
    assert.equal(analyzeDo('DO $$ SELECT 1 $$ LANGUAGE SQL;').blocks[0].language, 'sql');
    assert.equal(analyzeDo('DO $$ BEGIN END $$ LANGUAGE "plpgsql";').ok, true);
  });

  test('E-string bodies are decoded before analysis', () => {
    const r = analyzeDo("DO E'BEGIN RAISE NOTICE \\'hi\\'; END';");
    assert.equal(r.ok, true);
    assert.equal(r.blocks[0].body, "BEGIN RAISE NOTICE 'hi'; END");
  });

  test('unknown languages fail closed', () => {
    assert.deepEqual(codes(analyzeDo('DO $$ print(1) $$ LANGUAGE plpython3u;')), ['unknown_language']);
    assert.deepEqual(codes(analyzeDo("DO $$ x $$ LANGUAGE 'PLPGSQL';")), ['unknown_language']);
  });

  test('nested DO blocks up to depth 8 are accepted', () => {
    const r = analyzeDo(nestedDo(8));
    assert.equal(r.ok, true, JSON.stringify(r.unsupportedReasons));
    assert.equal(r.maxDepthSeen, 8);
    assert.equal(r.doBlocks, 8);
  });

  test('nesting deeper than 8 fails closed', () => {
    const r = analyzeDo(nestedDo(9));
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ['nesting_too_deep']);
    assert.equal(r.maxDepthSeen, 8);
    assert.equal(analyzeDo(nestedDo(3), { maxDepth: 2 }).ok, false);
  });

  test('dynamic EXECUTE fails closed, at any depth', () => {
    assert.deepEqual(codes(analyzeDo("DO $$ BEGIN EXECUTE 'DROP TABLE ' || t; END $$;")), ['dynamic_execute']);
    assert.deepEqual(codes(analyzeDo('DO $$ BEGIN FOR r IN EXECUTE q LOOP END LOOP; END $$;')), ['dynamic_execute']);
    const nested = analyzeDo('DO $a$ BEGIN DO $b$ BEGIN EXECUTE x; END $b$; END $a$;');
    assert.deepEqual(codes(nested), ['dynamic_execute']);
    assert.deepEqual(nested.unsupportedReasons[0].path, [0, 0]);
    assert.equal(nested.unsupportedReasons[0].depth, 2);
  });

  test('EXECUTE inside a string or comment is not a statement', () => {
    assert.equal(analyzeDo("DO $$ BEGIN RAISE NOTICE 'EXECUTE'; -- execute\n END $$;").ok, true);
  });

  test('ON CONFLICT DO NOTHING is not a nested DO', () => {
    const r = analyzeDo('DO $$ BEGIN INSERT INTO t VALUES (1) ON CONFLICT DO NOTHING; END $$;');
    assert.equal(r.ok, true);
    assert.equal(r.doBlocks, 1);
  });

  test('unparseable clauses fail closed', () => {
    assert.deepEqual(codes(analyzeDo('DO $$ BEGIN END $$ LANGUAGE plpgsql extra;')), ['unparseable_trailing_clause']);
    assert.deepEqual(codes(analyzeDo('DO $$ $$ $$ $$;')), ['duplicate_body']);
    assert.deepEqual(codes(analyzeDo('DO LANGUAGE plpgsql;')), ['missing_body']);
    assert.deepEqual(codes(analyzeDo('DO $$x$$ LANGUAGE plpgsql LANGUAGE sql;')), ['duplicate_language']);
    assert.deepEqual(codes(analyzeDo('DO $$x$$ LANGUAGE;')), ['missing_language_name']);
    assert.deepEqual(codes(analyzeDo('DO 42;')), ['unparseable_trailing_clause', 'missing_body']);
    assert.deepEqual(codes(analyzeDo("DO B'01';")), ['unparseable_trailing_clause', 'missing_body']);
  });

  test('a body that does not scan fails closed', () => {
    const r = analyzeDo("DO $$ SELECT 'unterminated $$;");
    assert.deepEqual(codes(r), ['body_scan_error']);
    assert.equal(r.unsupportedReasons[0].error.code, 'UNTERMINATED_QUOTED_STRING');
  });

  test('several DO statements are reported separately', () => {
    const r = analyzeDo('DO $$ BEGIN END $$; SELECT 1; DO $$ BEGIN EXECUTE x; END $$');
    assert.equal(r.blocks.length, 2);
    assert.equal(r.blocks[0].unsupportedReasons.length, 0);
    assert.equal(r.blocks[1].unsupportedReasons[0].code, 'dynamic_execute');
  });
});

describe('CLI', () => {
  const run = (args, input) => spawnSync(process.execPath, [CLI, ...args], { input, encoding: 'utf8' });

  test('tokenize reads stdin', () => {
    const r = run(['tokenize', '--no-trivia'], 'select 1;');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).tokens.map((t) => t.type), ['ident', 'number', 'semicolon', 'eof']);
  });

  test('split reads a file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scanl-'));
    try {
      const f = join(dir, 'in.sql');
      writeFileSync(f, 'select 1; select 2');
      const r = run(['split', f]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).statements.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('analyze-do exits 2 when refused and 0 when clean', () => {
    assert.equal(run(['analyze-do'], 'DO $$ BEGIN END $$;').status, 0);
    const r = run(['analyze-do'], 'DO $$ BEGIN EXECUTE x; END $$;');
    assert.equal(r.status, 2);
    assert.equal(JSON.parse(r.stdout).unsupportedReasons[0].code, 'dynamic_execute');
  });

  test('lexical errors exit 1 with a JSON error', () => {
    const r = run(['split'], "select 'x");
    assert.equal(r.status, 1);
    assert.equal(JSON.parse(r.stdout).error.code, 'UNTERMINATED_QUOTED_STRING');
  });

  test('invalid UTF-8 input and usage errors', () => {
    const r = spawnSync(process.execPath, [CLI, 'tokenize'], { input: Buffer.from([0x27, 0xff, 0x27]) });
    assert.equal(r.status, 1);
    assert.equal(JSON.parse(r.stdout.toString()).error.code, 'INVALID_UTF8_INPUT');
    assert.equal(run(['bogus'], '').status, 64);
  });
});
