# Contributing

Docketship is an alpha. Issues and pull requests are welcome.

## Set up

- Node 24 (see `.nvmrc`) and pnpm. Do not use npm or yarn.
- `pnpm install`, then `pnpm build`.

## Check your change

- `pnpm typecheck` runs `tsc` on the app and on `relay/`.
- `pnpm lint` checks that I/O stays under `src/adapters/`.
- `pnpm exec vitest run --maxWorkers=2 <test file>` runs one test file. A bare `pnpm test` starts one worker per core.
- `pnpm test:full` runs the full suite; run it once before you push.
- Write the failing test first, at the HTTP or CLI boundary. No test calls a real `gh`, `git fetch` or T3 server; inject the runner.

## Stories

Work is a GitHub issue with `## Design`, `## Done when` and `## Won't` sections. Each `## Done when` line starts with `test:`, `cmd:` or `owner:`. A pull request closes one issue and is one branch against `develop`, named `story/<id>-<slug>`. Commit messages follow conventional commits (`feat`, `fix`, `docs`, `chore`, `refactor`, `test`, `build`, `ci`, `perf`).

## How public pull requests land

The maintainer develops in a separate private repository and publishes squashed exports to this one. A pull request opened here is reviewed here, then ported to the development repository as a commit with a `Co-authored-by: <your name> <your email>` trailer. The port appears in a later export and your authorship stays on the commit. This repository's pull request is closed with a link to the release that carries it.

## Security

Report vulnerabilities through a private advisory, as `SECURITY.md` describes.
