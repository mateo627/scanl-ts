# Failure modes

This file lists the ways a SQL scanner, splitter or `DO` analyzer can go wrong, what scanl-ts does about each one, and which check proves it. It was written before the guards were implemented and kept in step with them.

## How each guard is proven

- `npm test` exercises every behaviour below with a passing case and a refusal case.
- `npm run mutation-test` copies the sources to a temporary directory, injects one realistic bug per guard (36 mutants, listed in `tests/mutation-test.mjs`), and requires the test suite to fail for every one. The unmutated copy must pass first.
- `npm run bench` scans hostile inputs at 50 KB, 500 KB and 5 MB and fails if the cost per byte at 5 MB is more than 8 times the cost at either smaller size. A quadratic scanner would be about 100 times worse.

## Scanner

| Failure mode | Handling | Proof |
| --- | --- | --- |
| A `--` comment runs past a bare CR and swallows the next statement. | Line comments end at LF or CR. | Test "a bare CR terminates a -- comment"; mutant "bare CR no longer ends a -- comment". |
| Nested `/* /* */ */` ends at the first `*/`, exposing comment text as SQL. | Depth counter; unbalanced nesting is `UNTERMINATED_BLOCK_COMMENT`. | Block comment tests; two mutants. |
| An operator swallows the start of a comment (`a+--c`, `a*/*c*/`). | Operator runs are cut at `--` or `/*`. | Mutant "operator swallows a comment start". |
| `'a'` newline `'b'` read as two constants, or `'a' 'b'` on one line read as one. | Continuation requires a newline; line comments may sit between pieces, block comments may not. | Continuation tests; three mutants. |
| `E'...'` continuation pieces read as standard strings, so `\'` ends the literal early. | Backslash mode applies to every piece. | Mutant "continuation pieces lose backslash mode". |
| `U&` escapes decoded per piece, so an escape split across pieces fails or decodes wrongly; `UESCAPE` ignored or not validated. | Pieces are joined, then decoded with the `UESCAPE` character, which must be one ASCII character that is not a hex digit, `+`, a quote or whitespace. | U& tests; three mutants. |
| Byte escapes (`\xC3`) produce invalid UTF-8, or `\0` injects a NUL. | Decoded bytes must be valid UTF-8; NUL is refused. | Mutant "invalid UTF-8 from byte escapes accepted". |
| A near-miss tag (`$ta$`, `$tagX$`, `$TAG$`) closes a dollar string, or swallows the `$` the real tag starts with (`$x$tag$`). | Only the exact opening tag closes; a near miss gives back its final `$`. | Dollar tests; two mutants. |
| `foo$bar$` read as an identifier followed by a dollar quote. | `$` is an identifier character after the first one. | Mutant "$ no longer allowed inside identifiers". |
| `123abc`, `0x1G`, `1__0` accepted. | Trailing junk rules from PostgreSQL 15+. | Number tests; mutant "numeric trailing junk accepted". |
| Positions wrong after CRLF or multibyte characters. | One forward-only cursor computes UTF-16 offsets, UTF-8 byte offsets, lines and code-point columns. | Position tests; two mutants. |
| Catastrophic backtracking or quadratic rescans on hostile input. | Sticky regexes with single character-class loops; forward-only searches; cached operator-run, cut and special-character cursors. | `npm run bench`. A quadratic operator rescan was found by the bench during development and fixed. |

## Splitter

| Failure mode | Handling | Proof |
| --- | --- | --- |
| The last statement is dropped because it has no semicolon. | Returned with `terminated: false`. | Mutant "trailing statement without semicolon dropped". |
| Comment-only input or `;;` produces empty statements. | Statements start at the first significant token. | Mutant "empty statements emitted". |
| Semicolons inside parentheses (`CREATE RULE ... DO (a; b)`) split the statement. | Parenthesis depth. | Mutant "parentheses not tracked". |
| Semicolons inside `BEGIN ATOMIC ... END` routine bodies split the routine. | Routine-header detection plus `BEGIN`/`CASE`/`END` depth. | Two mutants. |
| COPY data or psql meta-commands are read as SQL. | Reported in `unsupportedReasons` (`copy_from_stdin`, `psql_meta_command`). | Mutant "COPY FROM STDIN not flagged". |

## DO analyzer

All refusals are reported in `unsupportedReasons`, and `ok` is `false` whenever any reason is present.

| Failure mode | Reason | Proof |
| --- | --- | --- |
| A body in an unknown language is analyzed as if it were PL/pgSQL. | `unknown_language` | Mutant "unknown language accepted". |
| Deep nesting exhausts the stack or hides code. | `nesting_too_deep` beyond depth 8. The cap also keeps analysis linear (at most 9 passes over the input). | Mutant "nesting limit off by one"; bench "nested DO bodies". |
| Dynamic SQL (`EXECUTE`) runs code the analyzer cannot see. | `dynamic_execute`, at every depth. | Mutant "dynamic EXECUTE accepted". |
| Extra or malformed clauses are silently ignored. | `unparseable_trailing_clause`, `duplicate_body`, `duplicate_language`, `missing_body`, `missing_language_name`. | Two mutants. |
| A body that does not scan is treated as empty. | `body_scan_error`, with the scanner error attached. | Mutant "body scan errors swallowed". |
| `ON CONFLICT DO NOTHING` mistaken for a nested `DO`. | A nested `DO` must be followed by a string or `LANGUAGE`. | Mutant "ON CONFLICT DO NOTHING treated as nested DO". |

## Known limits (not modelled)

- Identifiers longer than 63 bytes are not truncated (PostgreSQL truncates them with a notice).
- Keywords are not classified; every bare word is an `ident`. The splitter and analyzer only look at the words they need.
- `N'...'` is returned as one `string` token of kind `national`; PostgreSQL's grammar sees it as `NCHAR` plus a string.
- `UESCAPE` must be followed by a plain `'...'` literal; `E'...'` and dollar-quoted forms are refused rather than guessed.
- Only UTF-8 server encoding is modelled. Byte escapes are validated as UTF-8.
- psql variables (`:name`, `:'name'`) and backslash commands are not interpreted; the splitter flags meta-commands.
- `EXECUTE` is refused anywhere in a `DO` body, including the harmless SQL-level `EXECUTE prepared_name`. This is deliberate: the analyzer cannot tell them apart without a full PL/pgSQL parser, so it refuses both.
- The splitter's routine-body rule follows the documented `BEGIN ATOMIC` form only; it does not parse full PL/pgSQL.
