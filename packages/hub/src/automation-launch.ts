// docketship#2259 (reqts/hub-automation.md, story 7): the hub runs the launch class while it holds `automation:owner:launch`.
// This block moves autostart and the start-queue drain. Every rule here is the bridge's own code fed the hub's inputs: `pickAutostart` (src/launch/autostart-pick.ts, which the bridge's tick calls too),
// `limitsFromPrefs` and `effectiveLimits` (the thread limits in the shared `prefs` set), and `runningThreadCount`. The effects are the hub's launch verbs (`row-launch-verbs.ts`: admission, model pick, the agent's `launch` command),
// each behind `holds()` and a shared `effect:<subject>:launch:auto:<revision>` claim, so a restarted hub and a bridge never launch one story revision twice.
// The hourly autostart count is read from every machine's accepted autostart `start` launches, each launch once (`autostartLaunches`), and the machine rate counts this hub's machine only, as the bridge's row-log count does (`src/app/core.ts`, `autostartsLastHour`).
// docketship#2288: the other rules (quota relaunch, superseded heal, epic verify, retry, config retry, cause-cleared heal, restore, cleanup, fix, wake-parked, done-check and post-merge) are in `automation-launch-rules.ts`.
import type { ParkQuestion } from '../../../src/core/park-question.ts'
import { hubWorld } from './automation-world.ts'
import { createLaunchPool, type LaunchCounts } from './launch-pool.ts'
import { promoteLaunches } from './launch-lists.ts'
import type { RowFeed } from './row-feed.ts'
import { createLaunchRules, type LaunchInputs } from './automation-launch-rules.ts'
import type { AgentCheck } from './agent-check.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'
import type { CleanupRow } from '../../../src/launch/autostart.ts'
import type { Lane } from '../../../src/model-select/types.ts'
import { isLiveRun, type AutomationRecord, type GithubSnapshot, type LaunchRecord, type LedgerSnapshot, type PolicySnapshot, type SubjectKey, type ThreadFacts } from '../../../src/core/model.ts'
import { activeRun } from '../../../src/core/work.ts'
import { pickLessonPromotes } from '../../../src/core/lesson.ts'
import type { LessonAutoPromote, PromoteThreadPlan } from './lesson-auto-promote.ts'
import type { AutomationIndex } from '../../../src/core/source-lookup.ts'
import type { AutostartOp } from '../../../src/launch/autostart.ts'
import { parseRepoOrder } from '../../../src/core/story-order.ts'
import { storyOrderKey } from '../../../src/util/pref-keys.ts'
import { gatedPolicy, lessonPromoteMax, pickAutostart } from '../../../src/launch/autostart-pick.ts'
import { pausedRepos } from '../../../src/launch/config-fault.ts'
import { runningThreadsOf } from '../../../src/launch/start-queue.ts'
import { autostartBudget, autostartThreadCap, effectiveLimits, localThreadCap, type EffectiveLimits } from '../../../src/limits/effective.ts'
import type { LoadReading } from '../../../src/limits/load-gate.ts'
import { usagePace } from '../../../src/limits/usage-pace.ts'
import type { StoredAccountUsage } from '../../../src/usage/store.ts'
import { limitsFromPrefs } from '../../../src/limits/store.ts'
import type { EffectClaims, HeldClaim } from '../../../src/state/effect-claims.ts'
import type { AutostartLaunch } from '../../../src/launch/shared-ledger.ts'
import type { WorktreeProbe } from '../../../src/launch/cause-probes.ts'
import type { StuckWrites } from './stuck-automation.ts'

const HOUR_MS = 3_600_000
/** The lesson id of a promote thread's subject key, `lesson:L-<n>`. */
const lessonIdOfKey = (key: string): string => key.slice('lesson:'.length)
/** The bridge's autostart tick period: a pass runs at least this often even when no source moved, as the hourly window and the clock-driven rules change without one. */
const TICK_MS = 60_000
/** As the launch verbs' `LAUNCH_VISIBLE_MS`: a launch that answered counts as running this long while the rows do not show its thread. */
const LAUNCH_VISIBLE_MS = 120_000

/** The hour's autostart launches, as `{ own, peer }`: those `machine` ran, and those every other machine ran. The launch runner and the shadow count the shared `autostart-launch` entries with this one function. */
function autostartHourCounts(launches: readonly AutostartLaunch[], machine: string, at: Date): { own: number; peer: number } {
  const hour = launches.filter((l) => Date.parse(l.attemptedAt) >= at.getTime() - HOUR_MS && Date.parse(l.attemptedAt) <= at.getTime())
  const own = hour.filter((l) => l.machine === machine).length
  return { own, peer: hour.length - own }
}

/** docketship#5012: the launch kinds that spend no `autostart-launch` entry (only an autostart `start` or `promote` writes one) and still draw on the paced hourly budget. */
const PACED_KINDS: ReadonlySet<string> = new Set(['fix', 'review', 'cleanup'])

/** docketship#5012: true while a usage pace is in force: the rates in force are below the saved ones, or every Claude account is at the launch cap. */
const paceInForce = (limits: Pick<EffectiveLimits, 'usagePace' | 'usageHold'>): boolean => limits.usagePace !== undefined || limits.usageHold !== undefined

/**
 * docketship#5012: the automation launches that draw on the hourly budget besides the `autostart-launch` entries: a Fix, a review or a cleanup the runner sent (its launch record carries `autostart`).
 * Counted only while a usage pace is in force, so with no pace the count is the `autostart-launch` count alone. A record with no machine counts as this machine's.
 */
function pacedLaunchesOf(launches: readonly LaunchRecord[], counted: readonly AutostartLaunch[]): AutostartLaunch[] {
  const seen = new Set(counted.map((l) => l.threadId))
  return launches
    .filter((l) => l.autostart === true && l.errorCode === null && PACED_KINDS.has(l.kind) && !seen.has(l.threadId))
    .map((l) => ({ threadId: l.threadId, subjectKey: l.subjectKey, machine: l.machine ?? '', attemptedAt: l.attemptedAt }))
}

/** docketship#5012: {@link autostartHourCounts} plus, while a usage pace is in force, the Fix, review and cleanup launches among `records`. A record with no machine counts as `machine`'s. */
function hourCounts(limits: EffectiveLimits, launches: readonly AutostartLaunch[], records: readonly LaunchRecord[] | undefined, machine: string, at: Date): { own: number; peer: number } {
  const extra = records === undefined || !paceInForce(limits) ? [] : pacedLaunchesOf(records, launches).map((l) => (l.machine === '' ? { ...l, machine } : l))
  return autostartHourCounts([...launches, ...extra], machine, at)
}

/** docketship#2457: how many more autostarts the hourly rates allow at `at` (`autostartBudget`), or null when no rate is set. The launch runner's picks and the shadow's picks take this as their `slotBudget`. */
export function autostartBudgetNow(input: { limits: EffectiveLimits; launches: readonly AutostartLaunch[]; machine: string; at: Date; /** docketship#5012: the launch records; while a pace is in force a Fix, review or cleanup among them spends the budget too. */ records?: readonly LaunchRecord[] }): number | null {
  const hour = hourCounts(input.limits, input.launches, input.records, input.machine, input.at)
  return autostartBudget(input.limits, hour.own, hour.peer)
}

/** A launch refusal that no later pass changes: the row is gone (NotFound) or does not offer start (the admission Conflict). A held claim, a lapsed lease or a loading repo are transient and stay queued. */
function refusedForGood(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const { name, message: text } = error as { name?: unknown; message?: unknown }
  return name === 'NotFound' || (name === 'Conflict' && typeof text === 'string' && text.endsWith('is not available on this row'))
}

interface LaunchSources {
  github(): Promise<GithubSnapshot> | GithubSnapshot
  threads(): Promise<readonly ThreadFacts[]> | readonly ThreadFacts[]
  ledger(): LedgerSnapshot
  policy(): PolicySnapshot
  /** The shared start queue's subject keys, oldest first. */
  startQueue(): readonly string[]
  /** The shared `autostart:repos` allowlist (lowercase), or null. */
  autostartRepos(): readonly string[] | null
  /** The repos (lowercase) Settings turned off. */
  disabledRepos(): readonly string[]
  /** The shared thread-limit prefs, key to stored JSON. They also carry each repo's `story-order:` priority order (docketship#2952). */
  threadLimitPrefs(): Readonly<Record<string, string>>
  /** Every accepted autostart `start` launch from every machine, each launch once, with the machine that ran it. */
  autostartLaunches(): readonly AutostartLaunch[]
  /** Reads the shared store again, so the sources hold what the pass just wrote. */
  settle(): Promise<void>
  /** Moves when any source above would answer differently. */
  version?: () => string
  /** docketship#3053: the automation records' index as the last pass left it (the incremental derive's); the Fix picks read one PR row's records from it. Absent, or undefined before a full load: the picks walk `ledger().automation`. */
  automation?: () => AutomationIndex | undefined
  /** docketship#2703: the changed-row feed. The runner takes its rows from it: the subjects it names and a candidate pool, never every row. */
  rowFeed: RowFeed
}

export interface LaunchRunnerOptions {
  sources: LaunchSources
  /** True while the store still names this hub as the launch class's owner (`HubOwnerLeases.holds('launch')`). Called before each effect. */
  holds: () => Promise<boolean>
  /**
   * The hub's launch verb: runs `row-launch-verbs`' admission, model pick and `launch` command with `autostart: true`. Throws when admission refuses. `queued` is true when the verb queued the press (the cap was full) instead of launching it.
   * `op` is a launch verb (`start`, `repro`, `start-new`, `retry`, `verify`, `fix`); `unsettled` skips the Fix admission its pick already did.
   */
  launch(key: string, op: string, flags?: { unsettled?: boolean; cleanup?: readonly CleanupRow[]; text?: string; /** docketship#3803: a quota relaunch's Claude account instance. */ instanceId?: string; /** docketship#3835: the escalated Fix's brief addendum; its presence runs the Fix on the escalation model. */ escalation?: string }): Promise<{ queued: boolean }>
  /** Runs the verb's admission and launches nothing; throws when the verb would refuse. The rules call it before they write the record that spends a try. */
  admits?(key: string, op: string, flags?: { unsettled?: boolean; cleanup?: readonly CleanupRow[]; text?: string; /** docketship#3803: a quota relaunch's Claude account instance. */ instanceId?: string; /** docketship#3835: the escalated Fix's brief addendum; its presence runs the Fix on the escalation model. */ escalation?: string }): Promise<void>
  /** docketship#3072: writes the failure of an autostart whose thread never appeared to the row's log (an `action attempt` of op `start`, outcome `failed`). A rejection warns; absent: only the hub log records it. */
  launchFailed?(key: string, reason: string): Promise<void>
  /** The hub's `stop` verb on a row (a stalled run stops before its retry). */
  stop?(key: string): Promise<void>
  /** The hub's `restore` verb on a row: the agent holding the thread restores its worktree. */
  restore?(key: string): Promise<void>
  /** The shared `automation` set's writer: the rules' records land where every bridge and the hub's merged ledger read them. */
  automation?: AutomationWriter
  /** Dismisses a launch in the shared `launch` set (the superseded heal). */
  dismissLaunch?(subject: string, threadId: string, at: string): Promise<unknown>
  /** docketship#5009: files or comments the `self-heal` story for a `heal:superseded` or `heal:cause-cleared` record the rules just wrote and repaired on (`HubHeal.escalate`). Absent: no story. */
  escalate?(repair: import('../../../src/core/heal.ts').HealRepair): Promise<void>
  newId(): string
  /** docketship#4318: writes a story's question under `## Parked`, then labels it `needs-decision`. */
  parkStory?(story: string, question: ParkQuestion): Promise<void>
  /** Closes a story whose looks-done dry run passed every Done-when item with no unrun or open owner items, posting `comment` first. Absent: falls back to parking the looks-done question. */
  closeLooksDone?(story: string, comment: string): Promise<void>
  /** docketship#183: answers the parked looks-done question of a story (`story:owner/repo#N`) with the option to leave it open, once no merged PR closes or names the story. Absent: the bullet stays as it is. */
  retractLooksDone?(story: string): Promise<void>
  /** docketship#4678: answers the parked post-merge question of merge sha \`sha\` on a story (\`story:owner/repo#N\`) with the first option, once its fix thread has started; \`at\` is an ISO instant. Absent: the bullet stays as it is. */
  answerPostMerge?(story: string, sha: string, at: string): Promise<void>
  /** docketship#2314: the PR comment and the closing-story read of a post-merge escalation (the bridge's `gh pr comment` and `closingIssuesReferences`). `body` (docketship#4778) is the body of issue or PR `number`. `noteOnce` (docketship#4797) comments on issue or PR `number` unless a comment there holds `marker`. Absent: the hub does not escalate. */
  postMergeGh?: { noteOnce(repo: string, number: number, marker: string, body: string): Promise<void>; comment(repo: string, pr: number, body: string): Promise<void>; closingStories(repo: string, pr: number): Promise<number[]>; /** docketship#167: the repo paths PR `pr` changed. Absent: a merge dry-runs no open story. */ changedPaths?(repo: string, pr: number): Promise<string[]>; /** docketship#183: the ISO commit time of `sha`. Absent: a backfill dry run and a looks-done retraction wait, since a story's age against the head cannot be read. */ commitTime?(repo: string, sha: string): Promise<string>; body(repo: string, number: number): Promise<string>; /** docketship#5182: writes one commit status of `sha` (`POST repos/<repo>/statuses/<sha>`) on the hub's App installation token; rejects when GitHub refuses (the installation may lack `statuses: write`). */ commitStatus?(repo: string, sha: string, status: { state: 'success' | 'failure' | 'pending' | 'error'; context: string; description: string }): Promise<void> }
  /** docketship#3992: whether `login` is a collaborator of `repo` (`gh api repos/<repo>/collaborators/<login>`; a 404 or any gh failure rejects or reads false). Absent: a collaborator's body edit earns no done-check rerun. */
  collaboratorOf?(repo: string, login: string): Promise<boolean>
  /** The no-push retry's rerun of a PR head's failed CI jobs (`gh run rerun <id> --failed`). Throws when no run on the head failed or gh refuses. Absent: a checks-only head is not rerun. */
  ciRerun?: { rerunFailed(repo: string, headSha: string): Promise<void> }
  /** docketship#4856: the writes that retry or close stuck automation (`stuck-automation.ts`). Absent: no status is rerun by an empty commit and no PR is closed. */
  stuckWrites?: StuckWrites
  /** docketship#3844: GitHub's update-branch of a PR (`PUT pulls/<n>/update-branch` with `expected_head_sha`). Absent: the hub does not update a PR whose red check predates a fixed develop. */
  prUpdate?: { updateBranch(repo: string, number: number, expectedHeadSha: string): Promise<void> }
  /** What the hub can read about each launch failure cause (the cause-cleared heal). */
  probes?: {
    instanceEnabled(instance: string): boolean
    projectResolves(repo: string): boolean
    /** docketship#5307: whether a launch on a machine can reach T3 (`AgentLink.t3Answers`). Absent: a `t3-unreachable` failure retries once any agent is connected. */
    t3Answers?(machine: string | undefined): boolean
    /** docketship#2315: the build id this hub runs. An `internal` failure whose shared record carries another build id retries once; absent: an `internal` failure stays with the owner. */
    buildId?: string
    /** docketship#2315: asks the agent that holds the repo's checkout whether the worktree path a failed launch used is clear. Absent, or a rejection: a `worktree` failure stays with the owner. */
    worktreeClear?(failed: WorktreeProbe): Promise<boolean>
    /** docketship#3811: asks the agent that holds the repo's checkout which of `branches` (head branches of one repo's red PRs) have a worktree with uncommitted edits, in one command (docketship#5328). Absent, or a rejection: the Fix pick reads the worktree as not held and the launch's own refusal is the guard. */
    worktreesDirty?(probe: { repo: string; branches: string[] }): Promise<readonly string[]>
  }
  /** The lane a thread was launched on, from the model the hub sent it; null when unknown. Absent: no quota rule runs. */
  laneOf?(threadId: string): Lane | null
  /** docketship#3803: the Claude account instance a thread was launched on, from the model the hub sent it. Absent: a quota error blocks the lane. */
  instanceOf?(threadId: string): string | null
  /** docketship#3803: the Claude account instances the hub knows (the provider catalog). Absent: a blocked account blocks the lane. */
  claudeInstances?(): readonly string[]
  /** `modelSelect.overflow`: a story may start on the openrouter lane while the claude lane is blocked. Default false. The hub reads it from the shared store (docketship#2315). */
  overflow?(): boolean | Promise<boolean>
  /** done-check and post-merge: the agent check (`agent-check.ts`), the machine that holds a repo's checkout, and the commit statuses read for the done-check skip. */
  checks?: { run: AgentCheck['run']; /** docketship#2855: tells the agent to abort the done-check run whose limit fired. Absent: the agent's own limit ends the run. */ abort?: AgentCheck['abort']; /** docketship#4620: records `ok` for a post-merge sha whose status proves a pass. Absent: starts with no outcome escalate unread. */ proven?: AgentCheck['proven']; machineOf(repo: string): string | undefined; statuses(repo: string, sha: string): Promise<readonly string[]> }
  /** docketship#2496: the most a done-check run may take before the pass fails it and frees the slot. Default: `DONE_CHECK_LIMIT_MS` (25 minutes). */
  checkLimitMs?: number
  /** The hub's `start-now` verb, which takes the queued press under its `start-queue:claim:<key>` lease and removes it once launched. Throws a Conflict when another holder has the claim. */
  startNow(key: string): Promise<void>
  /** Removes a press from the shared start queue (the hub's `cancel` write). The drain drops a press whose launch was refused for good. Absent: such a press stays queued and is retried. */
  dropPress?(key: string): Promise<void>
  /** docketship#4855: the lessons the hub promotes with no press, and the launch of one's promote thread. Absent: no lesson is promoted without a press. */
  lessons?: LessonAutoPromote & { launch(plan: PromoteThreadPlan): Promise<{ threadId: string }> }
  /** The shared `effect:*` claims. */
  effects: EffectClaims
  /** The machine whose `machine` limits block applies (the hub's default launch machine; the limits pref names a block by host). */
  machine: string
  /** The config's `maxThreads` (the bridge's `config.maxThreads`), used when the limits store sets none. */
  maxThreads: number
  /** docketship#2500: the 1-minute load and core count the machine's agent last reported; read on every pass. Starts wait while the load is above the machine's limit. Absent, or null: no load gate. */
  load?: () => LoadReading | null
  /** docketship#4934: the stored 7-day usage readings of the Claude accounts (`usage-readings`), read on every pass. While every account runs ahead of its pace the autostart rate scales down (`usagePace`); at the launch cap autostart, Fix, retry and cleanup launch nothing. A press still launches. Absent: no pace. */
  usage?: () => readonly StoredAccountUsage[]
  /** Adjusts the machine's effective limits before the runner reads them: the hub lifts the machine's load hold and thread cap while another machine has room. Absent: the limits stand. */
  limits?: (base: EffectiveLimits) => EffectiveLimits
  now: () => Date
  /** docketship#2703: called with the subjects each read of the rows covers (the feed's changed subjects and the candidate pool). A test reads it to see what a pass evaluated. */
  onEvaluate?: (subjects: ReadonlySet<SubjectKey>) => void
  /** The period between timed passes. Default 5 seconds; a pass is skipped while the sources hold still, except once a minute. */
  tickMs?: number
  warn?: (message: string) => void
}

export interface LaunchPass {
  /** The stories autostart launched, in order, then the lessons it started promote threads for (`lesson:<id>`). */
  launched: string[]
  /** The queued presses the drain launched, in order. */
  drained: string[]
}

export function createLaunchRunner(options: LaunchRunnerOptions) {
  const { sources } = options
  const warn = options.warn ?? (() => undefined)
  const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  let running = false
  let closed = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastVersion: string | null = null
  let lastPassAt = 0
  let warnedLimits = ''
  let warnedUsage = ''
  /** Launches that answered, by story key: they count as running until the rows show a thread for them, or `LAUNCH_VISIBLE_MS` passes. */
  const answered = new Map<string, number>()
  /** docketship#3072: the `launch:auto` claim of each autostart that answered, with when, until the rows show its thread. The claim is confirmed, so it holds the story's issue revision for a day; a thread that never appears must free it. */
  const autoClaims = new Map<string, { claim: HeldClaim; at: number }>()

  /** docketship#2703: the counts and the candidate pool this runner keeps from its feed. */
  const pool = createLaunchPool(sources.rowFeed, 'launch')

  const inputs = async (): Promise<Inputs> => {
    // The feed first: the world read after it is at least as new as the rows it names.
    // Not `onEvaluate?.(await pool.refresh())`: an absent callback would skip the argument, and the pool would never refresh.
    const covered = await pool.refresh()
    options.onEvaluate?.(covered)
    const d = await hubWorld(sources, options.now(), 'exact')
    const { at, ledger } = d
    const launches: readonly LaunchRecord[] = [...ledger.launches, ...(ledger.foreign ?? [])]
    // As the bridge's `reachableRows`: a repo Settings turned off, and a repo T3 refused a launch for, keep their rows out of every automatic launch.
    const off = new Set([...sources.disabledRepos(), ...pausedRepos(launches, at.getTime()).map((p) => p.repo.toLowerCase())])
    const candidates = pool.rows()
    const reachable = candidates.filter((row) => !off.has(row.repo.toLowerCase()))
    const index = sources.automation?.()
    const counts = withPromoteThreads(pool.counts(off), promoteThreadsOf(ledger, d.threads), off)
    return { at, github: d.github, ledger, policy: d.policy, threads: d.threads, launches, rows: reachable, allRows: candidates, running: counts, rowOf: pool.rowOf, ...(index === undefined ? {} : { fixRecordsOf: (key: SubjectKey) => index.fixRecordsOf(key) }) }
  }
  /** What a pass reads: the candidate rows, the maintained running-thread counts and a row lookup. */
  type Inputs = LaunchInputs & { running: LaunchCounts; rowOf: NonNullable<LaunchInputs['rowOf']> }

  /** The limits from the shared store, as `limitsFromPrefs` (`src/limits/store.ts`) reads them; a value that cannot be used is warned once and its field is left unset. */
  const limitsNow = (): EffectiveLimits => {
    const { limits, problems } = limitsFromPrefs(sources.threadLimitPrefs(), options.machine)
    const line = problems.join('; ')
    if (line !== warnedLimits) {
      warnedLimits = line
      if (line !== '') warn(`hub launch: thread limits in the shared store are not used: ${line}`)
    }
    const pace = options.usage === undefined ? null : usagePace(options.usage(), options.now())
    const base = effectiveLimits({ stored: limits, configMaxThreads: options.maxThreads, load: options.load?.(), usage: pace })
    // docketship#4934: the hub log names a usage hold once when it starts or its reason changes.
    const hold = base.usageHold ?? base.usagePace ?? ''
    if (hold !== warnedUsage) {
      warnedUsage = hold
      if (hold !== '') warn(`hub launch: usage hold: ${hold}`)
    }
    return options.limits === undefined ? base : options.limits(base)
  }
  /** The hour's autostart launches, as `{ own, peer }`: those this hub's machine ran, and those every other machine ran. The machine rate takes `own`; the total rate takes both (`autostartBudget`). */
  const autostartsLastHour = (at: Date, records?: readonly LaunchRecord[]): { own: number; peer: number } => hourCounts(limitsNow(), sources.autostartLaunches(), records, options.machine, at)
  /** docketship#4855: a lesson's promote thread is on no derived row, so the pool never counts it: each one whose run is live holds a slot, found from its launch record. */
  const promoteThreadsOf = (ledger: LedgerSnapshot, threads: LaunchInputs['threads']): Array<{ key: string; repo: string }> => {
    const held = promoteLaunches(ledger)
    const promotes = [...held.local, ...held.foreign].filter((l) => l.errorCode === null)
    if (promotes.length === 0) return []
    const byId = new Map(threads.map((t) => [t.threadId, t]))
    return promotes.flatMap((l) => {
      const thread = byId.get(l.threadId)
      if (thread === undefined || thread.settledAt !== null || thread.archivedAt !== null || thread.deletedAt !== null) return []
      const run = activeRun(thread)
      if (run !== null && !isLiveRun(run.status) && (thread.pendingBackgroundTasks ?? 0) === 0) return []
      return [{ key: l.subjectKey, repo: (options.lessons?.repoOf(lessonIdOfKey(l.subjectKey)) ?? '').toLowerCase() }]
    })
  }
  const withPromoteThreads = (rows: LaunchCounts, promotes: ReadonlyArray<{ repo: string }>, off: ReadonlySet<string>): LaunchCounts => promotes.length === 0 ? rows : {
    all: rows.all + promotes.length,
    reachable: rows.reachable + promotes.filter((p) => !off.has(p.repo)).length,
    inRepo: (repo) => rows.inRepo(repo) + promotes.filter((p) => p.repo === repo.toLowerCase()).length,
  }
  /** The repo (as the row or the lesson holds it) a launch's key belongs to. */
  const repoOfKey = (key: string): string => (key.startsWith('lesson:') ? options.lessons?.repoOf(lessonIdOfKey(key)) ?? '' : pool.rowOf(key as SubjectKey)?.repo ?? '')
  /** The stories whose launch answered and whose thread the rows do not show yet; an entry the rows now show, or older than `LAUNCH_VISIBLE_MS`, is dropped. A promote thread is shown once T3 lists it. */
  const unseenLaunches = (d: LaunchInputs): string[] => {
    for (const [key, at] of [...answered]) {
      const row = pool.rowOf(key as SubjectKey)
      const listed = key.startsWith('lesson:') ? d.launches.some((l) => l.subjectKey === key && d.threads.some((t) => t.threadId === l.threadId)) : row !== undefined && runningThreadsOf(row).length > 0
      if (d.at.getTime() - at > LAUNCH_VISIBLE_MS || listed) answered.delete(key)
    }
    return [...answered.keys()]
  }
  /** docketship#3072: an autostart whose thread the rows still do not show after `LAUNCH_VISIBLE_MS` failed: the claim is freed so the next pass launches the story again, and the failure goes to the hub log and the row's log. */
  const releaseOverdue = async (d: Inputs): Promise<void> => {
    for (const [key, held] of [...autoClaims]) {
      const row = pool.rowOf(key as SubjectKey)
      if (row !== undefined && runningThreadsOf(row).length > 0) {
        autoClaims.delete(key)
        continue
      }
      if (d.at.getTime() - held.at <= LAUNCH_VISIBLE_MS) continue
      autoClaims.delete(key)
      // The launch's own record names the machine it ran on (written with the launch, so it is there by now).
      const machine = sources.autostartLaunches().filter((l) => l.subjectKey === key).sort((a, b) => (a.attemptedAt < b.attemptedAt ? 1 : -1)).at(0)?.machine ?? 'an unnamed machine'
      const reason = `launched on ${machine} but no thread for it appeared within ${Math.round(LAUNCH_VISIBLE_MS / 1000)} s; the launch claim is freed so the next pass launches it again`
      await options.effects.release(held.claim)
      warn(`hub launch: autostart ${key} failed: ${reason}`)
      await options.launchFailed?.(key, reason).catch((error: unknown) => warn(`hub launch: the failure of ${key} was not written to its row log: ${message(error)}`))
    }
  }
  const revisionOf = (d: Inputs, key: string): string => d.github.issues.find((i) => i.key.toLowerCase() === key.toLowerCase())?.updatedAt ?? 'unknown'

  /** Reads everything again, as the bridge re-derives before each pick. Null while GitHub has a problem, as the bridge's pick returns nothing then. */
  const fresh = async (): Promise<Inputs | null> => {
    await sources.settle()
    const d = await inputs()
    return d.github.problem === null ? d : null
  }

  const rules = createLaunchRules({
    options,
    closed: () => closed,
    fresh,
    limits: limitsNow,
    hour: autostartsLastHour,
    unseen: unseenLaunches,
    launched: (key) => void answered.set(key, options.now().getTime()),
    queued: (d) => (key) => sources.startQueue().includes(key) || unseenLaunches(d).includes(key),
  })

  const autostartPicks = (d: Inputs): Array<{ key: SubjectKey; op: AutostartOp }> => {
    const limits = limitsNow()
    const unseen = unseenLaunches(d)
    const list = sources.autostartRepos()
    const hour = autostartsLastHour(d.at, d.launches)
    const picks = pickAutostart({
      list,
      limits,
      ownLastHour: hour.own,
      peerLastHour: hour.peer,
      peerRunning: 0,
      extraRunning: unseen.length,
      rows: d.rows,
      running: { total: d.running.reachable, inRepo: d.running.inRepo },
      storyOrderOf: (repo) => parseRepoOrder(sources.threadLimitPrefs()[storyOrderKey(repo)]),
      issues: d.github.issues,
      prs: d.github.prs,
      policy: d.policy,
      // A story whose launch answered but whose thread the rows do not list yet reads idle; it must not be picked again.
      queued: (key) => sources.startQueue().includes(key) || unseen.includes(key),
      automation: d.ledger.automation as readonly AutomationRecord[],
      launches: d.launches,
      now: d.at,
    })
    if (unseen.length === 0) return picks
    // Each repo's `autostart.max` also counts the launches its rows do not show yet.
    const policyOf = gatedPolicy(d.policy, list)
    const taken = new Map<string, number>()
    for (const key of unseen) taken.set(repoOfKey(key).toLowerCase(), (taken.get(repoOfKey(key).toLowerCase()) ?? 0) + 1)
    return picks.filter((pick) => {
      const repo = repoOfKey(pick.key).toLowerCase()
      const max = policyOf(repo)?.autostart?.max ?? Number.POSITIVE_INFINITY
      const used = (taken.get(repo) ?? 0) + d.running.inRepo(repo)
      if (used >= max) return false
      taken.set(repo, (taken.get(repo) ?? 0) + 1)
      return true
    })
  }

  async function drain(out: LaunchPass): Promise<void> {
    await sources.settle()
    for (const key of [...sources.startQueue()]) {
      if (closed || !(await options.holds())) return
      const d = await fresh()
      if (d === null || !sources.startQueue().includes(key)) continue
      const limits = limitsNow()
      if (d.running.all + unseenLaunches(d).length >= localThreadCap(limits, 0)) return
      // The lease may have lapsed while the sources were read; the press is launched only while the store still names this hub.
      if (!(await options.holds())) return
      try {
        await options.startNow(key)
      } catch (error) {
        if (options.dropPress !== undefined && refusedForGood(error)) {
          // The row will not offer start until something changes, so the press leaves the queue once; pressing Start again re-queues it.
          try {
            await options.dropPress(key)
            warn(`hub launch: the queued press for ${key} was dropped, it can never launch: ${message(error)}`)
          } catch (dropError) {
            warn(`hub launch: the queued press for ${key} was not launched and could not be dropped: ${message(dropError)}`)
          }
          continue
        }
        warn(`hub launch: the queued press for ${key} was not launched: ${message(error)}`)
        continue
      }
      answered.set(key, options.now().getTime())
      out.drained.push(key)
    }
  }

  async function autostart(out: LaunchPass): Promise<void> {
    const first = await fresh()
    if (first === null) return
    await releaseOverdue(first)
    for (const pick of autostartPicks(first)) {
      if (closed || !(await options.holds())) return
      // A Start a person pressed meanwhile may have taken the slot; the row must still be a pick against the rows as they read now.
      const d = await fresh()
      if (d === null || !autostartPicks(d).some((p) => p.key === pick.key && p.op === pick.op)) continue
      if (!(await options.holds())) return
      const claimed = await options.effects.claim({ subject: pick.key, kind: 'launch', instance: `auto:${revisionOf(d, pick.key)}` })
      if (!claimed.claimed) {
        warn(`hub launch: autostart ${pick.key} not launched: ${claimed.detail}`)
        continue
      }
      // The claim is an effect of its own; a lease lost during it frees the claim so the next owner can launch.
      if (!(await options.holds())) {
        await options.effects.release(claimed.claim)
        return
      }
      let queued = false
      try {
        queued = (await options.launch(pick.key, pick.op)).queued
      } catch (error) {
        // As the bridge's `autoClaimed` with `spends: false`: a launch that threw frees its claim, so the next pass can try again.
        await options.effects.release(claimed.claim)
        warn(`hub launch: autostart ${pick.key} failed: ${message(error)}`)
        continue
      }
      if (queued) {
        // The press waits in the start queue and the drain launches it; nothing went out, so the claim is freed and the story is neither counted nor held as running.
        await options.effects.release(claimed.claim)
        warn(`hub launch: autostart ${pick.key} was queued, not launched: the thread cap was full`)
        continue
      }
      if ((await options.effects.confirm(claimed.claim, { done: options.now().toISOString() })) === 'stale') warn(`hub launch: the claim on ${pick.key} lapsed before the launch was marked done`)
      answered.set(pick.key, options.now().getTime())
      autoClaims.set(pick.key, { claim: claimed.claim, at: options.now().getTime() })
      out.launched.push(pick.key)
    }
  }

  /** docketship#4855: the due lessons that have a slot now. Each repo's `autostart.max` counts its running threads and the launches no read shows yet; a repo that is off or paused takes none. */
  const promotePicks = (d: Inputs, due: ReadonlyArray<{ id: string; repo: string }>): Array<{ id: string; repo: string }> => {
    const limits = limitsNow()
    const unseen = unseenLaunches(d)
    const hour = autostartsLastHour(d.at, d.launches)
    const off = new Set([...sources.disabledRepos(), ...pausedRepos(d.launches, d.at.getTime()).map((p) => p.repo.toLowerCase())])
    const unseenIn = (repo: string): number => unseen.filter((key) => repoOfKey(key).toLowerCase() === repo.toLowerCase()).length
    return pickLessonPromotes({
      due: due.filter((one) => !unseen.includes(`lesson:${one.id}`)),
      slotBudget: autostartBudget(limits, hour.own, hour.peer),
      maxThreads: autostartThreadCap(limits, 0) - unseen.length,
      running: { total: d.running.reachable, inRepo: (repo) => d.running.inRepo(repo) + unseenIn(repo) },
      repoMax: (repo) => (off.has(repo.toLowerCase()) ? null : lessonPromoteMax(d.policy, sources.autostartRepos(), repo)),
    })
  }

  /** docketship#4855: records the PRs the promote threads opened, then starts one promote thread for each due lesson that has a slot. The store's record of the thread is what keeps a lesson to one. */
  async function promotes(out: LaunchPass): Promise<void> {
    const lessons = options.lessons
    if (lessons === undefined) return
    const first = await fresh()
    if (first === null) return
    await lessons.bind(first.github.prs)
    for (const picked of promotePicks(first, lessons.due())) {
      if (closed || !(await options.holds())) return
      // A launch earlier in this pass, or a press meanwhile, may have taken the slot or promoted the lesson.
      const d = await fresh()
      if (d === null || !promotePicks(d, lessons.due()).some((p) => p.id === picked.id)) continue
      const key = `lesson:${picked.id}`
      const claimed = await options.effects.claim({ subject: key, kind: 'launch', instance: 'promote' })
      if (!claimed.claimed) {
        warn(`hub launch: ${key} not promoted: ${claimed.detail}`)
        continue
      }
      if (!(await options.holds())) {
        await options.effects.release(claimed.claim)
        return
      }
      let plan: PromoteThreadPlan | undefined
      try {
        plan = await lessons.plan(picked.id)
        const launch = await lessons.launch(plan)
        lessons.launched(plan, launch.threadId)
      } catch (error) {
        await options.effects.release(claimed.claim)
        const gaveUp = lessons.failed(picked.id, plan)
        warn(`hub launch: ${key} not promoted: ${message(error)}${gaveUp ? '; no thread is launched for it again, and it shows its Promote card' : ''}`)
        continue
      }
      if ((await options.effects.confirm(claimed.claim, { done: options.now().toISOString() })) === 'stale') warn(`hub launch: the claim on ${key} lapsed before the launch was marked done`)
      answered.set(key, options.now().getTime())
      out.launched.push(key)
    }
  }

  /** One pass: the queue drains first (its presses are older than any pick), then autostart. With the lease not held it reads nothing and sends nothing. */
  async function pass(): Promise<LaunchPass> {
    const out: LaunchPass = { launched: [], drained: [] }
    if (running) return out
    if (!(await options.holds())) {
      // A pass that did nothing must not count as the last look at these sources, or a lease taken later waits for them to change.
      lastVersion = null
      return out
    }
    await options.effects.retryReleases()
    running = true
    try {
      await drain(out)
      // docketship#2288: the other launch-class rules run in the bridge's order, after the queue (its presses are older) and before autostart.
      await rules.run(out.launched)
      await autostart(out)
      // docketship#4855: after the stories, so a ready story takes a free slot before a lesson does.
      await promotes(out)
      // reqts/adopt-orphan-issues.md: last, with the slots that every launch above left.
      await rules.adopt(out.launched)
    } finally {
      running = false
      lastPassAt = options.now().getTime()
    }
    return out
  }

  const guarded = async (): Promise<void> => {
    try {
      await pass()
    } catch (error) {
      warn(`hub launch: a pass failed: ${message(error)}`)
    }
  }
  const schedule = (): void => {
    if (closed || timer !== null) return
    timer = setTimeout(() => {
      timer = null
      const version = sources.version?.() ?? null
      const stale = options.now().getTime() - lastPassAt >= TICK_MS
      const run = version === null || version !== lastVersion || stale ? guarded().then(() => { lastVersion = version }) : Promise.resolve()
      void run.then(schedule)
    }, options.tickMs ?? 5_000)
    timer.unref()
  }

  return {
    pass,
    start(): void {
      if (!closed) schedule()
    },
    close(): void {
      closed = true
      if (timer !== null) clearTimeout(timer)
      timer = null
    },
  }
}
