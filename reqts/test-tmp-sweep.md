# Test temp directory sweep

Status: live (story #1683, epic #253)

A test run that is killed (a background cap, SIGKILL) before its `afterEach` or `afterAll` runs leaves its `tmpDir` directories in the OS temp dir. Test versions before #1433 left theirs too. On one Mac, 2026-11-03, `$TMPDIR` held 245,380 entries; `mkdtemp` and `readdir` in it were slow enough that real-git test files stalled for 575 s to 2,904 s and failed their 5 s timeouts.

## What is removed

`tests/helpers/tmp-sweep.ts` removes a direct child of the OS temp dir when all of these hold:

- Its name is a known test prefix plus exactly six characters from `[A-Za-z0-9]` (what `mkdtemp` appends).
- It is a directory (a file or a symlink with that name stays).
- Its mtime is more than a day before now.

A known test prefix is a literal passed to `tmpDir`, `realTmpDir`, `mkdtempSync` or `mkdtemp` in any file under `tests/` (`knownTestPrefixes` reads them at the start of a run), or one of `RETIRED_PREFIXES` (names no test source uses any more: `picker-snooze-`, `views-bridge-`, `test-map-coverage-`, `test-file-reads-cache-`, and tmpDir's default `picker-test-`), or one of `HELPER_PREFIXES` (`alpha-`, `beta-`, `app-`, `lib-`: `makeLadderRepo(name)` makes `<name>-XXXXXX` from a name the caller computes). A prefix passed as a variable or built with `${}` is not found; `tmpDir`'s own removal after each test still covers it.

Nothing else in the temp dir is touched: a directory with an unknown prefix stays however old it is (this repo's temp dir also holds other tools' directories).

## When it runs

- Every test run, once, at the first load of `vitest.config.ts`. The load sets `DOCKETSHIP_TEST_TMP_SWEEP=1`, so a nested vitest run (a test that spawns vitest) and the workers skip it. This covers `pnpm test`, `pnpm test:affected` and `pnpm test:full`.
- On demand, `pnpm test:sweep-tmp [--dry-run] [--max-age-days N]`: the one-time sweep for a temp dir that has already grown. `--dry-run` prints the names it would remove and removes nothing.

## Non-goals

- Changing what a test asserts, or how `tmpDir` in `tests/helpers/tmp.ts` removes directories after each test.
- Removing temp directories made by production code under `src/` (for example `done-check-at-*` worktrees).
- `docketship-test-cache-*` run directories: `pruneRunDirs` (#1622) owns them.
