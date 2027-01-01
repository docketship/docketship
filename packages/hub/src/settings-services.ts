// docketship#2359: the page's settings reads and the pref write, as hub services with the bridge's response bodies: `prefs` (the bridge's `GET /api/me/prefs` and `PUT /api/me/prefs/:key`),
// `providers`, `viewer`, `projects` and `updater`. Prefs live in the bridges' shared `prefs` set; machine-local answers come from what the hub holds (its launch settings, its rows and the agent link).
import { BadRequest, NotImplemented, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import { z } from 'zod'
import { HEAL_WINDOW_DAYS, healCounts, healEntries, type HealEntry } from '../../../src/core/heal.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import type { LoadReading } from '../../../src/limits/load-gate.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { RUNTIME_MODES } from '../../../src/core/runtime-modes.ts'
import { settingsFor } from '../../../src/config/config.ts'
import { DEFAULT_THRESHOLD, tableFor } from '../../../src/model-select/table.ts'
import { projectSummaries, type ProjectSummary } from '../../../src/page/project-summaries.ts'
import { AUTOSTART_REPOS_KEY, isRouteOwnedPrefKey, SETTINGS_KEY_PREFIX } from '../../../src/util/pref-keys.ts'
import { normalizeProject } from '../../../src/config/project-path.ts'
import { DROPPED_KEY, PREFS_SET } from '../../../src/state/shared-prefs.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import type { ModelSelectConfig } from '../../../src/model-select/types.ts'
import type { ProviderInstance } from '../../../src/config/config.ts'
import { withAnyAccount } from '../../../src/model-select/any-account.ts'
import type { AutostartLaunch } from '../../../src/launch/shared-ledger.ts'
import type { TemplateOps } from '../../../src/templates/template-ops.ts'
import type { ViewOps } from '../../../src/templates/view-ops.ts'
import { createHeldRead, PAGE_READ_TTL_MS, type HeldRead } from './held-read.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import type { LaunchOptions } from './row-launch-verbs.ts'
import { serviceSchemas } from './schemas.ts'

const PrefRecordSchema = z.object({ value: z.string() })

/** The flat key to value map the bridges' shared `prefs` set holds (`{ value }` records); a malformed record is left out. */
export async function readSharedPrefs(store: StateStore): Promise<Record<string, string>> {
  const prefs: Record<string, string> = {}
  for (const [key, record] of Object.entries(await store.getAllRecords(PREFS_SET))) {
    const parsed = PrefRecordSchema.safeParse(record)
    if (parsed.success && key !== DROPPED_KEY) prefs[key] = parsed.data.value
  }
  return prefs
}

/** Who is looking, as the bridge's `GET /api/me/viewer` answers: the login, the role and whether the buttons are read-only. */
export interface ViewerAccessBody {
  login: string | null
  role: 'maintainer' | 'member' | 'guest'
  readOnly: boolean
  notListed?: true
}

export interface SettingsOptions {
  /** The shared prefs as a key to value map. Absent: `GET /api/me/prefs` answers an empty map. */
  readPrefs?: () => Promise<Record<string, string>>
  /** Who is looking, with the role the default config's member list gives. Absent: the role of `rows.viewer`; with neither, `GET /api/me/viewer` answers 501. */
  access?: () => Promise<ViewerAccessBody>
  /** Why this hub may be behind develop, or null. Absent: null. */
  updaterProblem?: () => string | null
  /** The model-select override Auto reads (`threshold` and `table`). Absent: the built-in table. */
  modelSelect?: () => ModelSelectConfig | undefined
  /** Called after Settings saves or resets `settings:model-select`, so cached launch caps refresh immediately. */
  onModelSelectChange?: () => Promise<void> | void
  /** docketship#2360: the machine the `limits` card's `machine` block belongs to, and whose autostarts count against its rate. Default: `hub`. */
  host?: string
  /** docketship#4934: the stored Claude account readings the Limits card's rate in force follows (`usagePace`). Absent: the saved rates show. */
  usage?: () => readonly import('../../../src/usage/store.ts').StoredAccountUsage[]
  /** `maxThreads` of the config, the machine cap when Settings saves none. */
  configMaxThreads?: number
  /** docketship#2500: the `host` machine's last reported 1-minute load and core count, for the Limits card's hold line. `startHubServer` fills it from the agents' resources samples. */
  load?: () => LoadReading | null
  /** docketship#3005: the machines whose agents are connected, besides `host`; the Limits card offers each and `limits:save` writes the block of any of them. `startHubServer` fills it from the agent link. */
  connectedMachines?: () => readonly string[]
  /** Every machine's accepted autostart launches (`HubLedger.autostartLaunches`). Absent: the hour's count reads null. */
  autostartLaunches?: () => readonly AutostartLaunch[]
  /** The provider ids that run on a claude-swap subscription. Default: none. */
  subscriptions?: (providers: ProviderInstance[]) => string[] | Promise<string[]>
  /** docketship#2347: the setup page's GitHub check, the login `gh` answers or the reason it did not. Absent: the step answers that the hub has no gh login to ask. */
  github?: () => Promise<{ login: string | null; problem: string | null }>
  /** docketship#5156: whether the hub holds a usable GitHub App key. False or absent: every read goes through the `gh` login, and the setup page's Polling card says so. */
  githubApp?: boolean
  /** docketship#5197: true when `config.json` marks this machine hub-only (`setup --hub-only`): it runs the hub and no agent. False or absent: an agent may run here. */
  hubOnly?: boolean
  /** docketship#2416: the signed-in user's GitHub repos and their organisations' (`gh repo list`), or why it named none. Absent: the setup page's Repos step lists the registry's repos alone. */
  githubRepos?: () => Promise<{ repos: string[]; problem: string | null }>
  /** docketship#2416: adds each repo to the registry, so the next read of the registry lists it. Absent: Go refuses a repo the registry does not list. */
  addToRegistry?: (repos: string[]) => Promise<void>
  /** docketship#2350: the hub machine's `gh`, which the first-run walkthrough files the sample epic and story with. Absent: `POST /api/walkthrough:file` answers 501. */
  walkthroughGh?: Pick<GitHubPort, 'run'>
  /** The template directory and the committed-layer reader. Absent: the `templates` routes answer 501. */
  templates?: TemplateOps
  /** The personal and shared view layers. Absent: the `views` routes answer 501. */
  views?: ViewOps
}

/** The bridge's `PUT /api/me/prefs/:key`, as a create: the key rides in the body, because a key may hold a colon that a `:verb` path would read as a verb. */
export class PrefsService {
  private readonly held: HeldRead<Record<string, string>>

  constructor(
    read: () => Promise<Record<string, string>>,
    /** Absent when the hub runs without commands or without a shared store; a write then answers 501. */
    private readonly write: ((key: string, value: string) => Promise<void>) | undefined,
    /** docketship#2762: `GET /api/me/prefs` returns the map held from the last read; a bridge's write shows within `PAGE_READ_TTL_MS` plus one read of the store. */
    now: () => number,
  ) {
    this.held = createHeldRead(read, { ttlMs: PAGE_READ_TTL_MS, now })
  }

  async find(): Promise<Record<string, string>> {
    return this.held.read()
  }

  async create(data: unknown): Promise<{ key: string; value: string }> {
    const parsed = serviceSchemas['me/prefs'].create.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a key string and a value string', { issues: parsed.error.issues })
    const { key, value } = parsed.data
    // The bridge's own refusals: a malformed autostart list stops every automatic tick, and a Settings card's values are validated by its own route.
    if (key === AUTOSTART_REPOS_KEY) throw new BadRequest(`${AUTOSTART_REPOS_KEY} is written through PUT /api/repos/autostart`)
    if (isRouteOwnedPrefKey(key)) throw new BadRequest(`${key} is written through its Settings route (${SETTINGS_KEY_PREFIX}* keys)`)
    if (this.write === undefined) throw new NotImplemented('This hub has no shared store to write prefs to')
    // #896: a tab still running an old build sends its row cache; drop it rather than store it.
    if (key !== DROPPED_KEY) {
      await this.write(key, value)
      // The page that wrote reads next; the held map shows the write.
      await this.held.refresh().catch(() => undefined)
    }
    return { key, value }
  }
}

export class ViewerService {
  private readonly held: HeldRead<ViewerAccessBody> | undefined

  constructor(access: (() => Promise<ViewerAccessBody>) | undefined, now: () => number) {
    this.held = access === undefined ? undefined : createHeldRead(access, { ttlMs: PAGE_READ_TTL_MS, now })
  }

  async find(): Promise<ViewerAccessBody> {
    if (this.held === undefined) throw new NotImplemented('This hub resolves no viewer')
    return this.held.read()
  }
}

export class UpdaterService {
  constructor(private readonly problem: () => string | null) {}

  async find(): Promise<{ problem: string | null }> {
    return { problem: this.problem() }
  }
}

/** docketship#2610: `GET /api/doctor`. The hub's self-heal repairs from its automation records: the 7-day count per invariant and the last 24 h as a list (reqts/self-healing.md, "Visibility"). */
export class DoctorService {
  constructor(
    private readonly records: () => readonly AutomationRecord[],
    private readonly now: () => Date,
  ) {}

  async find(): Promise<{ asOf: string; heal: { windowDays: number; byInvariant: Record<string, number>; entries: HealEntry[] } }> {
    const asOf = this.now()
    const records = this.records()
    return { asOf: asOf.toISOString(), heal: { windowDays: HEAL_WINDOW_DAYS, byInvariant: healCounts(records, asOf), entries: healEntries(records, asOf) } }
  }
}

/** The registry projects with the counts of their rows, as the bridge's `GET /api/repos/projects` counts them (a row no project tracks is not listed). */
export class ProjectsService {
  constructor(private readonly rows: () => Promise<ReadonlyArray<Pick<PageRow, 'project' | 'filedAt' | 'presentation'>>>) {}

  async find(): Promise<{ projects: ProjectSummary[] }> {
    return { projects: projectSummaries((await this.rows()).filter((row) => row.project !== '')) }
  }
}

export interface ProvidersDeps {
  /** The hub's launch settings: the catalog a launch validates against, and the per-project defaults. Absent: `GET /api/limits/providers` answers 503. */
  launch: LaunchOptions | undefined
  /** The registry projects the page groups rows by. */
  projects: () => ReadonlyArray<{ dir: string; repo: string }>
  modelSelect: () => ModelSelectConfig | undefined
  /** The label of a machine. Default: the machine id. */
  machineLabel: (machineId: string) => string
  /** Each reported machine's T3 environment id, by machine id. */
  environmentIds: () => Record<string, string>
  /** The clock in epoch ms, for how long the held policy models stay fresh. */
  now: () => number
}

type ProviderPolicyModel = { instanceId: string; model: string; policyModel: string; options?: Array<{ id: string; value: string | boolean }> }

const ProvidersQuery = z.object({ project: z.string().optional() })

/** The bridge's `GET /api/limits/providers` body, read from the hub's launch settings: the catalog, the runtime modes, the project's defaults, Auto, each project's policy model and the machines a Start may name. */
export class ProvidersService {
  private readonly policyModels: HeldRead<Record<string, ProviderPolicyModel | null>> | undefined

  constructor(private readonly deps: ProvidersDeps) {
    const modelPolicy = deps.launch?.modelPolicy
    // docketship#2762: a policy model is read from the registry and the repo's policy; the page's read returns the last answer and a background read replaces it.
    this.policyModels = modelPolicy === undefined ? undefined : createHeldRead(async () => {
      const found: Record<string, ProviderPolicyModel | null> = {}
      for (const { dir, repo } of deps.projects()) {
        const policy = await modelPolicy(repo)
        found[normalizeProject(dir)] = 'modelSelection' in policy ? { ...policy.modelSelection, policyModel: policy.policyModel } : null
      }
      return found
    }, { ttlMs: PAGE_READ_TTL_MS, now: deps.now })
  }

  async find(params: Params): Promise<z.infer<typeof serviceSchemas['limits/providers']['find']['result']>> {
    const launch = this.deps.launch
    if (launch === undefined) throw new Unavailable('This hub has no launch settings to read a provider catalog from')
    const project = ProvidersQuery.parse(params.query ?? {}).project ?? ''
    const settings = settingsFor(launch.config, project)
    const policyModels = (await this.policyModels?.read()) ?? {}
    const selected = this.deps.modelSelect()
    const machine = launch.defaultMachine
    const others = Object.entries(this.deps.environmentIds())
      .filter(([machineId]) => machineId !== machine)
      .map(([machineId, id]) => ({ id, label: this.deps.machineLabel(machineId) }))
    return {
      providers: withAnyAccount(launch.config.providers, (await launch.anyAccount?.instances()) ?? []),
      auto: { threshold: selected?.threshold ?? DEFAULT_THRESHOLD, table: tableFor(selected) },
      runtimeModes: [...RUNTIME_MODES],
      defaults: { modelSelection: settings.modelSelection, runtimeMode: settings.runtimeMode },
      policyModels,
      environments: [{ id: 'local', label: this.deps.machineLabel(machine) }, ...others],
    }
  }
}
