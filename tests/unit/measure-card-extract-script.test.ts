// docketship#263: scripts/measure-card-extract.ts. A run without `--run` sends nothing; a run with `--run` needs the four rates and writes the report the owner reads.
import { describe, expect, it } from 'vitest'
import { measureCardExtract, writeReportFile, type MeasureIo } from '../../scripts/measure-card-extract.ts'
import { OWNER_WAIT } from '../../src/core/model.ts'
import { buildRow } from '../fixtures/cards/shapes.ts'

function rowEnded(text: string, endedAt: string, slug: string): unknown {
  const thread = { threadId: `dk.abc.${slug}` }
  const ending = { kind: 'waiting-on', pr: null, text, wait: { kind: OWNER_WAIT } }
  const state = { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'ended', thread, draining: false, ending, endedAt } } as never
  return buildRow({ slug, state } as never, 3)
}

const ROWS = JSON.stringify({ data: [
  rowEnded('Should the client retry three times or five times before it gives up?', '2026-12-12T10:00:00Z', 'a'),
  rowEnded('Should the weekly digest mail go out at six or at nine?', '2026-12-11T10:00:00Z', 'b'),
] })
const RATES = ['--input-rate', '1', '--output-rate', '5', '--cache-read-rate', '0.1', '--cache-write-rate', '1.25']

function harness(extra: Partial<MeasureIo> = {}) {
  const out: string[] = []
  const err: string[] = []
  const written = new Map<string, string>()
  const calls: unknown[] = []
  const io: MeasureIo = {
    readFile: async () => ROWS,
    writeFile: async (path, text) => { written.set(path, text) },
    call: async (body) => { calls.push(body); return { usage: { input_tokens: 900, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
    now: () => 0,
    today: () => '2026-12-16',
    hasKey: () => true,
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    ...extra,
  }
  return { io, out, err, written, calls }
}

describe('measureCardExtract', () => {
  it('without --run counts the targets, estimates the input and makes no call', async () => {
    const h = harness()
    const code = await measureCardExtract(['--rows', 'rows.json'], h.io)
    expect(code).toBe(0)
    expect(h.calls).toHaveLength(0)
    expect(h.written.size).toBe(0)
    expect(h.out.join('')).toContain('2 ended threads reach card-extract')
    expect(h.out.join('')).toContain('no API call made')
  })

  it('with --run and no rates exits 2 and sends nothing', async () => {
    const h = harness()
    const code = await measureCardExtract(['--rows', 'rows.json', '--run'], h.io)
    expect(code).toBe(2)
    expect(h.calls).toHaveLength(0)
    expect(h.err.join('')).toContain('--input-rate')
  })

  it('with --run and no ANTHROPIC_API_KEY exits 2 and sends nothing', async () => {
    const h = harness({ hasKey: () => false })
    const code = await measureCardExtract(['--rows', 'rows.json', '--run', ...RATES], h.io)
    expect(code).toBe(2)
    expect(h.calls).toHaveLength(0)
    expect(h.err.join('')).toContain('ANTHROPIC_API_KEY')
  })

  it('with --run and the rates calls once per distinct ask and writes the report under docs/analysis/', async () => {
    const h = harness()
    const code = await measureCardExtract(['--rows', 'rows.json', '--run', ...RATES], h.io)
    expect(code).toBe(0)
    expect(h.calls).toHaveLength(2)
    const [path, text] = [...h.written.entries()][0]!
    expect(path).toBe('docs/analysis/haiku-card-extract-2026-12-16.md')
    expect(text).toContain('Prompt-cache hit rate')
    expect(text).toContain('waiting-on')
  })

  it('--limit caps the targets', async () => {
    const h = harness()
    await measureCardExtract(['--rows', 'rows.json', '--run', '--limit', '1', ...RATES], h.io)
    expect(h.calls).toHaveLength(1)
  })
})

describe('writeReportFile', () => {
  it('creates the missing docs/analysis directory before it writes the report', async () => {
    const { mkdtemp, readFile: read, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'measure-263-'))
    try {
      const path = join(dir, 'docs', 'analysis', 'haiku-card-extract-2026-12-19.md')
      await writeReportFile(path, 'report text')
      expect(await read(path, 'utf8')).toBe('report text')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
