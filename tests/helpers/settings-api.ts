// A fake `SettingsApi` with every call a spy: the /v2/settings page and its router test mount it. Each override replaces one call.
import { vi } from 'vitest'
import type { HubServerStopView, HubStatusReviewSave, HubStatusReviewView, HubStoryBudgetView } from '../../src/page/hub-setup-types.js'
import type { LimitsView, PolicyCeilingView, SettingsApi, SyncHealth, TemplateEntry } from '../../src/page/settings-types.js'
import type { TailnetAccess } from '../../src/host/tailnet-access.js'

const READY: TailnetAccess = { state: 'ready', bridgePort: 8974, addresses: [{ kind: 'hostname', origin: 'https://beta.tailnet.example:8975' }], missingAllowedHosts: [] }

const TEMPLATES: TemplateEntry[] = [
  { action: 'answer', label: 'Answer issue', source: 'personal', text: 'Answer text {{questions}}', variables: [{ kind: 'issue', names: ['questions'] }, { kind: 'any', names: ['id'], some: ['parent'] }] },
  { action: 'start', label: 'Start issue', source: 'default', text: 'Start text', variables: [] },
]

const cell = (instanceId: string, model: string) => ({ instanceId, model })
const PROVIDERS = [
  { instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'sonnet', label: 'Sonnet 5.5', reasoning: { optionId: 'effort', levels: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }], defaultLevel: 'high' } }] },
  { instanceId: 'opencode', label: 'OpenRouter', models: [{ model: 'deepseek', label: 'DeepSeek V4' }] },
]
const ROW = { claude: cell('claudeAgent', 'sonnet'), openrouter: cell('opencode', 'deepseek') }
const MODEL_VIEW = { threshold: 70, overridden: false, providers: PROVIDERS, table: { menial: ROW, 'daily-coding': ROW, 'daily-general': ROW, deep: ROW } }

const LIMITS_VIEW: LimitsView = {
  limits: { machine: { maxThreads: 7 } },
  effective: { machineMaxThreads: 7, totalMaxThreads: null, machineAutostartsPerHour: null, totalAutostartsPerHour: null, autostartPausedAt: null, reserveSlots: 2 },
  usage: { running: 4, autostartsLastHour: 1 },
  peer: { url: null, state: 'none' },
  problems: [],
  file: '/x/limits.json',
}

const NO_REPAIRS = { settleFinished: false, settleReplaced: false, restartReview: false }
const SERVER_STOP_VIEW: HubServerStopView = { minutes: 15, pinnedHours: null, defaults: { minutes: 15, pinnedHours: null } }
const STATUS_REVIEW_VIEW: HubStatusReviewView = { enabled: false, time: '09:00', repairs: NO_REPAIRS, defaults: { enabled: false, time: '09:00', repairs: NO_REPAIRS }, reports: [] }
const BUDGET_VIEW: HubStoryBudgetView = { limits: { launches: 6, turns: 40, hours: 8 }, defaults: { launches: 6, turns: 40, hours: 8 }, overridden: false, problems: [] }

const CEILING: PolicyCeilingView = {
  ceiling: { auto_merge: true, risk: 'some' },
  repos: [
    { repo: 'acme/widgets', declared: { auto_merge: true, risk: 'low' }, effective: { auto_merge: true, risk: 'some' }, capped: true },
    { repo: 'acme/gadgets', declared: { auto_merge: false, risk: 'some' }, effective: { auto_merge: false, risk: 'some' }, capped: false },
  ],
}

const syncOf = (): SyncHealth => ({ repos: [], stale: false, store: 'ok', leaseExpiresAt: null })

export function fakeSettingsApi(over: Partial<SettingsApi> = {}) {
  const api = {
    projects: vi.fn(async () => [{ project: '/work/widgets', label: 'widgets', ready: 1, total: 2 }]),
    templates: vi.fn(async (_project: string) => ({ repo: 'acme/widgets', templates: TEMPLATES })),
    rows: vi.fn(async (_project: string) => [{ id: 'acme/widgets#1', title: 'Story one' }]),
    save: vi.fn(async (_action: string, _text: string) => undefined),
    remove: vi.fn(async (_action: string) => undefined),
    preview: vi.fn(async (_action: string, id: string, text: string) => ({ text: `rendered ${id}: ${text}`, source: 'personal' as const })),
    loadPrefs: vi.fn(async () => ({}) as Record<string, string>),
    savePref: vi.fn(async (_key: string, _value: string) => undefined),
    syncTheme: vi.fn(async () => ({ threadId: 'sync-thread' })),
    themeReportedAt: vi.fn(async () => null),
    tailnetAccess: vi.fn(async () => READY),
    viewer: vi.fn(async () => ({ login: 'octo', role: 'maintainer' as const })),
    modelSelect: vi.fn(async () => MODEL_VIEW),
    saveModelSelect: vi.fn(async () => ({ warnings: [] as string[] })),
    resetModelSelect: vi.fn(async () => undefined),
    limits: vi.fn(async (_machine?: string) => LIMITS_VIEW),
    saveLimits: vi.fn(async () => LIMITS_VIEW),
    resetLimits: vi.fn(async () => undefined),
    policyCeiling: vi.fn(async () => CEILING),
    storyBudget: vi.fn(async () => BUDGET_VIEW),
    saveStoryBudget: vi.fn(async () => BUDGET_VIEW),
    resetStoryBudget: vi.fn(async () => undefined),
    serverStop: vi.fn(async () => SERVER_STOP_VIEW),
    saveServerStop: vi.fn(async (setting) => ({ ...SERVER_STOP_VIEW, ...setting })),
    statusReview: vi.fn(async () => STATUS_REVIEW_VIEW),
    saveStatusReview: vi.fn(async (setting: HubStatusReviewSave) => ({ ...STATUS_REVIEW_VIEW, ...setting, repairs: { ...STATUS_REVIEW_VIEW.repairs, ...setting.repairs } })),
    repos: vi.fn(async () => [{ repo: 'acme/widgets', enabled: true }, { repo: 'acme/gadgets', enabled: false }]),
    setRepoEnabled: vi.fn(async (repo: string, enabled: boolean) => [{ repo: 'acme/widgets', enabled: repo === 'acme/widgets' ? enabled : true }, { repo: 'acme/gadgets', enabled: repo === 'acme/gadgets' ? enabled : false }]),
    offeredRepos: vi.fn(async () => ({ offered: ['acme/tool', 'acme/docs', 'other/site'], problem: null as string | null })),
    addRepos: vi.fn(async (repos: string[]) => [{ repo: 'acme/widgets', enabled: true }, { repo: 'acme/gadgets', enabled: false }, ...repos.map((repo) => ({ repo, enabled: true }))]),
    autostartRepos: vi.fn(async () => ({ set: true, repos: [{ repo: 'acme/widgets', position: 0, max: 2, labels: ['agent-ready'], running: 1 }, { repo: 'acme/other', position: 1, max: 1, labels: [], running: 0 }] })),
    saveAutostartRepos: vi.fn(async (repos: string[]) => ({ set: true, repos: repos.map((repo, position) => ({ repo, position, max: 1, labels: [], running: 0 })) })),
    syncHealth: vi.fn(async () => syncOf()),
    sessions: vi.fn(async () => [{ id: 's1', createdAt: '2026-12-02T10:00:00Z', lastSeenAt: '2026-12-02T11:00:00Z', userAgent: 'Chrome on Mac', method: 'passkey', current: true }, { id: 's2', createdAt: '2026-11-29T10:00:00Z', lastSeenAt: '2026-11-30T11:00:00Z', userAgent: 'Safari on iPhone', method: 'link', current: false }]),
    revokeSession: vi.fn(async (_id: string) => undefined),
    passkeys: vi.fn(async () => ({ count: 0, configured: false })),
    registerPasskey: vi.fn(async () => undefined),
    ...over,
  } satisfies SettingsApi
  return api
}
