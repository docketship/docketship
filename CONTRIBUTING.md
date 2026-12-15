# Contributing

Docketship is an alpha. Issues and pull requests are welcome.

## Set up

- Node 24 (see `.nvmrc`) and pnpm. Do not use npm or yarn.
- `pnpm install`, then `pnpm build`.
- `pnpm dev:sandbox` boots a local sandbox hub and web UI with fake GitHub and agent state (no external credentials required).

## Check your change

- `pnpm check` runs typecheck, lint, and affected tests in one command.
- `pnpm typecheck` runs `tsc` on the root workspace and `relay/`.
- `pnpm lint` checks ports-and-adapters I/O (`scripts/lint-io.ts`), regex complexity (`scripts/lint-regex.ts`), module boundaries (`scripts/lint-boundaries.ts`), and unused exports (`knip`).
- `pnpm test:unit` runs the fast pure unit suite (~14s).
- `pnpm exec vitest run --maxWorkers=2 <test file>` runs one test file. Avoid bare `pnpm test` (it spawns one worker per CPU core).
- `pnpm test:full` runs the full cached suite; run it once before pushing.
- Write the failing test first, at the HTTP or CLI boundary. No test calls a real `gh`, `git fetch`, or T3 server; inject fakes through ports.

## Stories and pull requests

Work is tracked as a GitHub issue with `## Done when`, `## Won't`, and `## Related` sections. Each `## Done when` line starts with `test:`, `cmd:`, `owner:`, or `journey:` (lint with `docketship done-check --lint <file>`, file with `docketship story file`).

Open one branch against `develop` per issue (`story/<id>-<slug>` or `chore/<slug>`). Use conventional commit subjects (`feat`, `fix`, `docs`, `chore`, `refactor`, `test`, `build`, `ci`, `perf`). For paired or co-authored changes, include a `Co-authored-by: <name> <email>` trailer.

## Security

Report vulnerabilities through a private advisory as [SECURITY.md](SECURITY.md) describes.
