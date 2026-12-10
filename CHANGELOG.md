# Changelog

All notable changes are listed here, newest first.

## 0.1.5

- Add `--harness t3|claude-code` to `docketship setup` and `docketship join` so users can install and run Docketship with Claude Code alone (no T3 Code required).
- Point `pnpm dev:sandbox` at `node dist/cli.js sandbox up` so it launches the full sandbox hub and V2 UI as documented.

## 0.1.4

- Fix `docketship update` to install `docketship@latest` from npm instead of the unused `alpha` dist-tag.
- Stamp `package.json`'s real release version into `docketship --version` and the hub footer badge at build time.
- Format `docketship --help` as a clean multi-line command list and document `--harness t3|claude-code` on `agent run`.
- Add CI `gate` rollup check for live auto-updates (#14) and `CODE_OF_CONDUCT.md`.

## 0.1.3

- Unify hub authentication on named per-machine API tokens (`DOCKETSHIP_API_TOKEN`) minted automatically by `docketship setup` and `docketship join` and accepted by `docketship agent run` and `/agent-link` (#6).
- Fix API-outage PR retries to invoke `start-new` (resolving to Fix) instead of `retry`, and unblock + auto-archive `settle-closed` threads so dead threads leave T3's project sidebar (#7).
- Add Node 22 `node:sqlite` BLOB key decoding for NUL-bearing record IDs in `sqlite-state-store`.
- Add local pre-commit/pre-push leak guards (`scripts/git-leak-guard.ts`), outbound GitHub story leak checks (`src/core/outbound-leak.ts`), public CI workflows, and GitHub issue/PR templates.

## 0.1.2

- First public open-source release on `docketship/docketship` and npm (`docketship@0.1.2`), featuring deterministic row state machines, `--harness claude-code`, policy `approvals:` gates with reviewer nudges, single unified `docketship` skill, and local sandbox mode.

## 0.1.0-alpha

- Initial public alpha.
