# Thread-side CLI commands

Twelve `docketship` subcommands that a working thread runs from a shell: `doctor` checks the registry, `mirror sync` fills the GitHub mirror, `story related` lists overlapping stories, `brief post` stores a thread's `## For James` block as a marked comment, `run post` stores a thread's Run step as a marked comment, `raptor candidates` lists unused exports, `swarm` runs one journey many times on a remote machine, `tailnet recover` brings a dead tailnet back, and `t3-links` lists when each T3 link expires.

## Covers

- subcommands: doctor, health, mirror, story, raptor, rule, row-log, metrics, swarm, tailnet, server-stop, t3-links, brief, run, settle-flag-backfill, close-claimed-audit, blocked-claims-audit, repo-rename

## Sub-features

- `doctor [--registry <path>] [--config <path>] [--write]` checks every `github owner/repo` tracker in the registry; `--write` rewrites a stale tracker to the canonical `full_name`.
- `health [--json] [--hub <url>] [--config <path>]` prints one line each for the store, the relay, the hub and the machines, and exits 1 when the store, the hub or a configured relay is down; with no answer from the hub it probes the sqlite store read-only and fetches the relay's `/health` itself.
- `mirror sync <owner/repo> [--force] [--config <path>]` fills or refreshes the component mirror for one repo over the shared state store, then closes the store.
- `run post <owner/repo> <number> --file <json>` posts the file's Run step (when, where, command, changes) as a comment that opens with `<!-- docketship:run {...} -->`, and refuses a step whose changes read read-only; `run backfill [--apply]` lists the needs-you cards that ask James to run something and have no Run step, and with `--apply` starts a thread on each; both print how many converted and how many remain.
- `story related <owner/repo> <issue number>` prints the stories under the same epic, the stories that cite the same repo paths, and the open PRs that change them.
- `brief post <owner/repo> <number> --file <path> [--pr] [--head <sha>]` posts the file's `## For James` block (What, Why James, Evidence, Recommendation, Options) as a comment that opens with `<!-- docketship:brief {"head":"<sha>"} -->`; `--pr` stamps the PR's current head sha, and a block missing a part exits 2 naming it. A block also exits 2 when its `<!-- docketship:questions [...] -->` comment fails the schema, its Recommendation does not open with the option marked `(Recommended)`, its What opens with a sentence over 140 characters, or a question opens with a sentence over 100 characters or one holding a URL, SHA or code span.
- `rule <file> [--autostart] [--bare] [--no-slash-goal] [--no-stop-hook] [--no-ask-tool] [--no-mcp]` prints one trigger rule that a brief names by path (`rules/<file>.md` under the packaged templates), with the commands, the owner and the profile filled in as the brief rendered them; a file name that does not exist exits 2 and lists the rule names (docketship#4271).
- `raptor candidates --base <ref> --head <ref> [--limit <n>] [--json]` lists the exports a diff added that nothing calls.
- `swarm <feature>/<name> --n <count> --env <environment id> [--sha <40 hex>] [--parallel <k>]` runs one journey N times on a remote environment's T3 feed and prints the pass rate, p50, p95 and the sha of each run; a run that drops out is a gap, not a pass (docketship#953).
- `row-log audit [--since <iso date>] [--db <path>] [--json]` reads the row log (the shared state store, or `state.db` beside the picker.db `--db` names) read-only and lists label round trips, exits from done, repeated failures and automation cap overruns (#1334).
- `metrics paths [--since <iso date>] [--until <iso date>] [--repo <owner/repo>] [--kind story|epic] [--top <n>] [--archive <dir>] [--journal <dir>] [--json] [--config <path>]` reads the row log's daily archive (`<stateDir>/row-log-archive`, or `--archive`) read-only and prints the most common story paths with count, median and p90 clock time and loops, then per-state visits, loops and dwell, the dwell share of each wait class, and the median and p90 observation window of the log's state changes. An absent or empty archive prints one line and exits 0 (STL-5). It also prints thread hours and CI minutes per state, and their mean per completed story by path (STL-6): hours come from the hub journal's `budget.run-start` and `budget.run-end` day files (`<stateDir>/hub-journal`, or `--journal`; with `--archive` and no `--journal` it reads none), minutes from the archive's `ci` check entries; a check with no known story prints its minutes on a separate unattributed line, and a source with no data prints `-`.
- `settle-flag-backfill --journal <file> [--t3-db <path>] [--apply --t3-url <url> --t3-token-env <VAR>]` lists the threads the hub settled while T3 held "Do not settle" on them, from the hub's settle events as JSONL and T3's state db, and prints "N found, M unsettled"; `--apply` sends `thread.unsettle` for each (#3231).
- `repo-rename <old owner/repo> <new owner/repo> [--dry-run] [--local] [--config <path>] [--state-store <url>] [--hub-store <path>]` moves every stored key and value from the old repo slug to the new one (hub store, state store, the registry file's `tracker`, a `repoAliases` entry in the config) and prints a count per key family; `--dry-run` writes nothing and is safe against a live hub, `--local` touches only this machine's registry and alias, and a second run changes nothing. The journal and leases keep the old slug.
- `close-claimed-audit [--days <n>] [--journal <file>]` lists the stories the hub's `close-claimed` rule closed in the last N days (default 14), each with the claiming thread's branch and launch record, from the hub's journal (or a JSONL file), and prints "N closed by a non-claimant, M by a claimant"; it reopens nothing (#3248).
- `blocked-claims-audit [--t3-db <path>]` lists the stories whose newest claimant thread ended on a blocked story, from T3's state db and GitHub REST lists, and prints "N listed, M lose autoClose, K closed with no merged PR"; it changes nothing (#4631).
- `server-stop --pid <pid> [--pid <pid>] [--thread <id>]` starts a detached watcher that stops a thread's preview servers once the thread is quiet for the limit in Settings, prints the watcher's pid and the limits, and leaves a pinned thread's servers up (docketship#350).
- `tailnet recover [--dry-run] [--json]` diagnoses the tailnet links to studio and macbook (BackendState, ping, https `/health`), then runs `tailscale up`, restarts Tailscale.app by its captured pid, and runs one tailnet-serve pass, stopping at the first step after which both answer. A peer the tailnet reports offline is not a fault here. Exit 0 healthy or recovered, 1 not recovered, 2 bad arguments, 3 Tailscale needs login (docketship#2386).
- `t3-links [--within <days>] [--json] [--notify] [--t3 <path>]` runs `t3 environment list --json` and prints each T3 environment link's expiry, its days left and the `t3 environment link ... --pairing-code <code> --access <level>` command that renews it (docketship#2542). Exit 0 when no link expires within the window (7 days by default), 1 when one has expired or will, 2 on a bad argument, 3 when `t3 environment list` cannot be read. With `--notify` (docketship#2603), exit 1 or 3 also posts a macOS notification naming the link and its days left. `t3-links install [--hour <0-23>] [--t3 <path>]` writes the `com.docketship.t3-links` LaunchAgent that runs `t3-links --notify` daily at that hour (9 by default) and at load; it does not load the job.

## How to get to it (user's view)

These are agent commands. A person runs them in a terminal in a checkout; the picker page has no button for them.

## Driving it with `docketship drive`

None of the seven reaches the page, so `drive` has nothing to click. A script runs each command and reads its exit code and stdout:

```sh
docketship doctor
docketship story related acme/widgets 12
docketship raptor candidates --base "$(git merge-base HEAD origin/develop)" --head HEAD
```

## Journeys

- rows-render: rows >= 1

## End state

Each command exits 0 and prints its listing. A bad argument prints the command's `usage:` line and exits 2. A name outside the command table (`docketship nosuchcmd`) prints `unknown command: <name>` and the `usage:` text to stderr and exits 1.

## Gotchas

- `mirror sync` opens the state store the config or `DOCKETSHIP_STATE_URL` names and closes it once the sync ends.
- `story related` leaves gh's stderr out of the listing: a story with no epic answers the parent lookup with a 404.
