// docketship#263: the measurement of the Haiku card-extract fallback on the newest ended threads. It decides whether the three frozen legacy readers (legacy-owner-only.ts,
// legacy-ask-gate-patterns.ts, legacy-fix-note.ts) can go. This module picks the targets, times each call through an injected `call` and `now`, sums the usage of each reply and renders the
// report. It reads no file and holds no key: scripts/measure-card-extract.ts does the I/O.
import { extractKey, extractRequest, extractTargetOf, type CardExtractRequest, type ExtractTarget } from './card-extract.js'
import type { Row } from './model.js'

type Card = Pick<Row, 'key' | 'state' | 'title' | 'presentation'>

/** USD per million tokens, by the four kinds of token a Messages API reply counts. The caller supplies them from the current price list. */
export interface Rates {
  inputPerMTok: number
  outputPerMTok: number
  cacheReadPerMTok: number
  cacheWritePerMTok: number
}

/** The token counts of one reply (`message.usage`). */
interface Usage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

/** One ended thread whose ask reaches card-extract. */
export interface EndedTarget {
  card: string
  key: string
  /** The kind of ending the thread stopped on (`waiting-on`, `question`, ...). */
  ending: string
  endedAt: string
  target: ExtractTarget
}

export interface MeasureSample {
  /** The `extractKey` of the target. */
  key: string
  ending: string
  latencyMs: number
  usage: Usage | undefined
  ok: boolean
  error?: string
}

interface EndingSummary {
  ending: string
  calls: number
  failed: number
  p50Ms: number
  p95Ms: number
  totalUsd: number
  meanUsd: number
}

export interface MeasureSummary {
  targets: number
  distinctKeys: number
  calls: number
  failed: number
  perEnding: EndingSummary[]
  totalUsd: number
  /** `cache_read_input_tokens` over every input-side token (fresh input, cache read and cache write). 0 when no call carried input tokens. */
  promptCacheHitRate: number
  /** The share of targets that rides on an earlier target's extraction, since the hub keeps one extraction per `extractKey`. */
  keyDuplicateRate: number
}

/** The newest `limit` ended threads whose card the hub sends to Haiku, newest first. A row with no `endedAt` sorts last. */
export function pickEndedTargets(rows: readonly Card[], limit: number): EndedTarget[] {
  const picked: EndedTarget[] = []
  for (const row of rows) {
    const work = row.state.kind === 'busy' ? row.state.work : undefined
    if (work === undefined || work.kind !== 'ended') continue
    const target = extractTargetOf(row)
    if (target === undefined) continue
    picked.push({ card: row.key, key: extractKey(target), ending: work.ending.kind, endedAt: work.endedAt ?? '', target })
  }
  return picked.sort((a, b) => b.endedAt.localeCompare(a.endedAt)).slice(0, limit)
}

export interface MeasureDeps {
  call: (body: CardExtractRequest) => Promise<unknown>
  now: () => number
}

const usageOf = (message: unknown): Usage | undefined => {
  const u = (message as { usage?: Partial<Usage> } | null)?.usage
  if (u === undefined || typeof u.input_tokens !== 'number' || typeof u.output_tokens !== 'number') return undefined
  return { input_tokens: u.input_tokens, output_tokens: u.output_tokens, cache_read_input_tokens: u.cache_read_input_tokens ?? 0, cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0 }
}

/**
 * One call per distinct `extractKey`, one after another (a measured call never shares a connection's time with a second one). A thrown call is a failed sample with its message;
 * the run goes on. The request is the one the hub sends (`extractRequest`).
 */
export async function measureTargets(targets: readonly EndedTarget[], deps: MeasureDeps): Promise<MeasureSample[]> {
  const samples: MeasureSample[] = []
  const seen = new Set<string>()
  for (const t of targets) {
    if (seen.has(t.key)) continue
    seen.add(t.key)
    const started = deps.now()
    try {
      const message = await deps.call(extractRequest(t.target))
      samples.push({ key: t.key, ending: t.ending, latencyMs: deps.now() - started, usage: usageOf(message), ok: true })
    } catch (error) {
      samples.push({ key: t.key, ending: t.ending, latencyMs: deps.now() - started, usage: undefined, ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return samples
}

const costOf = (u: Usage, r: Rates): number => (u.input_tokens * r.inputPerMTok + u.output_tokens * r.outputPerMTok + u.cache_read_input_tokens * r.cacheReadPerMTok + u.cache_creation_input_tokens * r.cacheWritePerMTok) / 1_000_000

/** The nearest-rank percentile of a sorted list; 0 for an empty one. */
const percentile = (sorted: readonly number[], p: number): number => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!)

export function summarizeSamples(samples: readonly MeasureSample[], rates: Rates, counts: { targets: number; distinctKeys: number }): MeasureSummary {
  const endings = [...new Set(samples.map((s) => s.ending))].sort()
  const perEnding = endings.map((ending): EndingSummary => {
    const own = samples.filter((s) => s.ending === ending)
    const done = own.filter((s) => s.ok)
    const costs = done.flatMap((s) => (s.usage === undefined ? [] : [costOf(s.usage, rates)]))
    const totalUsd = costs.reduce((a, b) => a + b, 0)
    const times = done.map((s) => s.latencyMs).sort((a, b) => a - b)
    return { ending, calls: own.length, failed: own.length - done.length, p50Ms: percentile(times, 0.5), p95Ms: percentile(times, 0.95), totalUsd, meanUsd: costs.length === 0 ? 0 : totalUsd / costs.length }
  })
  const used = samples.flatMap((s) => (s.usage === undefined ? [] : [s.usage]))
  const read = used.reduce((a, u) => a + u.cache_read_input_tokens, 0)
  const inputSide = used.reduce((a, u) => a + u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens, 0)
  return {
    targets: counts.targets,
    distinctKeys: counts.distinctKeys,
    calls: samples.length,
    failed: samples.filter((s) => !s.ok).length,
    perEnding,
    totalUsd: perEnding.reduce((a, e) => a + e.totalUsd, 0),
    promptCacheHitRate: inputSide === 0 ? 0 : read / inputSide,
    keyDuplicateRate: counts.targets === 0 ? 0 : 1 - counts.distinctKeys / counts.targets,
  }
}

const usd = (n: number): string => `$${n.toFixed(5)}`
const pct = (n: number): string => `${(n * 100).toFixed(1)}%`

/** The Markdown report the owner reads before naming each legacy file keep or delete. */
export function renderMeasureReport(summary: MeasureSummary, meta: { date: string; rates: Rates }): string {
  const rows = summary.perEnding.map((e) => `| ${e.ending} | ${e.calls} | ${e.failed} | ${e.p50Ms} | ${e.p95Ms} | ${usd(e.totalUsd)} | ${usd(e.meanUsd)} |`)
  return [
    `# Haiku card-extract on ${summary.targets} ended threads (${meta.date})`,
    '',
    `The hub sends a needs-you card built from thread prose to Claude Haiku once. This run sent the newest ${summary.targets} such ended threads (${summary.distinctKeys} distinct asks) one after another and timed each call.`,
    '',
    '## Latency and cost per ending',
    '',
    '| Ending | Calls | Failed | p50 ms | p95 ms | Total cost | Mean cost per call |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    `Total cost: ${usd(summary.totalUsd)} across ${summary.calls} calls (${summary.failed} failed).`,
    `Rates (USD per million tokens): input ${meta.rates.inputPerMTok}, output ${meta.rates.outputPerMTok}, cache read ${meta.rates.cacheReadPerMTok}, cache write ${meta.rates.cacheWritePerMTok}.`,
    '',
    '## Cache hit rate',
    '',
    `- Prompt-cache hit rate: ${pct(summary.promptCacheHitRate)} of input-side tokens came from the API prompt cache.`,
    `- extractKey duplicate rate: ${pct(summary.keyDuplicateRate)} of the ${summary.targets} threads share an ask with an earlier one, so the hub's in-process cache serves them with no call.`,
    '',
    '## Decision for the owner',
    '',
    'Name each file keep or delete in the story issue. Each deletion is its own story.',
    '',
    '- `src/core/legacy-owner-only.ts`: keep or delete',
    '- `src/core/legacy-ask-gate-patterns.ts`: keep or delete',
    '- `src/core/legacy-fix-note.ts`: keep or delete',
    '',
  ].join('\n')
}
