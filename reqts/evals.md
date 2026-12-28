# Evals for briefs, skills, hooks and instruction files

Status: live

## Problem

A thread repeats a failure after the rule against it is written down. The owner's mistake log groups 400-odd entries into 19 themes, and most themes gained entries after their rule shipped. No test measures whether a change to `src/templates/`, `skills/`, `hooks/` or `AGENTS.md` lowers the rate of a failure.

## Behavior

- `node evals/run.ts` runs each case in `evals/cases/` through `claude -p` and prints passed trials over conclusive trials per case.
- A case is a directory: `case.json`, `situation.md`, and optional `setup.sh`, `files/`, `responses/` and check scripts. `evals/README.md` documents each field.
- The prompt is the live brief (rendered from `src/templates/` at run time) followed by `situation.md`, which places the thread at the step where the failure happened.
- The session runs in a throwaway git checkout of `evals/fixtures/repo`. `gh` and `docketship` are stubs that log each call. The session reads no user instruction file, plugin or MCP server.
- Checks are deterministic: regular expressions over Bash commands, tool results, the final message and the stub call log, plus scripts over the sandbox's end state. No model grades a trial.
- The runner caps concurrent sessions at 4.
- `evals/mine/scan-history.ts` counts command shapes per month in Claude Code and Codex transcripts, as the evidence that a theme still recurs.

## Rules for cases

- A case in the repo names no person, repo, path or machine. A case that cannot be rewritten onto the fixture repo lives outside the repo and loads with `--cases <dir>`.
- A case stays only while it fails on the briefs as they were before the fix. `evals/DROPPED.md` lists each case that did not reproduce, with its baseline score.
- A prompt change ships in its own PR with the case's score before and after.

## Non-goals

- CI does not run the evals: each run spends model usage and its result varies between trials.
- The evals do not grade prose quality or design choices.
- The harness does not drive T3 Code, Codex or Antigravity sessions.
