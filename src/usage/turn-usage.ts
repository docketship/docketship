// docketship#5026: the agent's read of T3's per-turn token counts, as the `threadUsage` sample. T3 stores `turnTokenUsage` on every completed provider turn of a Claude thread
// (`orchestration_v2_projection_provider_turns`); Anthropic's own usage reading is a percent per account and names no session, so this is where per-thread usage comes from.
import type { ThreadUsageSample } from '@docketship/contracts'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
/** Days of history the first sample reads, as long as the reserve's window (`OWNER_WINDOW_DAYS`) plus the extra day the store keeps. */
const FIRST_READ_DAYS = 15
/** Each sample re-reads this much before its newest turn, so a turn the hub missed arrives again; the hub keys turns by id. */
const OVERLAP_MS = HOUR_MS
/** The most turns one sample carries; the query's limit. A full sample means more turns wait. */
export const TURNS_PER_SAMPLE = 1000
/** A cache read counts this much of an uncached input token. */
const CACHE_READ_WEIGHT = 0.1
/** Upper bounds for plausible per-turn `otherUsage` (guards against T3's pre-2026-12-05 cumulative process-counter bug where `otherUsage` emitted billions of tokens on every turn). */
const MAX_OTHER_INPUT_PER_TURN = 50_000_000
const MAX_OTHER_OUTPUT_PER_TURN = 1_000_000

/** One row of `queryTurnUsageSince`. */
export interface TurnUsageRow {
  id: unknown
  thread_id: unknown
  instance_id: unknown
  completed_at: unknown
  input_tokens: unknown
  cached_tokens: unknown
  cache_creation_tokens: unknown
  output_tokens: unknown
  other_input_tokens: unknown
  other_output_tokens: unknown
  has_subagents?: unknown
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)

/**
 * A turn's weighted tokens: uncached input, cache writes and output count once, a cache read counts a tenth, and valid subagent usage (`otherUsage`, only when `hasSubagents` is
 * not explicitly false and within plausible single-turn bounds) weights input at `CACHE_READ_WEIGHT` (since `otherUsage.inputTokens` includes cached reads) and output once.
 * T3's `inputTokens` includes the cached reads and the cache writes, so the uncached share is what is left of it.
 */
export function weightedTokens(
  row: Pick<TurnUsageRow, 'input_tokens' | 'cached_tokens' | 'cache_creation_tokens' | 'output_tokens' | 'other_input_tokens' | 'other_output_tokens' | 'has_subagents'>,
): number {
  const cached = num(row.cached_tokens)
  const creation = num(row.cache_creation_tokens)
  const uncached = Math.max(0, num(row.input_tokens) - cached - creation)
  const noSubagents = row.has_subagents === false || row.has_subagents === 0
  const otherIn = num(row.other_input_tokens)
  const otherOut = num(row.other_output_tokens)
  const other = noSubagents || otherIn > MAX_OTHER_INPUT_PER_TURN || otherOut > MAX_OTHER_OUTPUT_PER_TURN ? 0 : otherIn * CACHE_READ_WEIGHT + otherOut
  return uncached + creation + cached * CACHE_READ_WEIGHT + num(row.output_tokens) + other
}

interface ThreadUsageSampler {
  /** The next sample, or undefined when no turn completed after the watermark. `more` is true when the sample is full and further turns wait. */
  next(): { sample: ThreadUsageSample; more: boolean } | undefined
}

/** Reads turns through `read(sinceIso)`; the first read starts 15 days back, each later one an hour before the newest turn it has sent. */
export function createThreadUsageSampler(deps: { read: (sinceIso: string) => readonly TurnUsageRow[]; now: () => Date; machineId: string }): ThreadUsageSampler {
  let newest: number | null = null
  return {
    next() {
      const now = deps.now()
      const since = newest === null ? now.getTime() - FIRST_READ_DAYS * DAY_MS : newest - OVERLAP_MS
      const rows = deps.read(new Date(since).toISOString())
      const turns = rows.flatMap((row) => {
        const at = typeof row.completed_at === 'string' ? Date.parse(row.completed_at) : NaN
        if (typeof row.id !== 'string' || typeof row.thread_id !== 'string' || typeof row.instance_id !== 'string' || Number.isNaN(at)) return []
        return [{ id: row.id, threadId: row.thread_id, instanceId: row.instance_id, at: new Date(at).toISOString(), tokens: weightedTokens(row) }]
      })
      const last = turns[turns.length - 1]
      if (last === undefined) return undefined
      newest = Date.parse(last.at)
      return { sample: { at: now.toISOString(), machineId: deps.machineId, turns }, more: rows.length >= TURNS_PER_SAMPLE }
    },
  }
}
