import { runCswapList } from '../adapters/cswap-list.js'
import { envFromFile } from './env-file.js'
import { cellOf, DEFAULT_THRESHOLD, tableFor } from './table.js'
import { categoryOf, kindOf } from './kind.js'
import { hubAccountsOf } from './hub-usage.js'
import type { StoredAccountUsage } from '../usage/store.js'
import { ANY_ACCOUNT, laneFrom, laneFromInstances, parseSwapList } from './lane.js'
import { LAUNCH_MAX_TOKENS, openRouterHasRoom, OUTPUT_USD_PER_MTOK, type LaneBlock, type OpenRouterKey } from './quota.js'
import { tierFromJev, tierFromTriage } from './tier.js'
import type { ProviderInstance } from '../config/config.js'
import type { Account, Kind, Lane, ModelSelectConfig, Selection, Tier } from './types.js'

import { errorMessage } from '../util/errors.js'
/** #891: characters of `claude-swap list` stdout a no-7d-line note carries. */
const STDOUT_NOTE_CHARS = 400

/** #2348: thrown when no claude-swap runner is configured; `swapAbsent` treats it like a missing binary. */
class SwapAbsentError extends Error {}

/** #2348: true for a run that failed because `claude-swap` (or `cswap`) is not installed, which is no fault: detection is optional. */
function swapAbsent(error: unknown): boolean {
  return error instanceof SwapAbsentError || /\bENOENT\b/.test(errorMessage(error))
}

export interface SelectDeps {
  env: Record<string, string | undefined>
  /** #873: the bridge's env file (`~/.config/docketship/env`); a key it holds fills one `env` lacks, so a regenerated launchd plist keeps `TYPESAFE_API_KEY`. */
  envFile?: string
  fetch: typeof fetch
  /** Runs `claude-swap list` and returns stdout; rejects when the command fails. #2348: absent, or rejecting with ENOENT, means claude-swap is not installed and the pick stays on the Claude lane with no note. */
  runSwap?(): Promise<string>
  /** #2348: the providers T3 reports; the default table follows them. Absent: the built-in table. */
  providers?(): readonly ProviderInstance[]
  /** The issue's title and body, with the labels a `kind:` override reads; rejects when GitHub cannot be read. */
  issueText(repo: string, number: number): Promise<{ title: string; body: string; labels?: readonly string[] }>
  config?: ModelSelectConfig
  /** #817: the lanes a quota error blocked, read on every pick. A pick never lands on a blocked lane while the other has room. */
  blockedLanes?(): Partial<Record<Lane, LaneBlock>>
  /** #817: reads the OpenRouter key's remaining credit (`GET /api/v1/key`); rejects when it cannot. A key that cannot be read has room. */
  openRouterKey?(): Promise<OpenRouterKey | null>
  /** #851: USD per million output tokens for a table cell's model, or null when OpenRouter does not list it; rejects when it cannot read the prices. */
  openRouterPrice?(model: string): Promise<number | null>
  /** #808: claude-swap account email (lower case) -> T3 instance id, derived from the provider cache. `config.accounts` overrides entries. */
  accountInstances?: Record<string, string>
  /** docketship#4943: the hub's stored usage readings. A current one (newer than an hour) for a Claude subscription decides the pick; with none, `runSwap` does. */
  hubUsage?(): readonly StoredAccountUsage[]
  /** docketship#4943: the clock `hubUsage` readings are aged against (epoch ms). Absent: no hub reading counts as current. */
  now?(): number
  /** docketship#4943: the machine doing the launch; an account read on it uses that machine's T3 instance. */
  machineId?: string
}

export interface SelectInput {
  repo: string
  number: number
  title: string
  /** The projected tier, when the caller knows it (a Fix thread). */
  tier?: Tier
  /** docketship#5100: the kind, when the caller knows it (a Fix thread is coding). Absent: the label, then the repo entry. */
  kind?: Kind
  /** A Run press on a quota-ended row: re-reads live usage, ignores the recorded quota block, and falls through to the OpenRouter lane whatever `overflow` says. */
  rerun?: true
}

/** Tier (Jev, else the Triage rule), kind (label, else the repo entry), then lane (claude-swap 7d usage), then the table cell. Never throws. */
export async function selectModel(deps: SelectDeps, input: SelectInput): Promise<Selection> {
  const notes: string[] = []
  let tier: Tier
  let tierSource: 'jev' | 'rule'
  let labels: readonly string[] | undefined
  if (input.tier !== undefined) {
    tier = input.tier
    tierSource = 'rule'
  } else {
    let issue: { title: string; body: string; labels?: readonly string[] } = { title: input.title, body: '' }
    try {
      issue = await deps.issueText(input.repo, input.number)
    } catch (error) {
      notes.push(`issue body unreadable: ${errorMessage(error)}`)
    }
    labels = issue.labels
    const apiKey = envFromFile(deps.env, deps.envFile).TYPESAFE_API_KEY
    if (apiKey !== undefined && apiKey !== '') {
      try {
        tier = await tierFromJev({ apiKey, fetch: deps.fetch }, issue)
        tierSource = 'jev'
      } catch (error) {
        notes.push(`jev failed: ${errorMessage(error)}`)
        tier = tierFromTriage(issue.body)
        tierSource = 'rule'
      }
    } else {
      notes.push(`jev skipped: TYPESAFE_API_KEY unset${deps.envFile === undefined ? '' : ` (neither the bridge environment nor ${deps.envFile} sets it)`}`)
      tier = tierFromTriage(issue.body)
      tierSource = 'rule'
    }
  }

  // docketship#5100: a Fix names its kind (coding); an autostart pick reads the label, then the repo's entry, then coding.
  const kind = input.kind ?? kindOf({ repo: input.repo, ...(labels === undefined ? {} : { labels }), ...(deps.config?.kinds === undefined ? {} : { kinds: deps.config.kinds }) })
  const category = categoryOf(tier, kind)

  const threshold = deps.config?.threshold ?? DEFAULT_THRESHOLD
  // #851: the key credit is read on every pick (alongside claude-swap), so the log line carries it whichever lane wins.
  const keyRead = deps.openRouterKey?.().then(
    (key) => ({ ok: true as const, key }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  // #835: a claude-swap read that fails leaves the usage unknown, which keeps the Claude lane like an unparseable list does.
  let lane: Selection['lane'] = 'claude'
  let percents: number[] = []
  let claudeInstance: string | undefined
  let instances = { ...deps.accountInstances, ...Object.fromEntries(Object.entries(deps.config?.accounts ?? {}).map(([email, id]) => [email.toLowerCase(), id])) }
  // docketship#4943: the hub's readings come from the T3 profiles; claude-swap's backup goes stale for a slot whose backup login died.
  const hub = deps.hubUsage === undefined || deps.now === undefined ? undefined : hubAccountsOf(deps.hubUsage(), deps.now(), deps.machineId)
  const usageSource: 'hub' | 'claude-swap' = hub === undefined ? 'claude-swap' : 'hub'
  if (hub !== undefined) instances = { ...instances, ...hub.instances }
  try {
    let stdout = ''
    let accounts: Account[]
    if (hub !== undefined) accounts = hub.accounts
    else {
      if (deps.runSwap === undefined) throw new SwapAbsentError()
      stdout = await deps.runSwap()
      accounts = parseSwapList(stdout)
    }
    const byInstance = Object.keys(instances).length === 0 ? undefined : laneFromInstances(accounts, hub === undefined ? instances : hub.instances, threshold)
    let choice: { lane: Lane; percents: number[]; note?: string } = byInstance ?? laneFrom(accounts, threshold)
    const read = choice.lane === 'openrouter' ? await keyRead : undefined
    if (read?.ok === true && read.key !== null) {
      // #817: the usage pick stays unless the key cannot afford one launch; #851: priced from the cell this pick would launch.
      const model = cellOf(tableFor(deps.config, deps.providers?.()), category, 'openrouter').model
      const usdPerMTok = await priceOf(deps, model, notes)
      if (!openRouterHasRoom(read.key, LAUNCH_MAX_TOKENS, usdPerMTok)) {
        const cost = ((LAUNCH_MAX_TOKENS * usdPerMTok) / 1_000_000).toFixed(2)
        const weekly = read.key.weekly
        const weeklyShort = weekly !== undefined && weekly.remainingUsd < (LAUNCH_MAX_TOKENS * usdPerMTok) / 1_000_000
        const credit = weeklyShort ? `the openrouter weekly allowance has $${weekly.remainingUsd.toFixed(2)} left of $${weekly.allowanceUsd.toFixed(2)}` : `the openrouter key credit $${read.key.limitRemaining?.toFixed(2)}`
        choice = { ...choice, lane: 'claude', note: `${credit} cannot afford one launch max_tokens ($${cost}: ${model} at $${usdPerMTok}/Mtok), so the claude lane stays` }
      }
    }
    lane = choice.lane
    percents = choice.percents
    if (byInstance !== undefined) {
      claudeInstance = byInstance.instanceId
      notes.push(...byInstance.notes)
    }
    if (choice.note !== undefined) notes.push(choice.note)
    // #891: 236 picks on 2026-10-26 logged "no 7d line" with no stdout to say why; the note now carries the start of it.
    if (notes.some((n) => /^claude-swap list had no|^claude-swap account .* has no 7d line/.test(n))) {
      notes.push(`claude-swap list stdout began: ${JSON.stringify(stdout.slice(0, STDOUT_NOTE_CHARS))}`)
    }
  } catch (error) {
    if (!swapAbsent(error)) notes.push(`claude-swap failed: ${errorMessage(error)}`)
  }
  const read = await keyRead
  if (read?.ok === false) notes.push(`openrouter key unreadable: ${errorMessage(read.error)}`)
  const openRouterCreditUsd = read?.ok === true && read.key !== null ? read.key.limitRemaining : undefined
  const openRouterWeekRemainingUsd = read?.ok === true ? read.key?.weekly?.remainingUsd : undefined

  // #817: a lane that just failed on a quota error stays out of the pick until its reset or a launch on it works.
  const blocked = input.rerun === true ? {} : (deps.blockedLanes?.() ?? {})
  const other: Lane = lane === 'claude' ? 'openrouter' : 'claude'
  // #1186: the OpenRouter lane is opt-in; with `overflow` unset, a pick stays on Claude whatever the usage or a quota block says.
  const overflow = deps.config?.overflow === true || input.rerun === true
  if (!overflow) {
    if (lane === 'openrouter' || blocked.claude !== undefined) {
      notes.push(`overflow is off, so the claude lane stays${blocked.claude === undefined ? '' : ` (a quota error blocks it until ${blocked.claude.until})`}; set modelSelect.overflow to use the openrouter lane`)
    }
    lane = 'claude'
  } else if (blocked[lane] !== undefined) {
    if (blocked[other] === undefined) {
      notes.push(`${lane} lane blocked by a quota error until ${blocked[lane]?.until}, so the ${other} lane`)
      lane = other
    } else {
      notes.push(`both lanes blocked by quota errors (${lane} until ${blocked[lane]?.until}, ${other} until ${blocked[other]?.until}), keeping the ${lane} lane`)
    }
  }

  const cell = cellOf(tableFor(deps.config, deps.providers?.()), category, lane)
  let modelSelection = cell
  if (cell.instanceId === ANY_ACCOUNT) {
    // An "Any Claude subscription" cell runs on the account with the most 7-day room; with no usage read, on the first mapped account.
    const fallback = Object.values(instances)[0]
    const instanceId = claudeInstance ?? fallback
    if (instanceId !== undefined) modelSelection = { ...cell, instanceId }
    if (claudeInstance === undefined) notes.push(fallback === undefined ? `${ANY_ACCOUNT} cell: the account map is empty (no claude-swap account maps to a T3 instance; set modelSelect.accounts)` : `${ANY_ACCOUNT} cell: no account usage read, so ${fallback}`)
  } else if (lane === 'claude' && claudeInstance !== undefined && Object.values(instances).includes(cell.instanceId)) {
    // Only a cell that already names a Claude account's instance moves; an OpenRouter or opencode cell keeps its instance.
    modelSelection = { ...cell, instanceId: claudeInstance }
  }
  return { modelSelection, tier, kind, tierSource, lane, percents, usageSource, notes, ...(openRouterCreditUsd === undefined ? {} : { openRouterCreditUsd }), ...(openRouterWeekRemainingUsd === undefined ? {} : { openRouterWeekRemainingUsd }) }
}

/** #851: USD per million output tokens for `model`, else the fixed `OUTPUT_USD_PER_MTOK` with a note saying why. */
async function priceOf(deps: SelectDeps, model: string, notes: string[]): Promise<number> {
  if (deps.openRouterPrice === undefined) return OUTPUT_USD_PER_MTOK
  try {
    const price = await deps.openRouterPrice(model)
    if (price !== null) return price
    notes.push(`no openrouter price for ${model}, priced at $${OUTPUT_USD_PER_MTOK}/Mtok`)
  } catch (error) {
    notes.push(`openrouter prices unreadable (${errorMessage(error)}), priced at $${OUTPUT_USD_PER_MTOK}/Mtok`)
  }
  return OUTPUT_USD_PER_MTOK
}

/** The `model-select` log line Start and a follow-up print for one pick. */
export function selectionLine(id: string, s: Selection): string {
  const credit = s.openRouterCreditUsd === undefined ? '' : ` openrouter_credit=${s.openRouterCreditUsd === null ? 'unlimited' : s.openRouterCreditUsd.toFixed(2)}`
  const week = s.openRouterWeekRemainingUsd === undefined ? '' : ` openrouter_week_remaining=${s.openRouterWeekRemainingUsd.toFixed(2)}`
  return `model-select ${id}: tier=${s.tier} kind=${s.kind} source=${s.tierSource} lane=${s.lane} percents=${s.percents.join(',') || 'none'} usage_source=${s.usageSource ?? 'claude-swap'} model=${s.modelSelection.model} instance=${s.modelSelection.instanceId}${credit}${week}${s.notes.length === 0 ? '' : ` notes=${s.notes.join('; ')}`}`
}

/** The production runner (`runCswapList` blocks a token refresh, #3654). The test harness's env port rejects programs, so no test reaches the real binary. */
export async function realSwapList(): Promise<string> {
  return runCswapList()
}
