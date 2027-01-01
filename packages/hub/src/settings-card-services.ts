// docketship#2360: the Settings cards' reads and writes as hub services, with the bridge's response bodies: `limits`, `model-select`, `repo-settings`, `autostart-repos`, `templates` and `views`.
// Each write goes to the shared key the bridge's route writes (`settings:thread-limits`, `settings:model-select`, `repos:disabled`, `autostart:repos`) through the hub's writable `prefs` scope,
// so a bridge reads it on its next `prefs:changes` pass. Templates and views live in files on the hub machine, as they do on a bridge. Every dependency is injected.
import { BadRequest, Conflict, Forbidden, GeneralError, NotFound, NotImplemented, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { LimitsUsage } from './frame-service.ts'
import { z } from 'zod'
import { ModelSelectSchema, type ProviderInstance } from '../../../src/config/config.ts'
import type { PolicySnapshot, Row } from '../../../src/core/model.ts'
import { gatedPolicy } from '../../../src/launch/autostart-pick.ts'
import { runningThreadCount } from '../../../src/launch/start-queue.ts'
import { usagePace } from '../../../src/limits/usage-pace.ts'
import type { StoredAccountUsage } from '../../../src/usage/store.ts'
import { effectiveLimits, hasAutostartRate } from '../../../src/limits/effective.ts'
import type { LoadReading } from '../../../src/limits/load-gate.ts'
import { limitsFromPrefs, machineLimitsKey, THREAD_LIMITS_KEY, ThreadLimitsSchema, type ThreadLimits } from '../../../src/limits/store.ts'
import { cellProblem } from '../../../src/model-select/cell-problem.ts'
import { backlogOf } from '../../../src/core/pr-backlog.ts'
import { DEFAULT_THRESHOLD, tableFor } from '../../../src/model-select/table.ts'
import { layerModelSelect } from '../../../src/model-select/layer.ts'
import { MODEL_SELECT_KEY } from '../../../src/model-select/store.ts'
import type { ModelSelectConfig } from '../../../src/model-select/types.ts'
import { AUTOSTART_REPOS_KEY, parseAutostartRepos } from '../../../src/state/prefs-store.ts'
import { normalizeProject } from '../../../src/config/project-path.ts'
import { templateActionOf, type TemplateOps } from '../../../src/templates/template-ops.ts'
import { ViewOpError, type ViewOps } from '../../../src/templates/view-ops.ts'
import type { AutostartLaunch } from '../../../src/launch/shared-ledger.ts'
import { serviceSchemas } from './schemas.ts'

const HOUR_MS = 3_600_000
const issuesText = (issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): string => issues.map((i) => `${i.path.map(String).join('.')}: ${i.message}`).join('; ')
export const OK = { ok: true } as const

/** Writes and removes the shared prefs: the hub's `rowWrites.prefs`. */
interface PrefWriter {
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export interface CardDeps {
  /** The shared prefs as a key to value map. */
  read: () => Promise<Record<string, string>>
  /** Absent when the hub runs without commands or without a shared store; a write then answers 501. */
  write: PrefWriter | undefined
  /** The hub machine's name: the `machine` limits block lives under it, and its autostarts count against the machine rate. */
  host: string
  /** `maxThreads` of the config: the machine cap when Settings saves none. */
  configMaxThreads: number | undefined
  /** docketship#2500: the hub machine's last reported 1-minute load and core count; null or absent: no load gate shows. */
  load?: (() => LoadReading | null) | undefined
  /** docketship#4934: the stored Claude account readings; the hub machine's rate in force follows their pace. */
  usage?: (() => readonly StoredAccountUsage[]) | undefined
  /** docketship#3005: the machines whose agents are connected, besides `host`. The Limits card offers each, and `limits:save` writes the block of any of them. Absent: only `host`. */
  connectedMachines?: (() => readonly string[]) | undefined
  /** Every core row the hub derived, for the running-thread counts. */
  rows: () => Promise<readonly Row[]>
  /** Every machine's accepted autostart launches. Absent: the hour's count cannot be read. */
  autostartLaunches: (() => readonly AutostartLaunch[]) | undefined
  now: () => Date
  /** The T3 provider catalog a launch validates against. */
  catalog: () => ProviderInstance[] | Promise<ProviderInstance[]>
  /** The `modelSelect` block of the config, which an override replaces. */
  configModelSelect: () => ModelSelectConfig | undefined
  /** Called after `settings:model-select` is saved or reset so cached usage launch caps refresh immediately. */
  onModelSelectChange?: (() => Promise<void> | void) | undefined
  /** The provider ids that run on a claude-swap subscription. Default: none. */
  subscriptions: (providers: ProviderInstance[]) => string[] | Promise<string[]>
  /** The registry's tracked GitHub repos, as the registry names them. */
  repos: () => string[]
  /** The per-repo policy the autostart list gates. */
  policy: () => PolicySnapshot | undefined
  /** PR #4123: the open story PRs per lowercase repo, as the launch runner counts them (`storyPrCounts`). Absent: no repo reads a backlog hold. */
  storyPrs?: (() => Promise<ReadonlyMap<string, number>>) | undefined
  /** The registry projects `{ dir, repo }`, to name a project's repo. */
  projects: () => ReadonlyArray<{ dir: string; repo: string }>
  /** Absent: the templates routes answer 501. */
  templates: TemplateOps | undefined
  /** Absent: the views routes answer 501. */
  views: ViewOps | undefined
}

export const requireWriter = (deps: CardDeps, what: string): PrefWriter => {
  if (deps.write === undefined) throw new NotImplemented(`This hub has no shared store to write ${what} to`)
  return deps.write
}

/** Runs a shared-store write and answers its failure as the bridge's 503. */
export async function saving<T>(what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    throw new Unavailable(`could not save ${what} to the shared store: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export const parsedModelSelect = (raw: string | undefined): ModelSelectConfig | undefined => {
  if (raw === undefined) return undefined
  try {
    const parsed = ModelSelectSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** The one `limits` service: the Settings card's `find`, `save` and `reset` (#2360), and the wall frame's `get` usage and `autostart` verb (#2364), which `frame` answers. */
export interface LimitsFrame {
  get(id: string, params: Params): Promise<LimitsUsage>
  autostart(data: unknown, params: Params): Promise<LimitsUsage>
}

export class LimitsService {
  constructor(private readonly deps: CardDeps, private readonly frame: LimitsFrame) {}

  /** `GET /api/limits/usage`. */
  get(id: string, params: Params): Promise<LimitsUsage> {
    return this.frame.get(id, params)
  }

  /** `POST /api/limits:autostart`. */
  autostart(data: unknown, params: Params): Promise<LimitsUsage> {
    return this.frame.autostart(data, params)
  }

  /** docketship#3005: the hub machine and each connected machine, each once, the hub machine first. */
  private machines(): string[] {
    const seen = new Set<string>()
    return [this.deps.host, ...(this.deps.connectedMachines?.() ?? [])].filter((name) => !seen.has(name.toLowerCase()) && seen.add(name.toLowerCase()))
  }

  /** The machine a read or save names, as `machines` spells it; the hub machine when none is named. Throws a 400 for a machine that is not connected. */
  private target(name: string | undefined): string {
    if (name === undefined) return this.deps.host
    const found = this.machines().find((machine) => machine.toLowerCase() === name.toLowerCase())
    if (found === undefined) throw new BadRequest(`machine ${name} is not connected; the Limits card offers ${this.machines().join(', ')}`)
    return found
  }

  private async view(machine: string = this.deps.host): Promise<z.infer<typeof serviceSchemas.limits.find.result>> {
    const { limits: stored, problems } = limitsFromPrefs(await this.deps.read(), machine)
    const isHub = machine.toLowerCase() === this.deps.host.toLowerCase()
    const effective = effectiveLimits({ stored, configMaxThreads: this.deps.configMaxThreads, load: isHub ? this.deps.load?.() : undefined, usage: isHub && this.deps.usage !== undefined ? usagePace(this.deps.usage(), this.deps.now()) : undefined })
    const count = this.autostartsLastHour()
    return {
      limits: stored ?? {},
      forMachine: machine,
      machines: this.machines(),
      effective,
      usage: { running: runningThreadCount(await this.deps.rows()), autostartsLastHour: count },
      peer: { url: null, state: 'none' },
      owner: true,
      problems: [
        ...(problems.length === 0 ? [] : [`Thread limits in the shared store are not used (no limits apply from them): ${problems.join('; ')}`]),
        ...(count === null && hasAutostartRate(effective) ? ['Autostarts in the last hour could not be counted; autostart is paused until the launch ledger reads.'] : []),
      ],
      file: `the shared store (${THREAD_LIMITS_KEY})`,
    }
  }

  /** This machine's accepted autostart launches in the last hour, as the bridge's row-log count; null when the ledger is not wired. */
  private autostartsLastHour(): number | null {
    const launches = this.deps.autostartLaunches
    if (launches === undefined) return null
    const at = this.deps.now().getTime()
    return launches().filter((l) => l.machine.toLowerCase() === this.deps.host.toLowerCase() && Date.parse(l.attemptedAt) >= at - HOUR_MS && Date.parse(l.attemptedAt) <= at).length
  }

  async find(params: Params): Promise<z.infer<typeof serviceSchemas.limits.find.result>> {
    return this.view(this.target(serviceSchemas.limits.find.query.parse(params.query ?? {}).machine))
  }

  /** The bridge's `PUT /api/limits`. */
  async save(data: unknown, _params: Params): Promise<z.infer<typeof serviceSchemas.limits.save.result>> {
    const { forMachine, ...body } = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : { forMachine: undefined }
    if (forMachine !== undefined && (typeof forMachine !== 'string' || forMachine === '')) throw new BadRequest('forMachine: must be a non-empty machine name')
    const parsed = ThreadLimitsSchema.safeParse(typeof data === 'object' && data !== null ? body : data)
    if (!parsed.success) throw new BadRequest(issuesText(parsed.error.issues), { issues: parsed.error.issues })
    const machineName = this.target(forMachine)
    const writer = requireWriter(this.deps, 'the thread limits')
    // FRAME-12 (#1726): a Settings save does not carry the pause, so it keeps the one in force.
    const held = limitsFromPrefs(await this.deps.read(), machineName).limits
    const withPause = (scope: 'machine' | 'total') => {
      const pausedAt = held?.[scope]?.autostartPausedAt
      return pausedAt === undefined || parsed.data[scope]?.autostartPausedAt !== undefined ? parsed.data[scope] : { ...parsed.data[scope], autostartPausedAt: pausedAt }
    }
    const machine = withPause('machine')
    const total = withPause('total')
    const next: ThreadLimits = { ...parsed.data, ...(machine === undefined ? {} : { machine }), ...(total === undefined ? {} : { total }) }
    const { machine: machineBlock, ...shared } = next
    await saving('the thread limits', async () => {
      if (Object.keys(shared).length === 0) await writer.delete(THREAD_LIMITS_KEY)
      else await writer.set(THREAD_LIMITS_KEY, JSON.stringify(shared))
      if (machineBlock === undefined) await writer.delete(machineLimitsKey(machineName))
      else await writer.set(machineLimitsKey(machineName), JSON.stringify(machineBlock))
    })
    return this.view(machineName)
  }

  /** The bridge's `DELETE /api/limits`: the shared limits and this machine's block go; another machine's block stays. */
  async reset(_data: unknown, _params: Params): Promise<typeof OK> {
    const writer = requireWriter(this.deps, 'the thread limits')
    await saving('the thread limits', async () => {
      await writer.delete(THREAD_LIMITS_KEY)
      await writer.delete(machineLimitsKey(this.deps.host))
    })
    return OK
  }
}

export class ModelSelectService {
  constructor(private readonly deps: CardDeps) {}

  private async view(): Promise<z.infer<typeof serviceSchemas['limits/model-select']['find']['result']>> {
    const override = parsedModelSelect((await this.deps.read())[MODEL_SELECT_KEY])
    // docketship#5110: the view layers the saved override over `config.json` as the selector's pick does (`layerModelSelect`, #3779). A reset drops the override, so the config alone is what `defaults` shows.
    const config = this.deps.configModelSelect()
    const effective = layerModelSelect(config, override)
    const providers = await this.deps.catalog()
    return {
      threshold: effective?.threshold ?? DEFAULT_THRESHOLD,
      table: tableFor(effective),
      ...(effective?.accounts === undefined ? {} : { accounts: effective.accounts }),
      ...(effective?.kinds === undefined ? {} : { kinds: effective.kinds }),
      overridden: override !== undefined,
      defaults: { threshold: config?.threshold ?? DEFAULT_THRESHOLD, table: tableFor(config) },
      providers,
      subscriptions: await this.deps.subscriptions(providers),
    }
  }

  async find(_params: Params): Promise<z.infer<typeof serviceSchemas['limits/model-select']['find']['result']>> {
    return this.view()
  }

  /** The bridge's `PUT /api/limits/model-select`. */
  async save(data: unknown, _params: Params): Promise<z.infer<typeof serviceSchemas['limits/model-select']['save']['result']>> {
    const parsed = ModelSelectSchema.safeParse(data)
    if (!parsed.success) throw new BadRequest(issuesText(parsed.error.issues), { issues: parsed.error.issues })
    const writer = requireWriter(this.deps, 'the model select override')
    // A model the T3 catalog does not list is saved with a warning: this machine's catalog can lag, and a launch falls back to the policy model on a miss.
    const providers = await this.deps.catalog()
    const warnings: string[] = []
    for (const [row, lanes] of Object.entries(parsed.data.table ?? {})) {
      for (const [lane, cell] of Object.entries(lanes ?? {})) {
        const problem = cellProblem(providers, cell)
        if (problem !== null) warnings.push(`${row}/${lane}: ${problem}`)
      }
    }
    // #808: the Settings page does not edit `accounts` or `kinds`, so a save keeps the ones already in force.
    const held = parsedModelSelect((await this.deps.read())[MODEL_SELECT_KEY]) ?? this.deps.configModelSelect()
    const accounts = parsed.data.accounts ?? held?.accounts
    const kinds = parsed.data.kinds ?? held?.kinds
    const merged = { ...parsed.data, ...(accounts === undefined ? {} : { accounts }), ...(kinds === undefined ? {} : { kinds }) }
    await saving('the model select override', () => writer.set(MODEL_SELECT_KEY, JSON.stringify(merged)))
    await this.deps.onModelSelectChange?.()
    return { ...(await this.view()), warnings }
  }

  async reset(_data: unknown, _params: Params): Promise<typeof OK> {
    const writer = requireWriter(this.deps, 'the model select override')
    await saving('the model select override', () => writer.delete(MODEL_SELECT_KEY))
    await this.deps.onModelSelectChange?.()
    return OK
  }
}

/** docketship#4092: the Settings card of the workspace ceiling: per repo, what it declares and what is in force. It writes nothing: the ceiling is edited in the default config. */
export class PolicyCeilingService {
  constructor(private readonly deps: CardDeps) {}

  async find(_params: Params): Promise<z.infer<typeof serviceSchemas['policy-ceiling']['find']['result']>> {
    const snapshot = this.deps.policy()
    const { autoMerge, risk } = snapshot?.ceiling ?? {}
    return {
      ceiling: { ...(autoMerge === undefined ? {} : { auto_merge: autoMerge }), ...(risk === undefined ? {} : { risk }) },
      repos: this.deps.repos().flatMap((repo) => {
        const policy = snapshot?.repos[repo.toLowerCase()]
        if (policy === undefined) return []
        const effective = { auto_merge: policy.autoMerge, risk: policy.risk }
        const declared = policy.declared === undefined ? effective : { auto_merge: policy.declared.autoMerge, risk: policy.declared.risk }
        return [{ repo, declared, effective, capped: policy.declared !== undefined }]
      }),
    }
  }
}

export class AutostartReposService {
  constructor(private readonly deps: CardDeps) {}

  async find(_params: Params): Promise<z.infer<typeof serviceSchemas['repos/autostart']['find']['result']>> {
    const list = parseAutostartRepos((await this.deps.read())[AUTOSTART_REPOS_KEY])
    const policyOf = gatedPolicy(this.deps.policy(), list)
    const rows = await this.deps.rows()
    const storyPrs = await this.deps.storyPrs?.()
    const names = new Map(this.deps.repos().map((repo) => [repo.toLowerCase(), repo]))
    return {
      set: list !== null,
      repos: (list ?? []).map((repo, position) => {
        const autostart = policyOf(repo)?.autostart
        return {
          repo: names.get(repo) ?? repo,
          position,
          max: autostart?.max ?? 0,
          labels: autostart?.labels ?? [],
          running: runningThreadCount(rows.filter((row) => row.repo.toLowerCase() === repo)),
          backlog: backlogOf(autostart?.prBacklogMax, storyPrs?.get(repo)),
        }
      }),
    }
  }

  /** The bridge's `PUT /api/repos/autostart`. */
  async save(data: unknown, _params: Params): Promise<typeof OK> {
    const parsed = serviceSchemas['repos/autostart'].save.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a repos array of owner/repo strings', { issues: parsed.error.issues })
    const known = new Set(this.deps.repos().map((repo) => repo.toLowerCase()))
    const repos = [...new Set(parsed.data.repos.map((repo) => repo.toLowerCase()))]
    const unknown = repos.filter((repo) => !known.has(repo))
    if (unknown.length > 0) throw new BadRequest(`the registry lists no GitHub repo ${unknown.join(', ')}`)
    const writer = requireWriter(this.deps, 'the autostart repos')
    await saving('the autostart repos', () => writer.set(AUTOSTART_REPOS_KEY, JSON.stringify(repos)))
    return OK
  }
}

export class TemplatesService {
  constructor(private readonly deps: CardDeps) {}

  private ops(): TemplateOps {
    if (this.deps.templates === undefined) throw new NotImplemented('This hub has no template directory')
    return this.deps.templates
  }

  /** The bridge's `GET /api/templates?project=`: the project's repo supplies the committed layer. */
  async find(params: Params): Promise<Awaited<ReturnType<TemplateOps['list']>>> {
    const query = serviceSchemas.templates.find.query.safeParse(params.query ?? {})
    if (!query.success) throw new BadRequest('query takes an optional project string', { issues: query.error.issues })
    return this.ops().list(query.data.project ?? '')
  }

  async save(data: unknown, _params: Params): Promise<typeof OK> {
    const parsed = serviceSchemas.templates.save.data.safeParse(data)
    if (!parsed.success || parsed.data.text.trim() === '') throw new BadRequest('body needs an action and a text string that is not empty; remove deletes the personal copy')
    const action = templateActionOf(parsed.data.action)
    if (action === null) throw new NotFound(`no template named ${parsed.data.action}`)
    await this.ops().save(action, parsed.data.text)
    return OK
  }

  async reset(data: unknown, _params: Params): Promise<typeof OK> {
    const parsed = serviceSchemas.templates.reset.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs an action', { issues: parsed.error.issues })
    const action = templateActionOf(parsed.data.action)
    if (action === null) throw new NotFound(`no template named ${parsed.data.action}`)
    await this.ops().remove(action)
    return OK
  }
}

/** The repo the registry project at `project` tracks, or null: the bridge's `repoOfProject`. */
export const repoOfProject = (projects: CardDeps['projects'], project: string): string | null => {
  const wanted = normalizeProject(project)
  return projects().find((p) => normalizeProject(p.dir) === wanted)?.repo ?? null
}

/** Maps a view operation's refusal to the Feathers error of the same status. */
const viewFailure = (error: unknown): never => {
  if (!(error instanceof ViewOpError)) throw error
  switch (error.status) {
    case 400:
      throw new BadRequest(error.message)
    case 404:
      throw new NotFound(error.message)
    case 403:
      throw new Forbidden(error.message)
    case 409:
      throw new Conflict(error.message)
    default:
      throw new GeneralError(error.message)
  }
}

export class ViewsService {
  constructor(private readonly deps: CardDeps) {}

  private ops(): ViewOps {
    if (this.deps.views === undefined) throw new NotImplemented('This hub has no personal config to keep views in')
    return this.deps.views
  }

  async find(_params: Params): Promise<{ views: ReturnType<ViewOps['list']> }> {
    try {
      return { views: this.ops().list() }
    } catch (error) {
      return viewFailure(error)
    }
  }

  async save(data: unknown, _params: Params): Promise<typeof OK> {
    const parsed = serviceSchemas.views.save.data.safeParse(data)
    if (!parsed.success) throw new BadRequest(issuesText(parsed.error.issues), { issues: parsed.error.issues })
    const { name, ...body } = parsed.data
    try {
      this.ops().save(name, body)
    } catch (error) {
      viewFailure(error)
    }
    return OK
  }

  async delete(data: unknown, _params: Params): Promise<typeof OK> {
    const parsed = serviceSchemas.views.delete.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a name and an optional source (personal or shared)', { issues: parsed.error.issues })
    try {
      await this.ops().remove(parsed.data.name, parsed.data.source ?? 'personal')
    } catch (error) {
      viewFailure(error)
    }
    return OK
  }

  async share(data: unknown, _params: Params): Promise<typeof OK> {
    const parsed = serviceSchemas.views.share.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a name', { issues: parsed.error.issues })
    try {
      await this.ops().publish(parsed.data.name)
    } catch (error) {
      viewFailure(error)
    }
    return OK
  }
}
