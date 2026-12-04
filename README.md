# scanl-ts

A clean-room PostgreSQL SQL lexer, statement splitter, literal decoder and `DO` block analyzer for Node.js 22+, with zero runtime dependencies.

It was written from PostgreSQL's public lexical-structure documentation and the public `scan.l` rule set, and it follows those rules where they surprise people:

- `--` comments end at LF **or a bare CR**.
- `/* ... */` comments **nest** (unlike ANSI SQL).
- `'a'` followed by a newline and `'b'` is **one** constant, `'ab'`. A line comment may sit between the pieces, but a block comment may not.
- `E'...'` keeps backslash escapes across those newline continuations.
- `U&'...'` escapes, including a custom `UESCAPE 'c'`, are decoded **after** the pieces are joined.
- `$tag$ ... $tag$` dollar quotes are separate from plain strings, near-miss tags (`$ta$`, `$tagX$`, `$TAG$`) never close them, and a `$` inside an identifier (`foo$bar`) never opens one.

Every lexeme is matched with a sticky (`/y`) regular expression or a forward-only search, so scanning is linear in the input size. `npm run bench` checks that against hostile inputs from 50 KB to 5 MB.

## Install

```sh
npm install scanl-ts
```

Or clone this repository; there is nothing to build.

## API

```js
import { tokenize, lex, splitStatements, analyzeDo, ScanError } from 'scanl-ts';

tokenize("SELECT E'a\\n'\n'b' AS x; -- done");
// [{ type: 'ident', text: 'SELECT', value: 'select', start: 0, end: 6,
//    byteStart: 0, byteEnd: 6, line: 1, col: 1, endLine: 1, endCol: 7 }, ...,
//  { type: 'string', kind: 'escape', value: 'a\nb', continuations: 1, ... }, ...,
//  { type: 'eof', ... }]

splitStatements('select 1; select $$;$$; select 2');
// { statements: [{ text: 'select 1;', terminated: true, ... },
//                { text: 'select $$;$$;', terminated: true, ... },
//                { text: 'select 2', terminated: false, ... }],
//   unsupportedReasons: [] }

analyzeDo("DO $$ BEGIN EXECUTE 'drop table ' || t; END $$;");
// { ok: false, doBlocks: 1, maxDepthSeen: 1, blocks: [...],
//   unsupportedReasons: [{ code: 'dynamic_execute', depth: 1, path: [0], ... }] }
```

### Tokens

| `type` | Notes |
| --- | --- |
| `whitespace`, `line_comment`, `block_comment` | Trivia. Left out when `includeTrivia: false`. |
| `ident` | `value` is the identifier with ASCII letters downcased. `$` is allowed after the first character. |
| `quoted_ident` | `kind` is `standard` or `unicode` (`U&"..."`). `value` is decoded. |
| `string` | `kind` is `standard`, `escape` (`E'`), `unicode` (`U&'`), `bit` (`B'`), `hex` (`X'`) or `national` (`N'`). `value` is decoded; `continuations` counts joined pieces; `uescape` is set for `unicode`. |
| `dollar_string` | `tag` is the delimiter (`$tag$`), `value` the raw body. |
| `number` | `kind` is `integer`, `numeric` or `real`; `radix` is 2, 8, 10 or 16. Underscores are accepted as in PostgreSQL 16+. |
| `param` | `$1`, with numeric `value`. |
| `operator` | Operator text after PostgreSQL's truncation rules (`*-1` is `*`, `-`, `1`; `@-1` is `@-`, `1`). |
| `punct` | `,` `(` `)` `[` `]` `.` `..` `:` `::` `:=` |
| `semicolon`, `other`, `eof` | `other` is a single character that starts no token (`\`, `{`, a lone `$`). |

Every token carries `start`/`end` (UTF-16 offsets), `byteStart`/`byteEnd` (UTF-8 offsets), and 1-based `line`/`col`/`endLine`/`endCol`. LF, CR and CRLF each end a line; columns count Unicode code points.

`lex(text, options, emit)` is the streaming form: it calls `emit(token)` for each token and keeps nothing.

Options: `includeTrivia` (default `true`), `standardConformingStrings` (default `true`; when `false`, backslashes in `'...'` are escapes and `U&` literals are refused, as PostgreSQL does).

### Errors

Lexical errors throw `ScanError` with `code`, `offset`, `byteOffset`, `line` and `col`:

`UNTERMINATED_BLOCK_COMMENT`, `UNTERMINATED_QUOTED_STRING`, `UNTERMINATED_DOLLAR_STRING`, `UNTERMINATED_QUOTED_IDENTIFIER`, `ZERO_LENGTH_IDENTIFIER`, `TRAILING_JUNK`, `INVALID_UNICODE_ESCAPE`, `INVALID_UESCAPE`, `INVALID_BYTE_SEQUENCE`, `NUL_IN_STRING`, `UNSAFE_UNICODE_STRING`.

### Statement splitter

A statement ends at a semicolon outside parentheses and outside the `BEGIN ... END` body of a SQL-standard routine (`CREATE [OR REPLACE] FUNCTION|PROCEDURE ... BEGIN ATOMIC ... END`). Comment-only input and empty statements (`;;`) produce no statements. A final statement with no semicolon is returned with `terminated: false`.

`unsupportedReasons` reports input the splitter cannot vouch for: `copy_from_stdin` (inline COPY data follows), `psql_meta_command` (a `\` command), `unterminated_block` (input ended inside parentheses or a routine body).

### DO analyzer

`analyzeDo(text, { maxDepth = 8 })` finds every top-level `DO` statement, reads its clauses (`LANGUAGE` before or after the code, identifier or string language name), decodes the body and analyzes it, recursing into `DO` statements nested in a body. It fails closed: `ok` is `true` only when `unsupportedReasons` is empty.

| Reason | When |
| --- | --- |
| `unknown_language` | Language is not `plpgsql` or `sql`. |
| `nesting_too_deep` | A `DO` nested deeper than `maxDepth` (8). |
| `dynamic_execute` | The body contains `EXECUTE` (dynamic SQL), at any depth. |
| `unparseable_trailing_clause` | Anything other than a code string or `LANGUAGE name`. |
| `duplicate_body`, `duplicate_language`, `missing_body`, `missing_language_name` | Malformed clause lists. |
| `body_scan_error` | The body itself does not scan. |

## CLI

```sh
scanl tokenize [--no-trivia] [file|-]
scanl split [file|-]
scanl analyze-do [--max-depth N] [file|-]
```

Reads a file or stdin and prints JSON. Exit codes: `0` ok, `1` lexical error (JSON `error` object on stdout), `2` `analyze-do` refused the input, `64` usage error, `66` unreadable input. Input must be valid UTF-8.

## Checks

```sh
npm test               # node:test suite: every scan.l edge case listed above, plus CLI
npm run bench          # linear-scaling check, 50 KB to 5 MB hostile inputs; writes bench-results.json
npm run mutation-test  # injects 36 realistic bugs, one per guard; every one must fail the suite; writes mutation-results.json
```

See [FAILURE_MODES.md](FAILURE_MODES.md) for what this library refuses, what it does not model, and how each guard is proven.

## License

MIT. See [LICENSE](LICENSE).
