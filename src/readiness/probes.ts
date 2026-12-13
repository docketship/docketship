// docketship#133: the probe shapes the readiness checks read. Every probe is injected, so a test runs the checks without a T3, a tailnet or a Claude install.
import type { Fetch } from '../ports/types.js'

/** docketship#135: one credential kind of the env file, the variable's name and its value. The value goes into the request's header and nowhere else. */
export interface RepoTokenCredential {
  name: 'DOCKETSHIP_API_TOKEN' | 'DOCKETSHIP_HUB_TOKEN'
  value: string
}

/** docketship#135: what the repo-token check needs: the hub URL, the env file's credential kinds and the HTTP call. */
export interface RepoTokenProbe {
  /** `DOCKETSHIP_HUB_URL` from the process environment or the env file; undefined when neither sets it. */
  hubUrl: string | undefined
  /** The credential kinds the machine holds, one entry per non-empty variable. */
  credentials: readonly RepoTokenCredential[]
  fetch: Fetch
}

/** docketship#139: what the leak checks read: the machine's leak denylist and the commit identity of each checkout. */
export interface LeakProbes {
  /** The terms in this machine's leak denylist; undefined when the file is absent. */
  denylist: string[] | undefined
  /** `git config user.email` in `dir`; undefined when `dir` is no checkout or sets none. */
  gitEmail(dir: string): Promise<string | undefined>
}

/** docketship#139: one registry entry the leak checks look at. */
export interface LeakTarget {
  /** The registry entry's name. */
  project: string
  /** The entry's local checkout. */
  dir: string
  /** `owner/repo` of the entry's GitHub tracker. */
  repo: string
  isPublic: boolean
}

/** The machine probes (Node, Tailscale, T3 Code, Claude Code, `gh`, the config). */
export interface DoctorProbes {
  /** The running Node, such as `24.1.0`. */
  nodeVersion: string
  /** `engines.node` from package.json, such as `>=24`. Absent: no version check. */
  nodeRange?: string
  /** Runs a program and resolves its stdout; rejects when it is missing or exits non-zero. */
  run(file: string, args: string[]): Promise<string>
  /** T3's `/.well-known/t3/environment` at `url`; rejects when T3 is unreachable or answers a shape without a protocol version. */
  t3Environment(url: string): Promise<{ serverVersion: string; orchestrationProtocolVersion: number }>
  t3Url?: string
  t3DbPath: string
  /** The column names of one T3 projection table, null when the table is absent. Throws when the database cannot be opened. */
  t3Columns(table: string): string[] | null
  /** Whether `DOCKETSHIP_API_TOKEN` or the deprecated `DOCKETSHIP_HUB_TOKEN` is set (the bearer `agent run` reads); the value never travels here. */
  hubToken: 'set' | 'unset'
  /** What the config holds: flags, and the scheme of `stateStore.url` (`sqlite`); no secret, path or URL travels here. Absent: the config did not load. */
  config?: { githubApp: boolean; stateStore: string | undefined; relay: boolean }
  /** docketship#135: the hub URL, the env file's credential kinds and the HTTP call for the repo-token check, which `doctor` runs against the registry's first GitHub repo. Absent: the check does not run. */
  repoToken?: RepoTokenProbe
  /** docketship#139: the leak denylist and the commit identity of each checkout, for the leak check `doctor` runs against the registry's public repos. Absent: the check does not run. */
  leak?: LeakProbes
}

/** One live component as a surface read it: the hub's own store, relay, address and machines. `data` is whatever the surface prints for it (the `health` command keeps its structured line there). */
export interface LiveComponent {
  /** `up`, `degraded` and `down` come from the component; `off` is one the install does not run; `unknown` is one this run cannot read. */
  status: 'up' | 'degraded' | 'down' | 'off' | 'unknown'
  reason: string | null
  data?: unknown
}

/** docketship#138: one `auto` PR row that sits past its merge time with a `heal:merge-stalled` record; `reason` is the record's key, the blocker or lane hold that kept the lane from merging it. */
export interface StalledMerge {
  /** The row's subject key, `pr:owner/repo#N`. */
  subject: string
  reason: string
  /** When the hub wrote the record. */
  at: string
}

/** The live probes: each resolves what a surface read of that component found. A surface passes the ones it can read; a check with no probe reads `n/a`. */
export interface LiveProbes {
  store?(): Promise<LiveComponent>
  relay?(): Promise<LiveComponent>
  hub?(): Promise<LiveComponent>
  machines?(): Promise<LiveComponent>
  /** docketship#138: the `auto` PR rows the hub's `merge-stalled` check named; only the hub holds the rows and the ledger that say so. */
  stalledMerges?(): Promise<readonly StalledMerge[]>
}

/** What the registry pass found: one output line per tracker, the stale and unreadable counts, and a problem when the registry itself could not be read. */
export interface RegistryOutcome {
  /** `ok <repo>`, `stale <repo> -> <canonical>`, `unreadable <repo>: <error>`, `archived <repo>` and `exceeds-ceiling ...`, in the order `docketship doctor` prints them. */
  lines: string[]
  stale: number
  unreadable: number
  /** docketship#137: trackers whose repo GitHub reports archived. */
  archived: number
  /** The text of a failure that stopped the pass (no registry configured, an unreadable file); null when the pass ran. */
  problem: string | null
}

/** What one `doctor` pass over the registry's repos found: the lines it printed, how many faults they name, and what clears them. `null` from a pass means it had nothing to run. */
export interface PassOutcome {
  lines: string[]
  failed: number
  fix: string | null
}

/** The `doctor` passes that read the registry's repos or the hub store (docketship#135, #136, #137, #139). Each resolves null when this run has nothing for it to read. */
export interface DoctorPasses {
  repoToken?(): Promise<PassOutcome | null>
  aliases?(): Promise<PassOutcome | null>
  mirror?(): Promise<PassOutcome | null>
  labels?(): Promise<PassOutcome | null>
  leak?(): Promise<PassOutcome | null>
}

/** True when `version` (`24.1.0`) satisfies a `>=N` range; any other range shape passes, since only `>=N` is in package.json. */
export function nodeSatisfies(version: string, range: string): boolean {
  const min = /^>=\s*(\d+)/.exec(range)
  return min === null || Number(version.split('.')[0]) >= Number(min[1])
}
