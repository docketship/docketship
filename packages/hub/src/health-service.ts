// The hub's `system/health` service: the page's `PageHealth`, built by the bridge's own `buildPageHealth`. The hub feeds it from what it holds:
// the GitHub mirror (through `createGithubSource`, as the rows service does), the machines' agent-link reports, the registry's projects and the policy.
import type { Params } from '@feathersjs/feathers'
import type { Health } from '../../../src/core/health.ts'
import type { RelayHealth } from '../../../src/github-app/relay-health.ts'
import type { GithubSnapshot, PolicySnapshot, SourceProblem } from '../../../src/core/model.ts'
import { MEMORY_STORE_HEALTH, STORE_PROBE_MS, type StoreHealth } from '../../../src/state/store-health.ts'
import { normalizeProject } from '../../../src/config/project-path.ts'
import { passSubjectOf } from '../../../src/core/answer-pass.ts'
import { answerPassFault, type OpenThreadQuestion } from '../../../src/core/automation-liveness.ts'
import { ruleVersionOf } from './owner-only-version.ts'
import { subjectOf } from '../../../src/launch/ids.ts'
import type { AnswerPassStats } from './answer-pass.ts'
import { buildPageHealth, projectOfRepo } from './rows/page-rows.ts'
import type { PageAutomation, PageDown, PageHealth, PageTier, PageUnreachable } from '../../../src/core/page-rows-types.ts'
import { createHeldRead, PAGE_READ_TTL_MS } from './held-read.ts'
import { readGithubSnapshot } from './mirror-snapshot.ts'
import type { AgentLink } from './agent-link.ts'
import type { HubGithub } from './github.ts'
import type { StartLoop } from './jittered-loop.ts'
import { SystemHealthQuerySchema } from './schemas.ts'
import type { CardHealth } from './card-check.ts'
import type { RowsOptions } from './rows-service.ts'

export interface HealthOptions {
  /** The registry's projects with a GitHub tracker: `dir` is the project path, `repo` the `owner/name`. Default: `rows.projects` (the live hub passes `trackedProjectsOf(registryProjects(...))` there), else none. */
  projects?: () => ReadonlyArray<{ dir: string; repo: string }>
  /** The health registry the hub's state store and GitHub backfill write to; `down` lists its down dependencies. Default: an empty registry. */
  registry?: Pick<Health, 'down'>
  /** The config's environment id -> label, as the bridge's `environmentLabels` keys it (`local`, `m2`). Default: each reported machine's label by its `machineId`. */
  environmentLabels?: () => Record<string, string>
  /** The hub's relay: `configured` when `hub serve --relay` runs one, `covers(repo)` for a repo it now delivers. Default: no relay, so every repo reads as polling.
   * `status()` is its live state, served as `relay` (docketship#5123); absent, `relay` is null. */
  relay?: { configured: boolean; covers(repo: string): boolean; status?: () => RelayHealth }
  /** Milliseconds between backfill passes, for the polling tier's label. Default 15 minutes. */
  backfillIntervalMs?: number
  /** reqts/automation-liveness.md: the answer pass's counters, or why the hub has no pass. Default: no pass, with the config reason. */
  answerPass?: () => AnswerPassStats | { enabled: false; reason: string }
  /** docketship#5122: the probe of the hub's state store; `system/health` serves its last result. Null: the store has no probe and `store` is null. Default: the memory store, up. */
  store?: (() => Promise<StoreHealth>) | null
  /** docketship#5122: arms the probe every `STORE_PROBE_MS`. Default: only a read of an older result starts a probe. */
  loop?: StartLoop
}

interface HealthDeps extends HealthOptions {
  github: HubGithub
  threads: Pick<AgentLink, 'reported' | 'connected' | 'list'>
  rows: RowsOptions
  /** The hub's `rows` service; its last derive failure is the page's `buildError`. Reading it runs no derive. */
  rowsService: { lastError(): string | null; cards(): CardHealth }
}

const DEFAULT_BACKFILL_MS = 15 * 60_000

/** The tier of one repo on the hub: `live` while the relay covers it, else polling by backfill (the hub has no ETag probes, so the bridge's `poll 30s` label would misstate it). */
const tierOf = (relay: HealthOptions['relay'], repo: string, backfillMs: number): PageTier => {
  if (relay?.covers(repo) === true) return { kind: 'live', label: 'live', reason: null }
  const every = `every ${Math.round(backfillMs / 60_000)} minutes`
  const reason = relay?.configured === true
    ? `An event source is configured but does not cover this repo (it may not be connected yet), so the hub reads GitHub by backfill ${every}.`
    : `No event source is configured, so the hub reads GitHub by backfill ${every}.`
  return { kind: 'poll', label: `poll ${Math.round(backfillMs / 60_000)}m`, reason }
}

const NO_ANSWER_PASS_REASON = 'hub config has no answerPass.command'

const EMPTY_POLICY: PolicySnapshot = { repos: {} }
const EMPTY_GITHUB: GithubSnapshot = { issues: [], prs: [], envs: [], problem: null }

export const createHealthService = (deps: HealthDeps) => {
  const now = deps.rows.now ?? (() => new Date())
  // docketship#2762: the mirror read behind the page's health is the slow step (it reads the log and can rebuild the snapshot), so a read returns the last one and a background read replaces it.
  // A store outage fails the mirror read. The page still gets the registry's down entries, an empty snapshot and the failure as `buildError`.
  // reqts/automation-liveness.md: the thread questions the answer pass would take come from the hub's held threads. They load with the mirror, so a slow or failing store never delays a read; a failed thread read counts as no question.
  const openQuestions = async (): Promise<OpenThreadQuestion[]> => {
    try {
      return (await deps.threads.list()).flatMap((thread) => {
        const subject = passSubjectOf(subjectOf(thread.threadId), (repo) => deps.rows.policy?.().repos[repo.toLowerCase()])
        const asked = thread.openUserInput
        return subject === null || asked === null || asked === undefined || (thread.openAsk !== null && thread.openAsk !== undefined) ? [] : [{ kind: subject.kind, repo: subject.repo, text: asked.text, askedAt: asked.askedAt }]
      })
    } catch {
      return []
    }
  }
  const mirror = createHeldRead(async (): Promise<{ github: GithubSnapshot; readError: string | null; questions: OpenThreadQuestion[] }> => {
    const questions = openQuestions()
    try {
      return { github: (await readGithubSnapshot(deps.github, deps.rows, now())).github, readError: null, questions: await questions }
    } catch (error) {
      return { github: EMPTY_GITHUB, readError: error instanceof Error ? error.message : String(error), questions: await questions }
    }
  }, { ttlMs: PAGE_READ_TTL_MS, now: () => now().getTime() })
  // docketship#5122: a read answers from the last probe, and a read of one older than `STORE_PROBE_MS` starts the next (the same held read as the mirror).
  let probed: StoreHealth | undefined
  const probe = deps.store
  const stateStore = probe === undefined || probe === null
    ? undefined
    : createHeldRead(async () => (probed = await probe()), { ttlMs: STORE_PROBE_MS, now: () => now().getTime() })
  const stopProbeLoop = stateStore === undefined ? undefined : deps.loop?.(() => stateStore.refresh(), STORE_PROBE_MS)
  const storeHealth = async (): Promise<StoreHealth | null> => (probe === null ? null : stateStore === undefined ? MEMORY_STORE_HEALTH : stateStore.read())
  return {
    /** Stops the probe loop. */
    close(): void {
      stopProbeLoop?.()
    },
    /** What the health reads beyond the mirror, the registry and the agent link: the relay's coverage of each project repo, its connection (not its delivery times, which move on every webhook), the environment labels and the state store's status. A change in it is a reason to read health again. */
    stamp(): string {
      const projects = deps.projects?.() ?? deps.rows.projects?.() ?? []
      const relay = deps.relay?.status?.()
      return JSON.stringify([projects.map((project) => deps.relay?.covers(project.repo) === true), relay === undefined ? null : [relay.status, relay.repos, relay.reason], deps.environmentLabels?.() ?? null, probed?.status ?? null])
    },
    async find(params: Params): Promise<PageHealth> {
      const query = SystemHealthQuerySchema.parse(params.query ?? {})
      const asOf = now()
      const projects = deps.projects?.() ?? deps.rows.projects?.() ?? []
      const { github, readError, questions } = await mirror.read()
      // A machine that reported and has no open connection is unreachable. With no report at all the hub has no T3 to read, which reads as a network problem.
      const reported = deps.threads.reported()
      const connected = new Set(deps.threads.connected())
      const labelOf = (machineId: string): string => deps.rows.machineLabel?.(machineId) ?? machineId
      const unreachable: PageUnreachable[] = reported.filter((machine) => !connected.has(machine.machineId)).map((machine) => ({ id: machine.machineId, label: labelOf(machine.machineId), reason: 'The agent is disconnected' }))
      // Without a label function the hub knows no name for a machine, so it adds no entry rather than echoing the id.
      const environmentLabels = deps.environmentLabels !== undefined ? deps.environmentLabels() : deps.rows.machineLabel === undefined ? {} : Object.fromEntries(reported.map((machine) => [machine.machineId, labelOf(machine.machineId)]))
      const t3Problem: SourceProblem | null = reported.length === 0 || unreachable.length === reported.length ? { kind: 'network' } : null
      const backfillMs = deps.backfillIntervalMs !== undefined && deps.backfillIntervalMs > 0 ? deps.backfillIntervalMs : DEFAULT_BACKFILL_MS
      const tier: Record<string, PageTier> = Object.fromEntries(projects.map((project) => [project.dir, tierOf(deps.relay, project.repo, backfillMs)]))
      const buildError = readError ?? deps.rowsService.lastError()
      const health = buildPageHealth({
        github,
        t3: { threads: [], problem: t3Problem },
        githubProblem: deps.github.problem(),
        asOf,
        project: (repo) => projectOfRepo(projects, repo),
        tier,
        buildError,
        down: (deps.registry?.down() ?? []).map((entry) => ({ id: entry.id, reason: entry.reason ?? '', since: entry.since })),
        unreachable,
        environmentLabels,
        policy: deps.rows.policy?.() ?? EMPTY_POLICY,
      })
      const pass = deps.answerPass?.() ?? { enabled: false as const, reason: NO_ANSWER_PASS_REASON }
      const automations: PageAutomation[] = [pass.enabled ? { name: 'answer-pass', enabled: true, started: pass.started, answered: pass.answered, lastStartedAt: pass.lastStartedAt, reason: null, ruleVersion: ruleVersionOf(undefined) } : { name: 'answer-pass', enabled: false, started: 0, answered: 0, lastStartedAt: null, reason: pass.reason }]
      const fault = answerPassFault({ enabled: pass.enabled, started: pass.enabled ? pass.started : 0, questions, ownerOnly: (repo) => deps.rows.policy?.().repos[repo.toLowerCase()]?.answerOwnerOnly, now: asOf })
      const faults: PageDown[] = fault === null ? [] : [{ id: 'answer-pass', reason: fault.reason, since: fault.since }]
      health.automations = automations
      health.cards = deps.rowsService.cards()
      health.relay = deps.relay?.status?.() ?? null
      health.down = [...health.down, ...faults]
      health.store = await storeHealth()
      if (query.project === undefined) return health
      const wanted = normalizeProject(query.project)
      return {
        ...health,
        environments: health.environments.filter((e) => e.project === wanted),
        tier: Object.fromEntries(Object.entries(health.tier).filter(([path]) => normalizeProject(path) === wanted)),
      }
    },
  }
}
