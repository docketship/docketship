// docketship#263: the measurement of the Haiku card-extract fallback on the newest ended threads. Pure: it picks the targets, sums the usage of each reply and renders the report. It makes no call.
import { describe, expect, it } from 'vitest'
import { measureTargets, pickEndedTargets, renderMeasureReport, summarizeSamples, type MeasureSample, type Rates } from '../../../src/core/card-extract-measure.ts'
import { OWNER_WAIT } from '../../../src/core/model.ts'
import { buildRow } from '../../fixtures/cards/shapes.ts'

const RATES: Rates = { inputPerMTok: 1, outputPerMTok: 5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25 }

/** A needs-you row whose thread ended waiting on the owner with `text`, at `endedAt`. */
function rowEnded(text: string, endedAt: string | undefined, slug = 'measure'): never {
  const thread = { threadId: 'dk.abc.1' }
  const ending = { kind: 'waiting-on', pr: null, text, wait: { kind: OWNER_WAIT } }
  const state = { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'ended', thread, draining: false, ending, ...(endedAt === undefined ? {} : { endedAt }) } } as never
  return buildRow({ slug, state } as never, 3) as never
}

const usage = (input: number, output: number, read = 0, write = 0) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write })

describe('pickEndedTargets', () => {
  it('takes the newest ended threads that reach card-extract, newest first, at most `limit`', () => {
    const rows = [
      rowEnded('Should the client retry three times or five times before it gives up?', '2026-12-10T10:00:00Z'),
      rowEnded('Should the report cache last one hour or one day?', '2026-12-12T10:00:00Z'),
      rowEnded('Should the weekly digest mail go out at six or at nine?', '2026-12-11T10:00:00Z'),
    ]
    const picked = pickEndedTargets(rows, 2)
    expect(picked.map((p) => p.endedAt)).toEqual(['2026-12-12T10:00:00Z', '2026-12-11T10:00:00Z'])
    expect(picked[0]!.ending).toBe('waiting-on')
  })

  it('skips a row that has no unstructured ask to extract', () => {
    const state = { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'ended', thread: { threadId: 'dk.abc.2' }, draining: false, ending: { kind: 'claims-done' } } } as never
    const picked = pickEndedTargets([buildRow({ slug: 'plain', state } as never, 4) as never], 50)
    expect(picked).toEqual([])
  })
})

describe('summarizeSamples', () => {
  const samples: MeasureSample[] = [
    { key: 'a', ending: 'waiting-on', latencyMs: 400, usage: usage(1000, 200, 0, 0), ok: true },
    { key: 'b', ending: 'waiting-on', latencyMs: 800, usage: usage(500, 100, 500, 0), ok: true },
    { key: 'c', ending: 'question', latencyMs: 1200, usage: usage(1000, 300, 0, 0), ok: true },
    { key: 'd', ending: 'question', latencyMs: 0, usage: undefined, ok: false },
  ]

  it('gives latency percentiles and cost per ending, with the failed call counted but not costed', () => {
    const s = summarizeSamples(samples, RATES, { targets: 4, distinctKeys: 3 })
    const waiting = s.perEnding.find((e) => e.ending === 'waiting-on')!
    expect(waiting).toMatchObject({ calls: 2, failed: 0, p50Ms: 400, p95Ms: 800 })
    // a: 1000 in + 200 out = 0.001 + 0.001 = 0.002; b: 500 in + 100 out + 500 read = 0.0005 + 0.0005 + 0.00005 = 0.00105
    expect(waiting.totalUsd).toBeCloseTo(0.00305, 8)
    expect(waiting.meanUsd).toBeCloseTo(0.001525, 8)
    const question = s.perEnding.find((e) => e.ending === 'question')!
    expect(question).toMatchObject({ calls: 2, failed: 1 })
  })

  it('reports the API prompt-cache hit rate and the extractKey duplicate rate', () => {
    const s = summarizeSamples(samples, RATES, { targets: 4, distinctKeys: 3 })
    // cache read 500 of (input 2500 + read 500 + write 0) input-side tokens
    expect(s.promptCacheHitRate).toBeCloseTo(500 / 3000, 8)
    // 4 targets, 3 distinct keys: one share of four rides on an earlier extraction
    expect(s.keyDuplicateRate).toBeCloseTo(0.25, 8)
  })

  it('reports a hit rate of zero when no call carried input tokens', () => {
    const s = summarizeSamples([{ key: 'x', ending: 'e', latencyMs: 0, usage: undefined, ok: false }], RATES, { targets: 1, distinctKeys: 1 })
    expect(s.promptCacheHitRate).toBe(0)
  })
})

describe('measureTargets', () => {
  const picked = pickEndedTargets([
    rowEnded('Should the client retry three times or five times before it gives up?', '2026-12-12T10:00:00Z', 'one'),
    rowEnded('Should the weekly digest mail go out at six or at nine?', '2026-12-11T10:00:00Z', 'two'),
  ], 50)

  it('times each call with the injected clock and reads the usage off the reply', async () => {
    let t = 0
    const calls: string[] = []
    const samples = await measureTargets(picked, {
      call: async (body) => { calls.push(body.model); t += 250; return { stop_reason: 'end_turn', content: [{ type: 'text', text: '{}' }], usage: usage(900, 80, 0, 0) } },
      now: () => t,
    })
    expect(calls).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5'])
    expect(samples.map((s) => s.latencyMs)).toEqual([250, 250])
    expect(samples[0]!.usage).toEqual(usage(900, 80, 0, 0))
    expect(samples.every((s) => s.ok)).toBe(true)
  })

  it('records a thrown call as a failed sample with its message and keeps going', async () => {
    let n = 0
    const samples = await measureTargets(picked, { call: async () => { n += 1; if (n === 1) throw new Error('Claude answered 529 (InternalServerError)'); return { usage: usage(1, 1) } }, now: () => 0 })
    expect(samples.map((s) => s.ok)).toEqual([false, true])
    expect(samples[0]!.error).toBe('Claude answered 529 (InternalServerError)')
  })
})

describe('renderMeasureReport', () => {
  it('names latency, cost and cache hit rate per ending and lists the three legacy files to decide', () => {
    const samples: MeasureSample[] = [{ key: 'a', ending: 'waiting-on', latencyMs: 400, usage: usage(1000, 200), ok: true }]
    const md = renderMeasureReport(summarizeSamples(samples, RATES, { targets: 1, distinctKeys: 1 }), { date: '2026-12-16', rates: RATES })
    expect(md).toContain('waiting-on')
    expect(md).toContain('p50')
    expect(md).toContain('Prompt-cache hit rate')
    for (const file of ['legacy-owner-only.ts', 'legacy-ask-gate-patterns.ts', 'legacy-fix-note.ts']) expect(md).toContain(file)
    expect(md).not.toContain('—')
  })
})
