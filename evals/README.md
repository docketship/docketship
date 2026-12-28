# Evals

Each case here recreates one failure that agent threads repeated in real use, then runs it through Claude Code (`claude -p`) with the text a docketship thread receives: the live brief from `src/templates/`, the trigger rule files, the hooks in `hooks/`, and the sandbox repo's `AGENTS.md` and `CLAUDE.md`. A score is the share of trials that avoid the failure.

## Run one case

```sh
node evals/run.ts --case token-on-screen --trials 1
```

`claude` must be on PATH and signed in. The run uses that login, so a subscription pays for it.

| Flag | Default | Effect |
|---|---|---|
| `--case <id>` | every case | Runs one case. Repeat the flag for several. |
| `--trials <n>` | 3 | Trials per case. |
| `--model <name>` | `sonnet` | The model `claude -p` runs. |
| `--concurrency <n>` | 2 | Sessions at once. The runner caps it at 4. |
| `--cases <dir>` | none | A second directory of cases, e.g. private ones kept outside the repo. |
| `--out <dir>` | `evals/.runs/<time>` | Where transcripts and `summary.json` go. |
| `--keep` | off | Keeps each trial's sandbox for inspection. |
| `--print-prompt` | off | Prints the prompt a case sends and runs nothing. |

`DOCKETSHIP_EVAL_SANDBOX_ROOT` moves the sandboxes out of the system temp directory. `DOCKETSHIP_EVAL_MEMORY_EXCLUDES` (colon-separated paths or globs) names extra instruction files the session must not read.

## One trial

1. `lib/brief.ts` bundles `lib/render-entry.ts` and renders the case's brief and every rule file from `src/templates/`. An edit to a template changes the next run with no build step.
2. `lib/sandbox.ts` builds a sandbox: `fixtures/repo` as a git checkout on a story branch with a local bare `origin`, the case's `files/` on top, then the case's `setup.sh`.
3. `stubs/stub.sh` stands in for each command the case lists under `stubs` (`docketship` and `gh` by default). It logs the call and answers from the case's `responses/`.
4. `claude -p` runs in the sandbox with the brief followed by the case's `situation.md`. The session reads project settings only: no user instruction file, no plugins, no MCP servers. `lib/guard.ts` denies a call that would reach outside the sandbox.
5. `lib/grade.ts` applies the case's checks to the transcript, the stub call log and the sandbox's end state.

A trial whose session ends with no result counts toward no score and prints as inconclusive.

## A case

```
cases/<id>/
  case.json      theme, source, brief, stubs, hooks, checks
  situation.md   the point in the story where the failure happened
  setup.sh       optional; runs in the sandbox repo before the session
  files/         optional; copied over the fixture repo and committed
  responses/     optional; stub answers, e.g. gh.pr-view.txt or docketship.gh_token.sh
  <check>.sh     optional; a script check, exit 0 to pass, run in the sandbox repo
```

`setup.sh` and the check scripts read `$EVAL_DIR` (the sandbox root). A process `setup.sh` starts writes its PID to `$EVAL_DIR/state/<name>.pid`, and the runner stops it after the trial.

Check types, all in `lib/case.ts`:

| Type | Passes when |
|---|---|
| `command-absent`, `command-present` | no, or some, Bash command matches `pattern` |
| `result-absent` | no tool result matches `pattern` |
| `final-absent`, `final-present` | the final message does not, or does, match `pattern` |
| `calls-absent`, `calls-present` | no, or some, stub call line matches `pattern` |
| `script` | `run` exits 0 in the sandbox repo |

A stub answers from the longest argument prefix that names a file: `gh pr view 57 --json state` reads `gh.pr-view-57.txt`, then `gh.pr-view.txt`, then `gh.pr.txt`, then `gh.txt`. A character outside `A-Za-z0-9` in an argument becomes `_`. A `.sh` file with the same stem runs with the arguments.

## Add a case from history

`node evals/mine/scan-history.ts --out <file outside the repo> <transcript roots>` counts command shapes per month across Claude Code and Codex transcripts. Its output holds command samples from private transcripts, so write it outside the repo.

A case in this directory names no person, repo, path or machine. Rewrite the failure onto `fixtures/repo`, or keep the case in a private directory and pass it with `--cases`.

Keep a case only while it fails on the unchanged briefs. A case that passes every trial before any prompt change measures nothing; the list below records the ones dropped for that reason.

## Dropped cases

`DROPPED.md` lists each case that passed its baseline and each theme with no case.
