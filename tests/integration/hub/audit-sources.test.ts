// docketship#408 (reqts/audit-scores.md, "Scores"): the nightly review writes the four scores whose source is beyond GitHub: cloud-cost, tool-wait, eval-pass and slop-matches.
// A real in-memory hub store; fake billing, transcript, eval and slop ports. No test spawns `aws`, `rg`, `knip` or reads a real transcript directory.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import type { EvalNightReport } from '../../../src/core/eval-scores.ts'
import { measureSourcedScores, type CloudBilling, type SlopSource, type SourcedRepo, type TranscriptFile, type TranscriptSource } from '../../../packages/hub/src/audit-sources.ts'

const NOW = Date.parse('2026-12-30T09:00:00Z')
const TODAY = '2026-12-30'
const DIR = '/work/app'
const APP: SourcedRepo = { repo: 'acme/app', dir: DIR }

const stores: HubStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

/** One transcript line of a tool call (`use`) or its answer (`result`) at `at`, in the shape Claude Code writes. */
const use = (id: string, name: string, at: string, cwd = DIR): string => JSON.stringify({ type: 'assistant', timestamp: at, cwd, message: { content: [{ type: 'tool_use', id, name }] } })
const result = (id: string, at: string, cwd = DIR): string => JSON.stringify({ type: 'user', timestamp: at, cwd, message: { content: [{ type: 'tool_result', tool_use_id: id }] } })
const text = (...lines: string[]): string => lines.map((line) => `${line}\n`).join('')

/** A transcript directory in memory: each file's text, its mtime, and a log of every read. */
function fakeTranscripts(files: Record<string, { text: string; mtimeMs: number }>) {
  const reads: Array<{ path: string; from: number }> = []
  const source: TranscriptSource = {
    list: async () => Object.entries(files).map(([path, f]): TranscriptFile => ({ path, size: Buffer.byteLength(f.text), mtimeMs: f.mtimeMs })),
    read: async (path, from) => {
      reads.push({ path, from })
      return Buffer.from(files[path]?.text ?? '').subarray(from).toString('utf8')
    },
  }
  return { files, reads, source }
}

interface Options {
  repos?: SourcedRepo[]
  billing?: CloudBilling
  transcripts?: TranscriptSource
  evals?: EvalNightReport
  evalRepos?: string[]
  slop?: SlopSource
}

function setup(options: Options = {}) {
  const store = openHubStore({ path: ':memory:' })
  stores.push(store)
  const warnings: string[] = []
  const quiet = fakeTranscripts({})
  const measure = (over: Options = {}) => {
    const merged = { ...options, ...over }
    return measureSourcedScores({
      repos: merged.repos ?? [APP],
      billing: merged.billing ?? { monthToDateUsd: async () => 0 },
      transcripts: merged.transcripts ?? quiet.source,
      evals: merged.evals,
      evalRepos: merged.evalRepos ?? [],
      slop: merged.slop ?? { catalogMatches: async () => null, knipFindings: async () => null },
      store: store.scorecard,
      now: () => new Date(NOW),
      warn: (message) => warnings.push(message),
    })
  }
  const row = (metric: string, repo = APP.repo) => store.scorecard.audits({ sinceDay: TODAY, repo }).find((r) => r.metric === metric)
  return { store, measure, row, warnings }
}

describe('audit sources: cloud-cost', () => {
  it('writes the month-to-date dollars of a repo whose registry entry names a cloud profile, in whole cents', async () => {
    const asked: string[] = []
    const billing: CloudBilling = { monthToDateUsd: async (profile) => (asked.push(profile), 123.456) }
    const { measure, row } = setup({ repos: [{ ...APP, cloudProfile: 'acme-prod' }], billing })
    await measure()
    expect(asked).toEqual(['acme-prod'])
    expect(row('cloud-cost')).toEqual({ repo: 'acme/app', day: TODAY, metric: 'cloud-cost', hits: 0, total: 12346, sumMs: 0 })
  })

  it('writes no cloud-cost row for a repo whose entry names no profile, and never asks billing about it', async () => {
    const asked: string[] = []
    const billing: CloudBilling = { monthToDateUsd: async (profile) => (asked.push(profile), 5) }
    const { measure, row } = setup({ repos: [APP, { repo: 'acme/site', dir: '/work/site', cloudProfile: 'acme-site' }], billing })
    await measure()
    expect(asked).toEqual(['acme-site'])
    expect(row('cloud-cost')).toBeUndefined()
    expect(row('cloud-cost', 'acme/site')?.total).toBe(500)
  })

  it('writes a month-to-date of zero dollars as a zero, and a failed billing read as no row with a warning', async () => {
    const { measure, row, warnings } = setup({ repos: [{ ...APP, cloudProfile: 'acme-prod' }, { repo: 'acme/site', dir: '/work/site', cloudProfile: 'acme-site' }], billing: { monthToDateUsd: async (profile) => { if (profile === 'acme-site') throw new Error('ExpiredToken'); return 0 } } })
    const result = await measure()
    expect(row('cloud-cost')?.total).toBe(0)
    expect(row('cloud-cost', 'acme/site')).toBeUndefined()
    expect(result.failed).toEqual(['acme/site'])
    expect(warnings.join('\n')).toContain('ExpiredToken')
  })
})

describe('audit sources: tool-wait', () => {
  const recent = NOW - 3_600_000

  it('sums the wait of each finished tool call written since the last run, and a second run over unchanged files adds nothing', async () => {
    const t = fakeTranscripts({
      '/t/a.jsonl': { text: text(use('1', 'Bash', '2026-12-30T08:00:00Z'), result('1', '2026-12-30T08:00:30Z'), use('2', 'Read', '2026-12-30T08:01:00Z'), result('2', '2026-12-30T08:01:02Z')), mtimeMs: recent },
    })
    const { measure, row } = setup({ transcripts: t.source })
    await measure()
    expect(row('tool-wait')).toEqual({ repo: 'acme/app', day: TODAY, metric: 'tool-wait', hits: 0, total: 2, sumMs: 32_000 })
    const readsBefore = t.reads.length
    await measure()
    expect(row('tool-wait')).toEqual({ repo: 'acme/app', day: TODAY, metric: 'tool-wait', hits: 0, total: 2, sumMs: 32_000 })
    expect(t.reads.length).toBe(readsBefore)
  })

  it('adds only the lines appended since the last run, reading from where the last run stopped, and pairs a call opened in one run with its answer in the next', async () => {
    const first = text(use('1', 'Bash', '2026-12-30T08:00:00Z'), result('1', '2026-12-30T08:00:10Z'), use('2', 'Bash', '2026-12-30T08:01:00Z'))
    const t = fakeTranscripts({ '/t/a.jsonl': { text: first, mtimeMs: recent } })
    const { measure, row } = setup({ transcripts: t.source })
    await measure()
    expect(row('tool-wait')?.sumMs).toBe(10_000)
    const file = t.files['/t/a.jsonl']!
    file.text += text(result('2', '2026-12-30T08:01:45Z'), use('3', 'Bash', '2026-12-30T08:02:00Z'), result('3', '2026-12-30T08:02:05Z'))
    file.mtimeMs = recent + 1000
    await measure()
    expect(t.reads.at(-1)).toEqual({ path: '/t/a.jsonl', from: Buffer.byteLength(first) })
    expect(row('tool-wait')).toMatchObject({ total: 3, sumMs: 10_000 + 45_000 + 5_000 })
  })

  it('leaves a half-written last line for the next run', async () => {
    const whole = text(use('1', 'Bash', '2026-12-30T08:00:00Z'), result('1', '2026-12-30T08:00:10Z'))
    const half = result('2', '2026-12-30T08:01:00Z').slice(0, 30)
    const t = fakeTranscripts({ '/t/a.jsonl': { text: whole + text(use('2', 'Bash', '2026-12-30T08:00:50Z')) + half, mtimeMs: recent } })
    const { measure, row } = setup({ transcripts: t.source })
    await measure()
    expect(row('tool-wait')?.sumMs).toBe(10_000)
    t.files['/t/a.jsonl']!.text = whole + text(use('2', 'Bash', '2026-12-30T08:00:50Z'), result('2', '2026-12-30T08:01:00Z'))
    t.files['/t/a.jsonl']!.mtimeMs = recent + 1000
    await measure()
    expect(row('tool-wait')?.sumMs).toBe(20_000)
  })

  it('does not count a wait on a person or on a subagent as a tool wait', async () => {
    const t = fakeTranscripts({
      '/t/a.jsonl': { text: text(use('1', 'AskUserQuestion', '2026-12-30T01:00:00Z'), result('1', '2026-12-30T07:00:00Z'), use('2', 'Agent', '2026-12-30T07:00:00Z'), result('2', '2026-12-30T07:30:00Z'), use('3', 'Bash', '2026-12-30T07:30:00Z'), result('3', '2026-12-30T07:30:04Z')), mtimeMs: recent },
    })
    const { measure, row } = setup({ transcripts: t.source })
    await measure()
    expect(row('tool-wait')).toMatchObject({ total: 1, sumMs: 4000 })
  })

  it('credits each file to the registry repo whose checkout holds its working directory, worktrees included, and drops a file outside every checkout', async () => {
    const t = fakeTranscripts({
      '/t/a.jsonl': { text: text(use('1', 'Bash', '2026-12-30T08:00:00Z', `${DIR}/.worktrees/story-1`), result('1', '2026-12-30T08:00:10Z', `${DIR}/.worktrees/story-1`)), mtimeMs: recent },
      '/t/b.jsonl': { text: text(use('1', 'Bash', '2026-12-30T08:00:00Z', '/work/site'), result('1', '2026-12-30T08:00:20Z', '/work/site')), mtimeMs: recent },
      '/t/c.jsonl': { text: text(use('1', 'Bash', '2026-12-30T08:00:00Z', '/work/app-other'), result('1', '2026-12-30T08:01:00Z', '/work/app-other')), mtimeMs: recent },
      '/t/d.jsonl': { text: text(use('1', 'Bash', '2026-12-30T08:00:00Z', '/home/me/.t3/worktrees/site/t3-1'), result('1', '2026-12-30T08:00:05Z', '/home/me/.t3/worktrees/site/t3-1')), mtimeMs: recent },
    })
    const { measure, row } = setup({ transcripts: t.source, repos: [APP, { repo: 'acme/site', dir: '/work/site' }] })
    await measure()
    expect(row('tool-wait')?.sumMs).toBe(10_000)
    expect(row('tool-wait', 'acme/site')?.sumMs).toBe(25_000)
  })

  it('does not read a file older than 7 days that no earlier run saw', async () => {
    const t = fakeTranscripts({ '/t/old.jsonl': { text: text(use('1', 'Bash', '2026-12-01T08:00:00Z'), result('1', '2026-12-01T08:00:10Z')), mtimeMs: NOW - 8 * 86_400_000 } })
    const { measure, row } = setup({ transcripts: t.source })
    await measure()
    expect(t.reads).toEqual([])
    expect(row('tool-wait')).toBeUndefined()
  })

  it('writes no tool-wait row for a night that wrote no transcript line for the repo', async () => {
    const { measure, row } = setup()
    await measure()
    expect(row('tool-wait')).toBeUndefined()
  })

  it('adds a later run of the same day to the day row', async () => {
    const t = fakeTranscripts({ '/t/a.jsonl': { text: text(use('1', 'Bash', '2026-12-30T08:00:00Z'), result('1', '2026-12-30T08:00:10Z')), mtimeMs: recent } })
    const { measure, row } = setup({ transcripts: t.source })
    await measure()
    t.files['/t/b.jsonl'] = { text: text(use('1', 'Bash', '2026-12-30T08:10:00Z'), result('1', '2026-12-30T08:10:05Z')), mtimeMs: recent }
    await measure()
    expect(row('tool-wait')).toMatchObject({ total: 2, sumMs: 15_000 })
  })
})

describe('audit sources: eval-pass', () => {
  const scored: EvalNightReport = {
    kind: 'scored',
    costUsd: 1.9,
    cases: [
      { id: 'a', passed: 3, conclusive: 3, previous: null },
      { id: 'b', passed: 1, conclusive: 2, previous: null },
      { id: 'c', passed: 0, conclusive: 0, previous: null },
    ],
  }

  it('writes the passed trials of the night’s eval summary over its conclusive trials, for the repo that holds evals/', async () => {
    const { measure, row } = setup({ evals: scored, evalRepos: ['acme/app'], repos: [APP, { repo: 'acme/site', dir: '/work/site' }] })
    await measure()
    expect(row('eval-pass')).toEqual({ repo: 'acme/app', day: TODAY, metric: 'eval-pass', hits: 4, total: 5, sumMs: 0 })
    expect(row('eval-pass', 'acme/site')).toBeUndefined()
  })

  it('writes no row for a night with no score, and none when the review ran no evals', async () => {
    const noScore = setup({ evals: { kind: 'no-score', reason: 'the eval run exited 1' }, evalRepos: ['acme/app'] })
    await noScore.measure()
    expect(noScore.row('eval-pass')).toBeUndefined()
    const absent = setup({ evalRepos: ['acme/app'] })
    await absent.measure()
    expect(absent.row('eval-pass')).toBeUndefined()
  })
})

describe('audit sources: slop-matches', () => {
  it('writes the catalog matches plus the knip findings counted in the repo checkout', async () => {
    const asked: string[] = []
    const slop: SlopSource = { catalogMatches: async (dir) => (asked.push(dir), 12), knipFindings: async () => 5 }
    const { measure, row } = setup({ slop })
    await measure()
    expect(asked).toEqual([DIR])
    expect(row('slop-matches')).toEqual({ repo: 'acme/app', day: TODAY, metric: 'slop-matches', hits: 0, total: 17, sumMs: 0 })
  })

  it('counts the catalog alone for a checkout with no knip, and writes a zero when nothing matches', async () => {
    const { measure, row } = setup({ slop: { catalogMatches: async () => 0, knipFindings: async () => null } })
    await measure()
    expect(row('slop-matches')?.total).toBe(0)
  })

  it('writes no row for a repo with no checkout on this machine, and none when the scan fails, naming that repo', async () => {
    const slop: SlopSource = { catalogMatches: async (dir) => { if (dir === '/work/site') throw new Error('rg: not found'); return 3 }, knipFindings: async () => null }
    const { measure, row, warnings } = setup({ slop, repos: [APP, { repo: 'acme/site', dir: '/work/site' }, { repo: 'acme/remote' }] })
    const result = await measure()
    expect(row('slop-matches')?.total).toBe(3)
    expect(row('slop-matches', 'acme/site')).toBeUndefined()
    expect(row('slop-matches', 'acme/remote')).toBeUndefined()
    expect(result.failed).toEqual(['acme/site'])
    expect(warnings.join('\n')).toContain('rg: not found')
  })

  it('writes no row when the catalog scan finds no checkout to read', async () => {
    const { measure, row } = setup({ slop: { catalogMatches: async () => null, knipFindings: async () => 4 } })
    await measure()
    expect(row('slop-matches')).toBeUndefined()
  })
})
