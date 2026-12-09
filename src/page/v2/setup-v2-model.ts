import type { ProviderInstance } from '../../config/config.js'
import type { ModelTable, SelectedModel } from '../../model-select/types.js'
import type { RepoEvents, RepoSetupRow, StepGaps, StepId } from '../../onboard/types.js'
import type { HubSetupView } from '../hub-setup-types.js'
import { looseContains } from '../loose-match.js'
import type { SetupData } from '../setup-types.js'

// reqts/v2-setup.md: the numbers and states behind /v2/setup. Each of the eight sections has a tag and the mockup state it draws
// (`reqts/mockups/v2-setup-sections/<n>-*.dc.html`, `STATE A` to `STATE D`). Pure: the page passes in the hub's reads.

export type StepTag = 'DONE' | 'TO DO' | 'BLOCKED' | 'WAITING' | 'YOUR MOVE' | 'LISTING'
type SectionId = 'who' | 'machine' | 'limits' | 'models' | 'repos' | 'repo-setup' | 'events' | 'first-view'
type SectionState = 'A' | 'B' | 'C' | 'D'

export interface LimitValues {
  threads: number
  perHour: number
  launches: number
  turns: number
  hours: number
}

export type PresetId = 'light' | 'standard' | 'busy'

export interface Preset {
  id: PresetId
  label: string
  /** The card's line, given the hub machine's name. */
  blurb: (machine: string) => string
  values: LimitValues
}

/** The three limits presets. */
export const PRESETS: readonly Preset[] = [
  { id: 'light', label: 'Light', blurb: (m) => `${m} does other work too.`, values: { threads: 2, perHour: 10, launches: 4, turns: 25, hours: 24 } },
  { id: 'standard', label: 'Standard', blurb: () => 'A shared machine with room to spare.', values: { threads: 4, perHour: 20, launches: 8, turns: 50, hours: 72 } },
  { id: 'busy', label: 'Busy', blurb: (m) => `${m} is kept for docketship.`, values: { threads: 8, perHour: 40, launches: 16, turns: 100, hours: 168 } },
]

const sameValues = (a: LimitValues, b: LimitValues): boolean => a.threads === b.threads && a.perHour === b.perHour && a.launches === b.launches && a.turns === b.turns && a.hours === b.hours

/** The preset the values match, or `custom`. */
export function presetOf(values: LimitValues): PresetId | 'custom' {
  return PRESETS.find((p) => sameValues(p.values, values))?.id ?? 'custom'
}

/** One line of the per-owner listing progress (state A of Repos). The hub does not report it; only fixture data supplies it. */
interface ListingLine {
  owner: string
  count: number | null
  state: 'done' | 'listing' | 'waiting'
}

/** Values the hub does not have yet (reqts/v2-setup.md, "Values the hub does not have yet"). Production passes none; the page labels each one `(sample)`. */
export interface SetupV2Sample {
  who?: { repos: number; orgs: number; scopes: string[] }
  t3Port?: number
  listing?: ListingLine[]
  repoDetails?: Record<string, { private?: boolean; desc?: string; pushed?: string }>
  app?: { name: string; account: string }
}

export interface SetupV2Input {
  hub: HubSetupView
  /** The `setup` service's detection; null when the hub did not answer it. */
  steps: SetupData | null
  limits: { hubMachine: string; saved: boolean; values: LimitValues }
  models: { threshold: number; overridden: boolean; providers: ProviderInstance[] }
  /** The hub runs with no agent of its own (`setup --hub-only`). The hub does not send this yet. */
  hubOnly?: boolean
  sample?: SetupV2Sample
  /** docketship#5464: the reads that failed. Their sections read WAITING and count as not done; the page draws the error in their place. */
  unread?: ReadonlyArray<'limits' | 'models'>
}

export interface Section {
  id: SectionId
  n: number
  title: string
  runsIn: string
  tag: StepTag
  state: SectionState
}

type WhoView =
  | { kind: 'signed-in'; login: string; hubName: string }
  | { kind: 'not-signed-in'; hubName: string; command: string }
  | { kind: 'missing-scope'; login: string; scope: string; hubName: string; command: string }

interface MachineRow {
  id: string
  label: string
  connected: boolean
  /** The machine the hub runs on. */
  hub: boolean
}

export interface ModelCell {
  instanceId: string
  model: string
  effort: string
  /** The models T3 reports for this cell's provider. */
  models: string[]
  /** The effort levels the cell's model takes. */
  efforts: string[]
  replaced: boolean
}

export interface ModelRow {
  tier: keyof ModelTable
  label: string
  blurb: string
  cells: { claude: ModelCell; openrouter: ModelCell }
}

/** docketship#5156: what the Polling card reads through: the App's installation token, or the hub machine's `gh` login (its login, or the problem that stops it). */
type PollingView = { via: 'app' } | { via: 'gh'; login: string | null; problem: string | null }

export interface SetupV2Model {
  sections: Section[]
  who: WhoView
  machine: { kind: 'connected' | 'none' | 'hub-only'; hubName: string; rows: MachineRow[] }
  limits: { preset: PresetId | 'custom'; values: LimitValues; defaults: LimitValues; hubName: string }
  models: { kind: 'table' | 'none' | 'hub-only'; rows: ModelRow[]; threshold: number; hubName: string; claudeProvider: string; openrouterProvider: string }
  repos: { kind: 'pick' | 'listing' | 'done' | 'blocked' | 'waiting'; all: string[]; candidates: string[]; summary: string | null; reason: string | null }
  repoSetup: { kind: 'rows' | 'done' | 'blocked' | 'waiting'; rows: RepoSetupRow[]; summary: string | null; reason: string | null }
  events: { kind: 'choose' | 'app' | 'done' | 'blocked' | 'waiting'; repos: RepoEvents[]; live: number; total: number; summary: string | null; reason: string | null; polling: PollingView }
  firstView: { kind: 'waiting' | 'ready' | 'done'; missing: SectionId[] }
  status: { done: number; todo: number; blocked: number; waiting: number; ready: boolean }
  /** The 8-segment bar: ink for done, amber for a step to do, track for blocked or waiting. */
  bar: Array<'done' | 'todo' | 'off'>
}

const STEPS_TOTAL = 8

const TITLES: Record<SectionId, string> = {
  who: 'Who', machine: 'This machine', limits: 'Limits', models: 'Models', repos: 'Repos', 'repo-setup': 'Repo setup', events: 'Events', 'first-view': 'First view',
}
const ORDER: readonly SectionId[] = ['who', 'machine', 'limits', 'models', 'repos', 'repo-setup', 'events', 'first-view']
const CLI = 'RUNS IN THE CLI'
const PAGE = 'RUNS ON THIS PAGE'

const TIER_ROWS: ReadonlyArray<readonly [keyof ModelTable, string, string]> = [
  ['menial', 'menial', 'Renames, typo fixes, one-line config changes, doc edits, stubs.'],
  ['daily-coding', 'daily · coding', 'Everyday features and bug fixes, including large work whose steps are written.'],
  ['daily-general', 'daily · general', 'Everyday work in a repo that is not code: docs, notes, plans.'],
  ['deep', 'deep', 'Work whose approach is still open: an unclear cause, an unsettled design.'],
]

type Detection = SetupData['steps'][number]['detection']

const detectionOf = (steps: SetupData | null, id: StepId): Detection | null => steps?.steps.find((s) => s.id === id)?.detection ?? null
const gapOf = <K extends StepId>(d: Detection | null, _id: K): StepGaps[K] | null => (d?.status === 'gap' ? (d.gap as StepGaps[K]) : null)
const tagOf = (d: Detection | null): StepTag => (d === null ? 'WAITING' : d.status === 'done' ? 'DONE' : d.status === 'blocked' ? 'BLOCKED' : 'TO DO')

/** The repo names in view: owner filter, then a name search, then the first `limit`. */
export function repoRows(all: readonly string[], { q, owner, limit }: { q: string; owner: string; limit: number }): string[] {
  return all.filter((r) => (owner === 'all' || r.startsWith(`${owner}/`)) && looseContains(q, r)).slice(0, limit)
}

/** Each owner in the repo names with its repo count: the signed-in login first, then by count, then by name. */
export function ownersOf(all: readonly string[], login: string | null): Array<{ owner: string; count: number }> {
  const counts = new Map<string, number>()
  for (const r of all) {
    const owner = r.split('/')[0] ?? r
    counts.set(owner, (counts.get(owner) ?? 0) + 1)
  }
  return [...counts].map(([owner, count]) => ({ owner, count })).sort((a, b) => Number(b.owner === login) - Number(a.owner === login) || b.count - a.count || a.owner.localeCompare(b.owner))
}

function modelCell(cell: SelectedModel, providers: readonly ProviderInstance[], replaced: boolean): ModelCell {
  const listed = providers.find((p) => p.instanceId === cell.instanceId)?.models ?? []
  const model = listed.find((m) => m.model === cell.model)
  const effort = String(cell.options?.[0]?.value ?? '')
  return { instanceId: cell.instanceId, model: cell.model, effort, models: listed.map((m) => m.model), efforts: model?.reasoning?.levels.map((l) => l.id) ?? (effort === '' ? [] : [effort]), replaced }
}

export function setupV2Model(input: SetupV2Input): SetupV2Model {
  const { hub, steps, sample } = input
  const hubName = input.limits.hubMachine
  const hubOnly = input.hubOnly === true

  // 1 Who
  const whoGap = gapOf(detectionOf(steps, 'who'), 'who')
  const who: WhoView =
    whoGap?.kind === 'missing-scope'
      ? { kind: 'missing-scope', login: hub.github.login ?? '', scope: whoGap.scope, hubName, command: `gh auth refresh -s ${whoGap.scope}` }
      : whoGap?.kind === 'not-signed-in' || !hub.github.ok
        ? { kind: 'not-signed-in', hubName, command: 'gh auth login' }
        : { kind: 'signed-in', login: hub.github.login ?? '', hubName }
  const whoTag: StepTag = who.kind === 'signed-in' ? 'DONE' : who.kind === 'missing-scope' ? 'BLOCKED' : 'TO DO'

  // 2 This machine
  const isHub = (label: string): boolean => label.toLowerCase() === hubName.toLowerCase()
  const rows: MachineRow[] = hub.machines.map((m) => ({ id: m.id, label: m.label, connected: m.connected, hub: isHub(m.label) })).sort((a, b) => Number(b.hub) - Number(a.hub))
  const anyConnected = rows.some((r) => r.connected)
  const machineKind = anyConnected ? 'connected' : hubOnly ? 'hub-only' : 'none'

  // 3 Limits
  const defaults: LimitValues = { threads: hub.defaults.machineMaxThreads, perHour: hub.defaults.machineAutostartsPerHour, ...hub.defaults.storyBudget }

  // 4 Models
  const changed = new Set(hub.models.changed)
  const modelRows: ModelRow[] = TIER_ROWS.filter(([tier]) => hub.models.table[tier] !== undefined).map(([tier, label, blurb]) => ({
    tier,
    label,
    blurb,
    cells: {
      claude: modelCell(hub.models.table[tier].claude, input.models.providers, changed.has(`${tier}/claude`)),
      openrouter: modelCell(hub.models.table[tier].openrouter, input.models.providers, changed.has(`${tier}/openrouter`)),
    },
  }))
  const modelsKind = hubOnly && !anyConnected ? 'hub-only' : hub.models.providers === 0 || input.models.providers.length === 0 ? 'none' : 'table'
  const unread = new Set(input.unread ?? [])
  const modelsTag: StepTag = unread.has('models') ? 'WAITING' : modelsKind !== 'table' ? 'BLOCKED' : input.models.overridden || changed.size === 0 ? 'DONE' : 'TO DO'

  // 5 Repos
  const reposDetection = detectionOf(steps, 'repos')
  const listing = sample?.listing !== undefined && sample.listing.length > 0
  const reposTag: StepTag = listing ? 'LISTING' : tagOf(reposDetection)
  const reposKind = listing ? 'listing' : reposTag === 'DONE' ? 'done' : reposTag === 'BLOCKED' ? 'blocked' : reposTag === 'WAITING' ? 'waiting' : 'pick'

  // 6 Repo setup
  const setupDetection = detectionOf(steps, 'repo-setup')
  const setupTag = tagOf(setupDetection)

  // 7 Events
  const eventsDetection = detectionOf(steps, 'events')
  const eventsTag = tagOf(eventsDetection)
  const eventRepos = gapOf(eventsDetection, 'events')?.repos ?? []
  const live = eventRepos.filter((r) => r.tier === 1).length
  const appPath = live > 0 || sample?.app !== undefined
  const eventsKind = eventsTag === 'DONE' ? 'done' : eventsTag === 'BLOCKED' ? 'blocked' : eventsTag === 'WAITING' ? 'waiting' : appPath ? 'app' : 'choose'

  const firstSeven: Array<[SectionId, StepTag]> = [
    ['who', whoTag],
    ['machine', anyConnected ? 'DONE' : 'TO DO'],
    ['limits', unread.has('limits') ? 'WAITING' : input.limits.saved ? 'DONE' : 'TO DO'],
    ['models', modelsTag],
    ['repos', reposTag],
    ['repo-setup', setupTag],
    ['events', eventsTag],
  ]
  // docketship#5279: Events may stay on polling without holding up the first view (`GATES` in src/onboard/steps.ts), and a hub with no relay reads BLOCKED there.
  const missing = firstSeven.filter(([id, tag]) => tag !== 'DONE' && !(id === 'events' && tag === 'BLOCKED')).map(([id]) => id)
  const firstViewDone = detectionOf(steps, 'first-view')?.status === 'done'
  const firstViewKind = missing.length > 0 ? 'waiting' : firstViewDone ? 'done' : 'ready'
  const firstViewTag: StepTag = firstViewKind === 'waiting' ? 'WAITING' : firstViewKind === 'done' ? 'DONE' : 'YOUR MOVE'
  const tagsById = new Map<SectionId, StepTag>([...firstSeven, ['first-view', firstViewTag]])

  const stateOf: Record<SectionId, SectionState> = {
    who: who.kind === 'signed-in' ? 'A' : who.kind === 'not-signed-in' ? 'B' : 'C',
    machine: machineKind === 'connected' ? 'A' : machineKind === 'hub-only' ? 'D' : 'C',
    limits: 'A',
    models: modelsKind === 'table' ? 'A' : 'B',
    repos: listing ? 'A' : 'B',
    'repo-setup': setupTag === 'DONE' ? 'B' : 'A',
    events: eventsKind === 'app' ? 'B' : 'A',
    'first-view': firstViewKind === 'waiting' ? 'A' : 'B',
  }

  const sections: Section[] = ORDER.map((id, i) => ({
    id,
    n: i + 1,
    title: id === 'machine' && machineKind === 'hub-only' ? 'Machines' : TITLES[id],
    runsIn: id === 'who' ? CLI : id === 'machine' ? (machineKind === 'hub-only' ? 'RUNS ON EACH T3 MACHINE' : CLI) : PAGE,
    tag: tagsById.get(id) ?? 'WAITING',
    state: stateOf[id],
  }))

  const count = (pred: (t: StepTag) => boolean): number => sections.filter((s) => pred(s.tag)).length
  const done = count((t) => t === 'DONE')
  const status = { done, todo: count((t) => t === 'TO DO' || t === 'YOUR MOVE' || t === 'LISTING'), blocked: count((t) => t === 'BLOCKED'), waiting: count((t) => t === 'WAITING'), ready: missing.length === 0 }
  const detail = (d: Detection | null): { summary: string | null; reason: string | null } => ({ summary: d?.status === 'done' ? d.summary : null, reason: d?.status === 'blocked' ? d.reason : null })

  return {
    sections,
    who,
    machine: { kind: machineKind, hubName, rows },
    limits: { preset: presetOf(input.limits.values), values: input.limits.values, defaults, hubName },
    models: {
      kind: modelsKind,
      rows: modelRows,
      threshold: input.models.threshold,
      hubName,
      claudeProvider: modelRows[0]?.cells.claude.instanceId ?? '',
      openrouterProvider: modelRows[0]?.cells.openrouter.instanceId ?? '',
    },
    repos: { kind: reposKind, all: hub.repos.map((r) => r.repo), candidates: gapOf(reposDetection, 'repos')?.candidates.map((c) => c.repo) ?? [], ...detail(reposDetection) },
    repoSetup: { kind: setupTag === 'DONE' ? 'done' : setupTag === 'BLOCKED' ? 'blocked' : setupTag === 'WAITING' ? 'waiting' : 'rows', rows: gapOf(setupDetection, 'repo-setup')?.rows ?? [], ...detail(setupDetection) },
    events: { kind: eventsKind, repos: eventRepos, live, total: eventRepos.length, ...detail(eventsDetection), polling: hub.githubApp ? { via: 'app' } : { via: 'gh', login: hub.github.ok ? hub.github.login : null, problem: hub.github.ok ? null : hub.github.problem } },
    firstView: { kind: firstViewKind, missing },
    status,
    bar: sections.map((s) => (s.tag === 'DONE' ? 'done' : s.tag === 'BLOCKED' || s.tag === 'WAITING' ? 'off' : 'todo')),
  }
}

/** The status line's text after its lead word. */
export function statusText(status: SetupV2Model['status']): string {
  if (status.ready) return `${status.done} of ${STEPS_TOTAL} steps done · open Needs me to start`
  return `${status.done} of ${STEPS_TOTAL} steps done · ${status.todo} to do · ${status.blocked} blocked · ${status.waiting} waiting`
}
