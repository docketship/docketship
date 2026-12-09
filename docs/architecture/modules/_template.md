# <module>: <one sentence on what this module does for the product>

Paths: `src/<dir>/`, `src/<file>.ts`
Size: <N> source lines in <F> files; tests <U> unit files, <I> integration files, <C> contract files.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| <who calls in, or what is read: HTTP route, port call, file, state store key, env, webhook> | <TS type or zod schema, with `file:line`> | `<file:line>` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| <what it returns, writes, sends, or spawns> | <type, with `file:line`> | `<file:line>` |

## Formats

Each cross-boundary type, where it is defined, and whether a runtime schema (zod) checks it at the boundary. Name types that are defined twice.

## Depends on, used by

- Imports from: <modules>
- Imported by: <modules> (from `rg -l "from '.*<dir>/" src`)

## Documented

Which `reqts/` or `docs/` files describe this module, and whether each one still matches the code (cite the line that drifted).

## Clarity

Grade 1 (opaque) to 5 (obvious from names and types), then the reasons, each with `file:line`: file size, closure size, mixed concerns, stringly-typed data, regex parsing of prose, test-mode branches.

## Tests

Which tests exercise this module at its boundary (HTTP, CLI, port fake) and which test internals (call counts, private helpers). Name the prune candidates with file and reason.

## Lean-down

Deletion candidates. Each one carries the search that shows it has no live caller, or names the caller that blocks it.

## Questions for James

Decisions only James can make, one line each.
