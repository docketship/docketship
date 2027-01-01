# hooks: two Claude Code hooks and three slash commands that read docketship state from inside a Claude thread

Paths: `src/hooks/` (4 files), `hooks/` (2 shell shims), `commands/` (3 markdown files), `src/hooks/install.ts` (`docketship hooks install` and `hooks uninstall`); reused logic in `src/core/provider-guard.ts`
Size: 801 source lines in 4 files (`goal-stop-cap.ts` 378, `ask-gate.ts` 325, `stop-transcript.ts` 81, `hook-cli.ts` 17), 2 shims of 26 lines each, 3 command files of 12 to 17 lines (`wc -l`); tests: 2 unit files (`tests/unit/ask-gate.test.ts` 35 `it` and `describe` blocks, `tests/unit/goal-stop-cap.test.ts` 36), 3 integration files (`tests/integration/hooks-install.test.ts`, `story-budget.test.ts`, `claude-commands.test.ts`), 0 contract files.

## Inputs

| Input | Format | Entry point |
|---|---|---|
| PreToolUse event for AskUserQuestion on stdin | `AskGateInput` `src/hooks/ask-gate.ts:110`, `JSON.parse(...) as AskGateInput` | `askGateMain` `ask-gate.ts:290-292` |
| Stop event on stdin | `StopHookInput` `src/hooks/stop-transcript.ts:19`, `JSON.parse(...) as StopHookInput` | `goalStopCapMain` `goal-stop-cap.ts:364-366` |
| Claude Code transcript JSONL (tail 256 KB, head 64 KB) | `TranscriptEntry` `stop-transcript.ts:12`, each line `JSON.parse(...) as TranscriptEntry` | `readTranscriptTail` `stop-transcript.ts:64`, `parseTranscriptEntries` `:49` |
| Brief anchors inside the transcript | regexes: `^Policy: merge=true` `ask-gate.ts:213`, `^Merge: (allowed\|held)` `:219`, `this story's record: <url>` `goal-stop-cap.ts:40` | `policyMergeTrue` `ask-gate.ts:215`, `goalIssueRef` `goal-stop-cap.ts:148` |
| Story issue text and goal state | `gh api` output | `fetchIssue` `goal-stop-cap.ts:186`, `fetchGoalState` `:228` |
| Fingerprint of the last Stop | file `<stateDir>/goal-stop-fingerprints/<key>` | `fileFingerprintStore` `goal-stop-cap.ts:242` |
| Denial counts | file `<os.tmpdir()>/docketship-ask-gate/<session>.json` | `readCounts` `ask-gate.ts:254` |
| Hub verdict | `POST /api/limits/budget:turn` answer, zod `TurnAnswerSchema` `src/budget/story-budget.ts:349` | `hubTurnRecorder` `story-budget.ts:359`; with no hub configured `turnRecorderFor` (`src/hooks/goal-stop-cap.ts`) records nothing |
| `docketship hook <name>` | argv | `src/cli/commands.ts:236`, `src/hooks/hook-cli.ts:11` |
| Slash command text | markdown with frontmatter `description` | `commands/dag.md`, `next.md`, `status.md` (deleted in chore/docketship-audit-cleanup) |
| Env | `DOCKETSHIP_CLI`, `DOCKETSHIP_NODE` (shims), `DOCKETSHIP_HUB_URL`, `DOCKETSHIP_HUB_TOKEN`, `DOCKETSHIP_GH_BIN` | `hooks/*.sh:8,13`, `goal-stop-cap.ts:187,345` |

## Outputs

| Output | Format | Exit point |
|---|---|---|
| ask-gate deny | stdout `{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason } }` | `ask-gate.ts:317` |
| ask-gate allow after two denials | same shape, `permissionDecision: 'allow'`, `additionalContext` | `ask-gate.ts:319` |
| goal-stop-cap stop | stdout `{"continue": false}` | `goalStopCapMain` `goal-stop-cap.ts:364-374` |
| Turn count | `POST <hub>/api/limits/budget:turn` body `{ story: "owner/repo#N" }` | `src/budget/story-budget.ts:359` |
| Denial counts, fingerprint | JSON and text files | `ask-gate.ts:316`, `goal-stop-cap.ts:254` |
| Exit code | always 0 | `ask-gate.ts:324`, `goal-stop-cap.ts:373`, shims `exit 0` |
| Slash commands | text the model reads, which run `~/.claude/bin/conductor-dag`, `next`, `conductor-threads` | `commands/*.md` |
| Registration | `~/.claude/settings.json` entries (PreToolUse matcher AskUserQuestion; Stop, timeout 15) | `src/hooks/install.ts:11-16` |

## Formats

| Type | Defined | Runtime schema |
|---|---|---|
| Hook stdin (both hooks) | `AskGateInput`, `StopHookInput` (index signature `[key: string]: unknown`) | none; cast after `JSON.parse` |
| Transcript line | `TranscriptEntry`, `ContentBlock` `stop-transcript.ts:5,12` | none; cast. The format is Claude Code's, not documented in this repo. |
| Hook stdout | literal objects | none |
| `TurnVerdict` | `TurnAnswerSchema` `story-budget.ts:206` | zod; null on any mismatch |
| `POST /api/limits/budget:turn` body | `BudgetTurnDataSchema` zod `packages/hub/src/schemas.ts:193` (`/^[\w.-]+\/[\w.-]+#[1-9]\d*$/`) | zod |
| Question rules | 8 rules `f, a, b, c, d, e, g, h` in `RULES` `ask-gate.ts:94`, spec `reqts/question-tiers.md` | regex over question text |

Types defined twice: none. The two hooks share `stop-transcript.ts`.

## Depends on, used by

- Imports from: `src/producer` (1: `status-comment.ts` marker reader), `src/ports`, `src/state/json-file.ts`, `src/github-writes/issue-ref.ts`, `src/config/config.ts`, `src/budget`.
- Imported by: `src/cli/commands.ts:270` (the `hook` command loads `hook-cli.ts` on demand) and `src/core/provider-guard.ts:7-7` (`evaluateAskGate`, `REJECTION_CAP`).
- `src/core` is the pure layer, and `provider-guard.ts` imports a file that imports `node:fs`, `node:os`, `node:crypto` (`ask-gate.ts:8-11`).
- Not wired by the repo: `~/.claude/hooks/ask-gate.sh` and `goal-stop-cap.sh` are symlinks into the `hooks/` of one checkout (`ls -la ~/.claude/hooks`). The hook version that runs is whatever branch `picker-live` holds, built into its `dist/cli.js` (`hooks/ask-gate.sh:8`; the shim exits 0 when `dist/cli.js` is missing).

## Documented

| Doc | Match |
|---|---|
| `reqts/question-tiers.md` | Spec for ask-gate behaviors 5 and 6; cited at `ask-gate.ts:1`. Not diffed rule by rule. |
| `reqts/story-budget.md` | Spec for `POST /api/limits/budget:turn`; cited by `provider-guard.ts:2`. |
| `reqts/post-pr-handoff.md`, `reqts/state-table.md` | Mention the hooks; not diffed. |
| `goal-stop-cap.ts:1-17` header comment | The only description of the stop rules (parked marker, settle banner, wake after push, unchanged state, turn budget). No `reqts/` file covers `goal-stop-cap`; `rg -l "goal-stop-cap" reqts` lists `post-pr-handoff.md`, `question-tiers.md`, `story-budget.md`, `state-table.md` as mentions only. |
| `commands/*.md` | Self-describing. `tests/integration/claude-commands.test.ts` checks the frontmatter and that no text names a retired tool. (deleted in chore/docketship-audit-cleanup) |
| Install | `docketship hooks install` (`src/hooks/install.ts:133`) prints the settings diff, asks, writes a timestamped backup and adds only docketship's entries; `ask-gate` needs `--with-ask-gate`; run from npm's npx cache, it links into the newest `~/.local/share/docketship/<version>` copy that `setup` made and exits 1 naming `setup` when there is none, and a `setup` upgrade repoints every recorded hook link (`repointHookLinks`, `:208`) before it removes the older copy; `hooks uninstall` (`:252`) removes what the install recorded; `docketship skills install` (`src/skills/install.ts:68`) links the `docketship` skill into `~/.claude/skills`, removes the links an older install recorded for `docketship-issue-loop` and `docketship-conductor`, and adds a marked block to `~/.claude/CLAUDE.md`, after printing each path and asking (the `--with-commands` flag was deleted in chore/docketship-audit-cleanup); a second run changes nothing, and `docketship uninstall` removes exactly the paths a manifest records. |

## Clarity

Grade 3 of 5.

1. Both hooks read prose that docketship writes into a brief: `Policy: merge=true` (`context-bundle.ts:228`), `Merge: allowed|held` (`src/t3/wake.ts:39`), `this story's record:` (`src/templates/_issue-steps.md:1`). A wording change in a template silently disables a rule, and the hook fails open.
2. `goal-stop-cap.ts` (378 lines) holds five rules in one decision path (`evaluateGoalStop` `:263`): parked marker, settle or `WAITING ON JAMES` ending, wake after push, unchanged fingerprint, turn budget. Its tests need transcript fixtures for each.
3. Both hooks fail open and exit 0 on any error (`ask-gate.ts:321-324`, `goal-stop-cap.ts:369-371`), and print to stderr only; a broken hook is invisible in the thread.
4. The hook decides on the thread's transcript, but a provider without hooks gets the same rules from `src/core/provider-guard.ts:102` (`guardActions` reaches `evaluateAskGate` through `askDenial` at `:116`, and the hub's automation runner calls `guardActions` at `packages/hub/src/automation-budget.ts:213`). One rule set, two readers (transcript and thread facts).
5. The three shims source `hooks/find-node.sh` (`hooks/ask-gate.sh:11`, `hooks/goal-stop-cap.sh:11`, #2013; `hooks/gh-app-write.sh`, which exits before it for a payload that cannot name `gh`, #360), and the paths it scans (`vite-plus`, `~/.nvm`) belong to one machine.
6. `commands/dag.md`, `next.md`, `status.md` call `~/.claude/bin/*` scripts that live in `tools/conductor/bin/` of this repo, linked by hand (`ls -la ~/.claude/bin`). The commands belong to a different surface from the hooks but share a directory name. (deleted in chore/docketship-audit-cleanup)
7. The word "hook" covers three things: Claude Code hooks (`src/hooks`), the git `pre-push` hook (`.githooks/pre-push`), and the `hooks/` directory of shims. The repo-root `hooks/` holds shims, not hook logic.

## Tests

At the boundary: `tests/unit/ask-gate.test.ts` and `tests/unit/goal-stop-cap.test.ts` call `askGateMain` and `goalStopCapMain` with injected `io` (stdin text, transcript, gh reader, state), then assert stdout; neither file uses `toHaveBeenCalled*` (`rg -c` returns 0). `tests/integration/hooks-install.test.ts` runs `hooksMain` against a temp home with a stranger's `settings.json`. `tests/integration/hub/budget-turn.test.ts` posts to the hub's `/api/limits/budget:turn` (`tests/integration/story-budget.test.ts` (deleted in #2368) posted to the bridge's route).

Against internals: none found by call-count. Gaps: no test runs the shell shim against a built `dist/cli.js` with a real hook stdin; no test feeds a transcript recorded from a real Claude Code session (entries are built by helpers such as `assistantText` at `tests/unit/goal-stop-cap.test.ts:22`, and `tests/fixtures` holds no transcript file), so a change in the transcript format passes.

Prune candidates: none.

## Lean-down

| Candidate | Evidence |
|---|---|
| `commands/*.md` copies in `~/.claude/commands/` | chezmoi-managed copies of repo files; one source is enough. Not changed here. |
| `FEEDBACK_PREFIX = 'Stop hook feedback'` `goal-stop-cap.ts:41` | matches Claude Code's own feedback text; no other reader (`rg "Stop hook feedback" src` finds 1 line, here). Fragile, not dead. |
| `hook-cli.ts` (17 lines) | `src/cli/commands.ts:182-184` dispatches to it; keep. |

## Questions for James

- Should the hook rules key on a typed field in the first message (JSON block) instead of three prose anchors?
- Should `~/.claude/hooks` link to the main checkout's build instead of the `picker-live` worktree?
- Do the three slash commands belong in this repo, or with `tools/conductor/`? (deleted in chore/docketship-audit-cleanup)
