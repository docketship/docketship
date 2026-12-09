// reqts/v2-setup.md: the data behind /v2/setup in each section's mockup state A, as the hub's `setup-page`, `setup`, `limits` and `model-select` reads answer it.
// The unit tests build their cases from them.
import type { ProviderInstance } from '../../src/config/config.js'
import type { ModelTable, SelectedModel } from '../../src/model-select/types.js'
import type { HubSetupView } from '../../src/page/hub-setup-types.js'
import type { SetupData } from '../../src/page/setup-types.js'
import type { SetupV2Input } from '../../src/page/v2/setup-v2-model.js'

const LEVELS = (ids: string[]) => ({ optionId: 'effort', levels: ids.map((id) => ({ id, label: id })) })

export const PROVIDERS: ProviderInstance[] = [
  {
    instanceId: 'claudeAgent',
    label: 'Claude',
    models: [
      { model: 'claude-haiku-5-5', label: 'claude-haiku-5-5', reasoning: LEVELS(['low', 'medium', 'high', 'xhigh']) },
      { model: 'claude-sonnet-5-5', label: 'claude-sonnet-5-5', reasoning: LEVELS(['low', 'medium', 'high', 'xhigh']) },
      { model: 'claude-opus-5-5', label: 'claude-opus-5-5', reasoning: LEVELS(['low', 'medium', 'high', 'xhigh']) },
    ],
  },
  {
    instanceId: 'opencode',
    label: 'OpenCode',
    models: [
      { model: 'deepseek-v4-flash-latest', label: 'deepseek-v4-flash-latest', reasoning: LEVELS(['low', 'medium', 'high']) },
      { model: 'glm-flash-latest', label: 'glm-flash-latest', reasoning: LEVELS(['low', 'medium', 'high']) },
      { model: 'gpt-x · codex', label: 'gpt-x · codex', reasoning: LEVELS(['medium', 'high']) },
    ],
  },
]

const cell = (instanceId: string, model: string, effort: string): SelectedModel => ({ instanceId, model, options: [{ id: 'effort', value: effort }] })

export const TABLE: ModelTable = {
  menial: { claude: cell('claudeAgent', 'claude-sonnet-5-5', 'low'), openrouter: cell('opencode', 'deepseek-v4-flash-latest', 'low') },
  'daily-coding': { claude: cell('claudeAgent', 'claude-sonnet-5-5', 'high'), openrouter: cell('opencode', 'glm-flash-latest', 'high') },
  'daily-general': { claude: cell('claudeAgent', 'claude-sonnet-5-5', 'medium'), openrouter: cell('opencode', 'glm-flash-latest', 'medium') },
  deep: { claude: cell('claudeAgent', 'claude-opus-5-5', 'xhigh'), openrouter: cell('opencode', 'gpt-x · codex', 'medium') },
}

/** The mockup's named repos, newest push first, then generated ones up to `count`. */
export function repoNames(count: number): string[] {
  const named = [
    'example-owner/claude-dotfiles', 'example-owner/vitest-result-cache', 'docketship/docketship', 'example-owner/beckwithbarrow', 'acme-org/prediction',
    'example-owner/project-zero', 'example-owner/claude-account-lock', 'example-owner/open-math-agents', 'example-owner/heretic', 'example-owner/center-basher',
  ]
  const owners = ['example-owner', 'example-owner', 'example-owner', 'acme-org', 'docketship', 'acme-labs', 'north-star', 'tiny-tools', 'quill-org']
  const extra = Array.from({ length: Math.max(0, count - named.length) }, (_, i) => `${owners[i % owners.length]}/project-${String(i + 1).padStart(3, '0')}`)
  return [...named, ...extra].slice(0, count)
}

export function hubView(over: Partial<HubSetupView> = {}): HubSetupView {
  return {
    github: { ok: true, login: 'example-owner', problem: null },
    githubApp: false,
    hubOnly: false,
    machines: [{ id: 'm-studio', label: 'Studio', connected: true }],
    defaults: { machineMaxThreads: 4, machineAutostartsPerHour: 20, storyBudget: { launches: 8, turns: 50, hours: 72 } },
    models: { table: TABLE, changed: ['deep/openrouter'], providers: 2 },
    repos: repoNames(213).map((repo) => ({ repo, watching: false, inRegistry: false })),
    reposProblem: null,
    completedAt: null,
    ...over,
  }
}

const AFTER = { afterPr: 'checks' as const, reviewStandard: { procedure: 'moscow', required: ['M', 'S'] }, override: false }

export function stepsData(over: Partial<Record<SetupData['steps'][number]['id'], SetupData['steps'][number]['detection']>> = {}, rest: Partial<Omit<SetupData, 'steps'>> = {}): SetupData {
  const detection: Record<SetupData['steps'][number]['id'], SetupData['steps'][number]['detection']> = {
    who: { status: 'done', summary: 'Signed in to GitHub as example-owner.' },
    machine: { status: 'done', summary: 'Config in place.' },
    repos: { status: 'gap', gap: { candidates: [{ repo: 'example-owner/vitest-result-cache', dir: '/src/vitest-result-cache' }] } },
    'repo-setup': {
      status: 'gap',
      gap: {
        rows: [
          { repo: 'example-owner/vitest-result-cache', needsLabel: true, offerEpic: true, epicChecked: true, ...AFTER },
          { repo: 'docketship/docketship', needsLabel: false, offerEpic: true, epicChecked: false, ...AFTER },
        ],
      },
    },
    events: { status: 'gap', gap: { repos: [{ repo: 'example-owner/vitest-result-cache', tier: 3, reason: 'no App install' }, { repo: 'docketship/docketship', tier: 3, reason: 'the docketship org has no install' }] } },
    'first-view': { status: 'gap', gap: { view: 'needs-me' } },
    ...over,
  }
  const titles: Record<string, [string, 'cli' | 'page']> = { who: ['Who', 'cli'], machine: ['This machine', 'cli'], repos: ['Repos', 'page'], 'repo-setup': ['Repo setup', 'page'], events: ['Events', 'page'], 'first-view': ['First view', 'page'] }
  return {
    steps: (Object.keys(detection) as Array<keyof typeof detection>).map((id) => ({ id, title: titles[id]![0], runsIn: titles[id]![1], detection: detection[id] })),
    resumeAt: null,
    tiers: { 'example-owner/vitest-result-cache': 3, 'docketship/docketship': 3 },
    signIn: { pending: false, error: null },
    ...rest,
  }
}

/** The input with every section at its mockup state A where one input can hold them all together. */
export function setupInput(over: Partial<SetupV2Input> = {}): SetupV2Input {
  return {
    hub: hubView(),
    steps: stepsData(),
    limits: { hubMachine: 'Studio', saved: false, values: { threads: 4, perHour: 20, launches: 8, turns: 50, hours: 72 } },
    models: { threshold: 70, overridden: false, providers: PROVIDERS },
    ...over,
  }
}

/** Every step the page counts done: 1 to 7, with first view still to open. */
export function readyInput(): SetupV2Input {
  return setupInput({
    limits: { hubMachine: 'Studio', saved: true, values: { threads: 4, perHour: 20, launches: 8, turns: 50, hours: 72 } },
    models: { threshold: 70, overridden: true, providers: PROVIDERS },
    steps: stepsData({
      repos: { status: 'done', summary: '2 repos tracked.' },
      'repo-setup': { status: 'done', summary: 'Epic label in place on both repos.' },
      events: { status: 'done', summary: 'Events reach the hub for every tracked repo.' },
    }),
  })
}
