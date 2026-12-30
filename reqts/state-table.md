# State table

Status: live

This table lists every record docketship stores and gives each one a home, so each record lives in one place that every bridge reads, or on one machine on purpose. Story #1072 (epic #1068) wrote it.

## The rule

- `shared`: two machines must agree on the record. A shared record lives behind `StateStore` (`src/state/state-store.ts`), so a bridge that takes over from another reads the same history.
- `machine`: the record describes one machine: its checkouts, its local T3 and that T3's threads, its own logs, or a cache it rebuilds from a shared source.
- A file is a `setting` when a person chose its values (in a file or on the Settings page), and `runtime` when the bridge writes it as it runs. Settings stay in the config directory (`~/.config/docketship`). Runtime files live under `stateDir` (`~/.local/state/docketship` by default) or in the store.
- A record whose home differs from where it lives today names the story that moves it. This story moves none of them (see #1072's Won't).

`tests/unit/state/state-table.test.ts` holds the code to this table. It parses `src` and fails when the code names a `StateStore` key, a `picker.db` table or a state file that no row below lists, or when a row names a record the code no longer names. A name is matched with each `<...>` (here) or `${...}` (in the code) read as a wildcard.

The scan reads:

- Store keys: the first argument of each `StateStore` call (`get`, `set`, `delete` and `append` only on a receiver named `store` or `...Store`). A key passed through a parameter is read from its default and from each call in the same file, and a key imported from another file is read from that file's `export const NAME = '...'`. A call whose key is computed (a loop variable, a forwarded parameter) names its records in a `// state-key: a, b` comment at the end of its line or on a comment line above it. A key the scan cannot read fails the guard.
- `picker.db` tables: each `CREATE TABLE` in a string.
- State files: each string that is a file name ending in `.json`, `.jsonl`, `.db`, `.sqlite`, `.log`, `.lock` or `.pid`.

## Shared store

All of these already live in the store when `DOCKETSHIP_STATE_URL` is set. With no store configured, a bridge keeps its own copy (the file fallbacks under Files).

| Record | Kind | Home | Reason |
| --- | --- | --- | --- |
| `health:probe` | key | shared | The state store's health probe: the hub reads it and writes `{ at }` to it every 10 s, so `system/health` names the last write (#5122, `src/state/store-health.ts`). Nothing else reads it. |
| `gh:changes` | log | shared | The change log followers follow to update their in-memory mirror. |
| `sync:lease` | lease | shared | Which bridge syncs GitHub; of two bridges at most one holds it. |
| `automation:owner:<class>` | lease | shared | Which process runs an automation class (`settle`, `message`, `github`, `budget`, `launch`). The hub holds it for each class listed in `--automation-classes`; a bridge skips a class while the key holds a value, and runs it as before when the key is empty or lapsed (#2254). |
| `recordver:reviewed` | key | shared | The version counter a store may keep on every write to the `reviewed` set; a reader loads the set again only when it moved (#2230). The sqlite store keeps no counter, so a reader loads the set each time. |
| `prefs` | record set | shared | Picker prefs, including `repos:disabled`, so every bridge shows the same enabled repos and Settings (#1030). |
| `prefs:changes` | log | shared | The change log that tells other bridges a pref changed. |
| `start-queue` | record set | shared | Queued Start presses, so a row Queued on one picker reads Queued on all (#1040). |
| `start-queue:changes` | log | shared | The change log that tells other bridges the queue changed. |
| `start-queue:claim:<key>` | lease | shared | The drain's claim on one press, so two bridges never launch it twice. The hub's `rows/{id}:cancel` takes it across the delete and answers 409 while another holder has it. |
| `seen` | record set | shared | What each viewer acknowledged or saw as new, one record per viewer, kind and row key; every viewer sees the same acks on every picker. A bridge with no shared store keeps it in its own `sqlite:` store. |
| `seen:changes` | log | shared | Names the `seen` records a bridge changed, so every other bridge reloads them. |
| `adopted` | record set | shared | Which subject a thread is bound to, thread id to subject key. The hub writes it on a bind (docketship#2229); every bridge reads it into its ledger snapshot's `adopted` for the threads picker.db holds no adoption of (picker.db wins). A record is deleted by `threads/{id}:delete` on the hub, and by the hub's ledger refresh once no agent has reported its thread for 14 days (the hub's `hub:adopted-missing` set holds the time each unreported thread was first missed). No unbind op exists. |
| `autostart-launch` | record set | shared | One record per accepted autostart Start, keyed by thread id, with its subject, the machine it ran on and the time (docketship#2288). The hub writes it after the agent accepts an autostart launch; the hub's launch runner reads it for the hourly autostart count, charging the machine rate with that machine's launches and the total rate with all. A bridge's `launch` records with `autostart` and kind `start` still count, deduped by thread id. The hub deletes records older than 2 hours on each write. |
| `thread-launch` | record set | shared | Who started each thread, keyed by thread id: its subject, launch kind, time and whether autostart pressed it (docketship#316). The `launch` set keeps one record per subject, so a later launch replaces an earlier thread's record there. The hub writes this one with each launch; the closed-subject sweep and the daily status review read it. A hub start restores the missing records of open threads from the row log and deletes those of settled threads, and of threads no machine has reported 14 days after the launch. |
| `<prefix>:repos` | record set | shared | The component mirror's repo list. src/server/wire-stores.ts (deleted in #2368) and the sync publisher and follower both use the adapter's default prefix `gh`, so these keys are the `gh:*` keys above (#1135, #1138, #1180). |
| `<prefix>:<repo>:issues` | record set | shared | The component mirror's issues, one field per issue, under the same prefix. |
| `<prefix>:<repo>:prs` | record set | shared | The component mirror's open PRs, one field per PR, under the same prefix. |
| `<prefix>:<repo>:mirror-meta` | key | shared | The component mirror's per-repo meta (ETags, default branch), under the same prefix. |
| `<prefix>:changes` | log | shared | The change log of the component mirror, under the same prefix. |
| `sent-model` | record set | shared | The model a bridge sent each thread, keyed by thread id, so the hub's budget class guards the threads a bridge launched. The bridge's `sent_model` table stays the source for its own rules (#2258). |
| `launch` | record set | shared | The newest launch outcome per subject, so every picker shows the same `Start failed` reason (#1246). The full record stays in the `launch` table of the owning bridge's `picker.db`. An autostart launch carries `autostart: true`, and the hub's launch runner counts the hour's autostarts from these records, one per subject, across every machine (#2259). A record the hub owns (owner `hub:<host>`) also carries `step` (`worktree` or `thread`) while its launch runs, so the row reads `Starting: worktree` before the agent replies; the hub reads such a record as its own launch, and every other owner's record as a closed foreign launch (docketship#2292). A failed record the hub owns also carries `failedBuild` (the hub's build id) and `args.option` (the option the launch used), which the hub's cause-cleared heal reads for an `internal` and a `worktree` failure (docketship#2315). |
| `snooze` | record set | shared | Each snooze, so every picker hides the same rows (#1246). |
| `rowlog:<layer>:<subject>` | log | shared | A subject's row log entries of one layer (`core`, `action`, `automation`), capped at 500, so the hub and every bridge read one log (#2112). It replaced picker.db's `row_log` table (#2132), which grew large in picker.db. The host-local SQLite store has no 30 MB budget. A bridge with no shared store keeps these streams in `state.db`. |
| `rowlog:claim:<digest>` | key | shared | A 60-second claim on one `core` transition, so the second bridge that derives it skips the write; a claim held by the writing bridge itself does not stop it (#2112, #2132). |
| `rowlog-snapshots` | record set | shared | The last `core` snapshot each subject's row was compared with, so a restart logs no phantom change (#2132; it replaced picker.db's `row_log_state`). |
| `rowlog-automation-last` | record set | shared | The newest automation entry per subject and rule, so a skipped step repeated on every derive stays one entry after a restart (#2132). |
| `rowlog-last-transition` | record set | shared | Each subject's newest `core` transition time, which `GET /api/doctor` reads to age a row without scanning a stream (#2132). |
| `rowlog-subjects` | record set | shared | Every subject that has row log entries, so `explain`, `audit` and `row-log audit` can enumerate the streams (#2132). |
| `rowlog-autostarts:<host>` | log | shared | The times of one host's accepted autostart presses, which its hourly limit counts without scanning the log (#840, #2132). |
| `automation` | record set | shared | Subject-level automation records (fix, retry, done-check, auto-merge and the shared checks), so a bridge that takes over does not repeat an action (#1246). The hub's message class (#2256) writes its goal, nudge, wake, stop-wakes, settle-hand and settle-undelivered outbox records here under `hub:<id>` command ids, with `{action, claim}` in the payload, and resends its own `pending` records after `sendBackoff`. It adds no key. |
| `automation-pending` | record set | shared | One entry per command id whose `automation` record is `pending`, saved before the pending record and removed after a sent or dropped one, so the settle, message, github and budget resend loops read the few pending records and not the whole set (#2633). |
| `automation-pending:built` | key | shared | Set to `true` once the first read of a store has scanned the `automation` set and filled `automation-pending`; a store without it is scanned once more (#2633). |
| `reviewed` | record set | shared | The head sha of each PR row marked reviewed, keyed by row id, so the hub and every picker show the same marks (#2230). The hub writes it through `rows/{id}:mark-reviewed`. |
| `ledger:changes` | log | shared | The change log that tells other bridges a `launch`, `snooze`, `automation` or `reviewed` record changed (#1246). |
| `effect:<subject>:<kind>:<instance>` | lease | shared | A bridge's claim on one launch, wake, merge, fix or settle, so a bridge cut off from the store runs none of them (#1071). The hub's launch runner claims `effect:<story>:launch:auto:<issue updatedAt>` before each autostart launch, the key a bridge's tick uses (#2259). The runner frees that claim, logs `hub launch: autostart <key> failed` and writes a failed `start` attempt to the row's log when the rows show no thread for the launch 120 s after it answered, so the next pass launches the story again (#3072). |
| `verify:<repo>#<pr>@<sha>` | lease | shared | The claim on one post-merge run for a merge sha, so no bridge re-runs it. |
| `story-budget:<story>` | log | shared | One change log per story: its `launch`, `turn`, `grant` and `park` entries, which both bridges count against the story's budget (#1073). |
| `story-budget-park:<story>:<window>` | lease | shared | The claim that picks one bridge to park a story once per budget window. |
| `story-budget-run:<story>:<threadId>:<ordinal>` | lease | shared | The claim that counts one thread run once, whichever bridge sees it. |
| `activity` | log | shared | Each bridge's once-a-minute sample of its running threads, so the activity strip draws every machine (#1178). |
| `usage-readings` | record set | shared | Each account's usage readings for 7 days, one record per account key with its points sorted by time; the hub writes it and derives the wall frame's pooled series from it when it runs with `--write-samples` (#3314). |
| `thread-usage` | record set | shared | Each Claude thread's usage for 15 days, one record per thread id: who started it (`owner` or `automation`), its machine and T3 instance, and its turns with weighted tokens; the hub writes it from the agents' `threadUsage` samples when it runs with `--write-samples`, and the launch cap reserve reads it (#5026). |
| `thread-state:changes` | log | shared | The change log that tells a follower which `thread-state` records changed (#1326). |

Records the guard cannot see (the guard reads a record from a literal first argument of a store call):

- `relay:owner` (lease, shared): which process holds the relay WebSocket. The hub holds it while it has its own relay session (#2367). `createRelayOwnerLease` in `packages/core/src/relay-owner.ts` claims it through `createSyncLease`, so no store call names the key. The only literal store call, in `hubHoldsRelay`, was deleted in chore/docketship-audit-cleanup (no source file called it).
- `thread-records` (record set, shared): which thread a login started for a subject (#1085). The hub ledger reads it through `THREAD_RECORDS_SET` (`src/state/thread-record.ts`). Nothing writes it now: the publisher in that file was deleted in chore/docketship-audit-cleanup.
- `sync:status` (key): deleted in chore/docketship-audit-cleanup with `readSyncStatus` and `writeSyncStatus`, which no source file called.

## picker.db tables

`picker.db` is each bridge's own SQLite file under `stateDir` (`src/producer/runtime/storage.ts`).

| Record | Kind | Home | Today | Reason | Moves in |
| --- | --- | --- | --- | --- | --- |
| `snapshot` | picker.db table | machine | picker.db | A cache of each source's last read; the shared copy of GitHub state is the `gh:*` records, and each bridge rebuilds this table from them. | |
| `thread_subject` | picker.db table | machine | picker.db | Maps a thread on this machine's T3 to the row it works on. The holder's `thread-state` records carry the thread's `dk.` id, which names its row, so a follower needs no copy of this table. | |
| `launch` | picker.db table | shared | picker.db | A launch outcome (`Start failed: <reason>`, attempts, dismissal) describes a story, so every picker must show the same one. The in-flight fields (`sent_at`, `step`, `command_id`, `args_json`) name a local T3 command and stay on the machine. | #1043 |
| `automation` | picker.db table | shared | picker.db | Each row records a wake, nudge, settle, fix or retry already sent. A bridge that takes over without these rows can send the same action again. | #1043 (subject-level rules), #1071 and #1089 (the claim for wake, nudge and settle) |
| `sent_model` | picker.db table | machine | picker.db | The model this bridge last sent a thread on its own T3. A row label does not read it, and the bridge that sent a thread is the one that decides its next model (#1326). | |
| `snooze` | picker.db table | shared | picker.db | A snooze hides a row; every picker should hide the same rows. | #1043 |
| `snooze_import` | picker.db table | machine | picker.db | The legacy snooze ids already imported into the `snooze` table. No importer remains; `src/launch/ledger.ts` still reads and writes the table. | |
| `seen` | picker.db table | shared | picker.db | Retired: rows an older bridge wrote here import once into the `seen` record set. | reqts/shared-state-consolidation.md section 3 |
| `kv` | picker.db table | machine | sqlite store | The key-value half of a `sqlite:` state store (`src/state/sqlite-state-store.ts`), for a bridge with no shared store URL; it holds the shared store's keys. | reqts/shared-state-consolidation.md section 3 |
| `records` | picker.db table | machine | sqlite store | The record sets of a `sqlite:` state store; one row per record. | reqts/shared-state-consolidation.md section 3 |
| `log` | picker.db table | machine | sqlite store | The change logs of a `sqlite:` state store; one row per entry. | reqts/shared-state-consolidation.md section 3 |

## hub store tables

The hub's own SQLite file (`src/adapters/hub-store.ts`, `reqts/hub-event-derive.md`, "Storage: SQLite in the hub"). The Kind column reads `picker.db table` because the guard matches every `CREATE TABLE` under that kind. The hub is the only writer, so every table is `shared`: bridges reach it through the hub. No production code calls the store yet (#2584 phase P1).

| Record | Kind | Home | Today | Reason | Moves in |
| --- | --- | --- | --- | --- | --- |
| `issues` | picker.db table | shared | hub store | One row per mirrored issue with its change `seq`. Empty until a later phase of #2584 moves the mirror onto it. | #2584 |
| `prs` | picker.db table | shared | hub store | One row per mirrored PR with its change `seq`. Empty until the mirror moves. | #2584 |
| `threads` | picker.db table | shared | hub store | One row per agent-reported thread, keyed by machine and thread id, with its `seq`. Empty until threads move. | #2584 |
| `ledger` | picker.db table | shared | hub store | One row per ledger record with its thread, subject, rule, status and `seq`. Empty until the ledger moves. | #2584 |
| `rows` | picker.db table | shared | hub store | The derived rows with their `deadline_at`, so the next wake is one `MIN` query. Empty until derived rows move. | #2584 |
| `edges` | picker.db table | shared | hub store | The `closes`, `blocked-by`, `parent` and `stacked-on` links, written in the transaction of the item that names them. | #2584 |
| `cursors` | picker.db table | shared | hub store | One saved change cursor per consumer (each runner, the page's live events, the full check). | #2584 |
| `leases` | picker.db table | shared | hub store | The automation and relay leases (`name`, `holder`, `expires_at`) once they move off the shared store's lease keys. | #2584 |
| `hub_seq` | picker.db table | shared | hub store | The one hub-wide change counter that every `seq` column draws from. | #2584 |
| `lessons` | picker.db table | shared | hub store | One row per lesson with its text, title, repo, paths, state, counters and `seq` (migration 2). `text`, `title`, `repo`, `paths`, `source`, `supersedes` and `created_at` never change. `lessons_fts` indexes title and text. | #4070 |
| `lesson_events` | picker.db table | shared | hub store | One row per carried, helped, harmed, fetched or seen event of a lesson. The curator writes `seen`, one per thread that sighted the lesson (#4072); no story writes the others yet. | #4070, #4072 |
| `lesson_promote_threads` | picker.db table | shared | hub store | One row per lesson the hub started a promote thread for with no press: the thread, the rule's path and branch, when it launched, its deadline and the failed launches (migration 9). The launch runner writes it; a row with no deadline only counts failures. A lesson with a deadline row gets no second automatic Promote. | #4855 |
| `lesson_promotions` | picker.db table | shared | hub store | One row per lesson a Promote opened a rule PR for: the PR, the rule's path, when Promote last ran and whether the PR is open, merged or closed (migration 6). Promote writes it, the PR's `closed` webhook and Retire set its outcome. | #4075 |
| `curator_runs` | picker.db table | shared | hub store | One row per settled thread's curator run: `pending` before the work, `final` after it (a failure included), with the input hash and the outcome (migration 3). A restart runs a pending thread again and never a final one. | #4072 |
| `curator_replies` | picker.db table | shared | hub store | The curator model's reply, stored under the hash of its input, so a second thread with the same digest replays it without a model call (migration 3). | #4072 |
| `mirror_meta` | picker.db table | shared | hub store | One row per repo (lowercase) with its `MirrorMeta` JSON: default branch, ETags, marker refs and run PRs (migration 10). A hub with a hub store keeps no `gh:<repo>:mirror-meta` key. | #5591 |
| `mirror_changes` | picker.db table | shared | hub store | The mirror's change log, one row per `MirrorChange` with a rising `cursor`; about the newest 1000 stay (migration 10). A hub with a hub store keeps no `gh:changes` log. | #5591 |
| `scorecard_day` | picker.db table | shared | hub store | One row per repo, UTC day and metric with its `hits`, `total` and `sum_ms` (migration 7, `reqts/agent-scorecard.md`). | #4095 |
| `scorecard_seen` | picker.db table | shared | hub store | The key of each event already added to a day row, so a redelivered or backfilled event adds nothing. | #4095 |
| `scorecard_fact` | picker.db table | shared | hub store | What a later event needs about one subject: a PR's merge day, auto-merge and Fix records, and a row's open answer wait. | #4095 |
| `scorecard_audit_event` | picker.db table | shared | hub store | One row per repo, UTC day and audit for the night's audit launch or skipped launch (the limit that stopped it), for the drill-down and the launch caps (migration 11, `reqts/audit-scores.md`). | #409 |
| `scorecard_event` | picker.db table | shared | hub store | One row per counted scorecard event with its day, metric, PR number, title and hit, for the drill-down's list of PRs (migration 8, `reqts/agent-scorecard.md`). | #4098 |
| `schema_version` | picker.db table | shared | hub store | The versions of the hub store's forward-only migrations that a file has applied. | #2584 |

## Files

| Record | Kind | Class | Home | Today | Reason | Moves in |
| --- | --- | --- | --- | --- | --- | --- |
| `state.db` | file | runtime | machine | stateDir | The `sqlite:` state store of a bridge with no shared store URL; picker.db's tables move into it (reqts/shared-state-consolidation.md section 3). | |
| `hub-state.sqlite` | file | runtime | machine | stateDir | The hub's `sqlite:` state store on a machine `docketship setup` installed (`DOCKETSHIP_STATE_URL` names it), so the machine needs no Redis server (docketship#2345; Redis backend removed in #5127). | |
| `index.json` | file | runtime | machine | `dist/docs/` beside the bundle | The page list `pnpm build` writes with the rendered docs pages (`src/docs/build-docs.ts`); the hub reads it to serve `/docs` (#3309). A build output, not hub state. | |
| `hooks-install.json` | file | runtime | machine | stateDir | What `docketship hooks install` added to Claude's settings and which links it made, so `hooks uninstall` removes exactly that (docketship#3306). | |
| `skills-install.json` | file | runtime | machine | stateDir | The skill links and slash-command copies `docketship skills install` wrote, with the sha256 of each copy, so `uninstall` removes exactly those paths (docketship#3422). | |
| `settings.json` | file | setting | machine | Claude Code's `~/.claude` directory | Claude Code's own settings. `docketship hooks install` inserts its hook groups after showing the diff and `hooks uninstall` deletes them; it changes no other byte (docketship#3306). | |
| `picker.db` | file | runtime | machine | stateDir | The bridge's own SQLite file; its tables have their own rows above. | |
| `prefs.json` | file | setting | shared | config dir | Picker prefs a person set; with a store, the `prefs` set holds them and this file only seeds an empty store. | |
| `onboarding.json` | file | setting | machine | config dir | Repos a person left untracked and App installs they declined in `docketship init` on this machine. | |
| `config.json` | file | setting | machine | config dir | This bridge's T3 URL, port, `stateDir` and providers. | |
| `env` | file | setting | machine | config dir | Environment variables a person saved on this machine (provider keys such as the OpenRouter key); the bridge reads the ones its process lacks (#1088). | |
| `local.json` | file | setting | machine | config dir | This machine's checkout directories and personal thread settings. | #961 story 7 publishes checkout dirs per environment |
| `projects.json` | file | setting | shared | config dir or shared git checkout | The project registry; git already shares it across machines. `docketship init` creates an empty one when none exists. | |
| `relay-session` | file | setting | machine | `~/.config/docketship` | The relay login session a person created with `docketship relay-login`, mode 600. | |
| `github-user-token.json` | file | setting | machine | `~/.config/docketship` | The GitHub user token from that same login, kept beside its session. | |
| `.updater-state.json` | file | runtime | machine | live checkout root | Which commit the bridge updater is building or made live; `verify-live` reads it. | |
| `.updater-tick.json` | file | runtime | machine | live checkout root | The updater's last tick on this machine. | |
| `docketship-<name>.stdout.log` | file | runtime | machine | `~/.claude/conductor-state` | The launchd stdout log of the bridge, agent or hub (`<name>`). | |
| `docketship-<name>.stderr.log` | file | runtime | machine | `~/.claude/conductor-state` | The launchd stderr log of the bridge, agent or hub (`<name>`). | |
| `<slug>-<sha>.log` | file | runtime | machine | `stateDir/batch-logs` | The whole output of one red local batch check (`<slug>` is the check name, `batch-test` for `batch/test`) on the candidate sha `<sha>`; the Fix brief of a batch-blamed PR names it (docketship#5151). Not pruned. | |
| `watch.log` | file | runtime | machine | `stateDir/server-stop` | What each detached `docketship server-stop` watcher prints; one `<uuid>.json` beside it per running watcher names the thread and its servers (docketship#350). | |
| `tailnet-recover.log` | file | runtime | machine | stateDir | One line per non-dry run of `docketship tailnet recover`: time, the steps taken, the outcome (docketship#2386). | |
| `docketship-t3-links.log` | file | runtime | machine | `~/Library/Logs` | The daily T3 link expiry check's launchd log (`t3-links install`, docketship#2603). | |
| `<sessionId>.json` | file | runtime | machine | `$TMPDIR/docketship-ask-gate` | The ask-gate hook's count of repeated questions in one Claude session on this machine. | |
| `sandbox.json` | file | runtime | machine | `$TMPDIR/docketship-sandbox-*` | The sandbox's record of the fake T3 and bridge it started, which `down` reads. | |
| `fake-t3.log` | file | runtime | machine | `$TMPDIR/docketship-sandbox-*` | The sandbox's fake T3 output. | |
| `hub.log` | file | runtime | machine | `$TMPDIR/docketship-sandbox-*` | The sandbox hub's output (docketship#2801). | |
| `recorder.log` | file | runtime | machine | `$TMPDIR/docketship-sandbox-*` | The output of the sandbox's screen recorder (`docketship drive record`). | |
| `.judge.json` | file | runtime | machine | the screenshot directory `docketship design judge` is given | One judge panel report per screenshot, beside it (`reqts/design-judge.md`). The design loop reads it; nothing else does. | |
| `loop.json` | file | runtime | machine | the `--out` directory `docketship design loop` is given | The loop's record: the stop reason, the best round and every round's outcome and panel (`reqts/design-loop.md`). A person reads it; nothing else does. | |
| `run.json` | file | runtime | machine | `<stateDir>/card-audit/<run-id>/` | Which page bundle drew a `docketship card-audit snapshot` run: `live` or `local:<dir>`. `card-audit grade` reads it into the report (`reqts/needs-card-visual-audit.md`). | |
| `row.json` | file | runtime | machine | `<stateDir>/card-audit/<run-id>/cards/<row-key>/` | The hub row a card in a card-audit run was drawn from; V9 and the vision cache key read it. | |
| `dom-<width>.json` | file | runtime | machine | `<stateDir>/card-audit/<run-id>/cards/<row-key>/` | One card's DOM record at 390 or 1280 px; `card-audit grade` runs the rubric on it. | |
| `report.json` | file | runtime | machine | `<stateDir>/card-audit/<run-id>/` | The graded rubric of a card-audit run, with totals per rubric id. A person reads it; nothing else does. | |

## Files docketship reads and never writes

| Record | Kind | Owner | Reason |
| --- | --- | --- | --- |
| `package.json` | read only | a checked-out repo | Its `packageManager` field names the pnpm that a `cmd:` Done-when item runs (#1240). |
| `statev2.sqlite` | read only | T3 | T3's thread database, read for thread state. |
| `server-runtime.json` | read only | T3 | T3's runtime file, read for its URL. |
| `.claude.json` | read only | Claude Code | The login file in a T3 Claude instance's `homePath` (claude-swap's per-account session dir); `oauthAccount.emailAddress` maps the account to the instance (PR #4123). |
| `<sessionId>.jsonl` | read only | Claude Code | A thread's transcript. |
| `agent-<agentId>.jsonl` | read only | Claude Code | A subagent's transcript. |
| `opencode.json` | read only | opencode | Read for the OpenRouter key. |
| `manifest.json` | read only | `tests/fixtures/design/fonts/` (git) | `docketship design render` reads the stylesheet-to-file map of its committed Google Fonts snapshot; `pnpm design:fonts` writes it (#5325). |
