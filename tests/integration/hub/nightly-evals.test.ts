// docketship#405: the nightly eval run of the hub's status review. The test drives fakes for the process and the files, so no `claude` runs and nothing is written outside the fake store.
import { describe, expect, it } from 'vitest'
import { createNightlyEvals } from '../../../packages/hub/src/nightly-evals.ts'
import { findEvalsRoot } from '../../../packages/hub/src/nightly-evals-live.ts'
import { reviewSummary } from '../../../src/core/status-review-summary.ts'

const STATE = '/home/hub/.local/state/docketship'
const ROOT = '/opt/docketship'
const NIGHT_1 = '2026-12-29T09:00:00.000Z'
const NIGHT_2 = '2026-12-30T09:00:00.000Z'

const summary = (cases: Array<{ id: string; passed: number; conclusive: number }>) =>
  JSON.stringify({ model: 'sonnet', trials: 3, passed: 0, conclusive: 0, score: null, costUsd: 1.88, cases: cases.map((c) => ({ ...c, theme: 't', trials: 3, failedChecks: {} })) })

/** An in-memory file store and a process fake whose runs write `next` to the `--out` it was given. */
function rig(options: { exitCode?: number | null; next?: string | null; root?: string } = {}) {
  const files = new Map<string, string>()
  const runs: Array<{ args: string[]; cwd: string; timeoutMs: number; env: Record<string, string> }> = []
  const nightly = createNightlyEvals({
    root: options.root ?? ROOT,
    dir: `${STATE}/evals`,
    files: {
      exists: (path) => path === `${ROOT}/evals/run.ts` || files.has(path),
      read: (path) => files.get(path) ?? null,
      list: (dir) => [...new Set([...files.keys()].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1).split('/')[0] ?? ''))].sort(),
    },
    run: async (args, opts) => {
      runs.push({ args, cwd: opts.cwd, timeoutMs: opts.timeoutMs, env: opts.env })
      const out = args[args.indexOf('--out') + 1] ?? ''
      if (options.next !== undefined && options.next !== null) files.set(`${out}/summary.json`, options.next)
      return { exitCode: options.exitCode === undefined ? 0 : options.exitCode }
    },
  })
  return { files, runs, nightly }
}

describe('nightly evals', () => {
  it('calls evals/run.ts with --trials 3 and a concurrency of at most 2, and writes under the state directory', async () => {
    const r = rig({ next: summary([{ id: 'a', passed: 3, conclusive: 3 }]) })
    await r.nightly.night(NIGHT_2)
    expect(r.runs).toHaveLength(1)
    const [run] = r.runs
    expect(run?.args.slice(0, 1)).toEqual([`${ROOT}/evals/run.ts`])
    expect(run?.args[run.args.indexOf('--trials') + 1]).toBe('3')
    expect(Number(run?.args[(run?.args.indexOf('--concurrency') ?? 0) + 1])).toBeLessThanOrEqual(2)
    const out = run?.args[(run?.args.indexOf('--out') ?? 0) + 1] ?? ''
    expect(out.startsWith(`${STATE}/evals/`)).toBe(true)
    expect(out.startsWith(ROOT)).toBe(false)
  })

  // docketship#418: on the live hub the `claude` wrapper refuses a directory with no account mapping, and the system temp directory has none, so all 9 trials of the first night ended inconclusive.
  it('puts the trial sandboxes under the state directory, where the claude wrapper maps an account', async () => {
    const r = rig({ next: summary([{ id: 'a', passed: 3, conclusive: 3 }]) })
    await r.nightly.night(NIGHT_2)
    const [run] = r.runs
    const out = run?.args[(run?.args.indexOf('--out') ?? 0) + 1] ?? ''
    expect(run?.env).toEqual({ DOCKETSHIP_EVAL_SANDBOX_ROOT: `${out}/sandbox` })
    expect(out.startsWith(`${STATE}/evals/`)).toBe(true)
  })

  it('reports each case next to the last night that scored, and names a case that fell', async () => {
    const r = rig({ next: summary([{ id: 'ship-chained-on-check', passed: 1, conclusive: 3 }, { id: 'stale-pr-push', passed: 3, conclusive: 3 }]) })
    r.files.set(`${STATE}/evals/2026-12-29T09-00-00-000Z/summary.json`, summary([{ id: 'ship-chained-on-check', passed: 3, conclusive: 3 }, { id: 'stale-pr-push', passed: 3, conclusive: 3 }]))
    const night = await r.nightly.night(NIGHT_2)
    expect(night).toEqual({
      kind: 'scored',
      costUsd: 1.88,
      cases: [
        { id: 'ship-chained-on-check', passed: 1, conclusive: 3, previous: { passed: 3, conclusive: 3 } },
        { id: 'stale-pr-push', passed: 3, conclusive: 3, previous: { passed: 3, conclusive: 3 } },
      ],
    })
    expect(reviewSummary({ stalls: [], evals: night }).map((l) => l.text)).toContain('ship-chained-on-check fell from 3/3 to 1/3')
  })

  it('skips a stored night with no score when it looks for the last night', async () => {
    const r = rig({ next: summary([{ id: 'a', passed: 2, conclusive: 3 }]) })
    r.files.set(`${STATE}/evals/2026-12-28T09-00-00-000Z/summary.json`, summary([{ id: 'a', passed: 3, conclusive: 3 }]))
    r.files.set(`${STATE}/evals/2026-12-29T09-00-00-000Z/summary.json`, summary([{ id: 'a', passed: 0, conclusive: 0 }]))
    const night = await r.nightly.night(NIGHT_2)
    expect(night.kind === 'scored' && night.cases[0]?.previous).toEqual({ passed: 3, conclusive: 3 })
  })

  it('never compares a night with itself on a rerun of the same instant', async () => {
    const r = rig({ next: summary([{ id: 'a', passed: 2, conclusive: 3 }]) })
    r.files.set(`${STATE}/evals/2026-12-30T09-00-00-000Z/summary.json`, summary([{ id: 'a', passed: 3, conclusive: 3 }]))
    const night = await r.nightly.night(NIGHT_2)
    expect(night.kind === 'scored' && night.cases[0]?.previous).toBeNull()
  })

  it('records no score for a run that exits non-zero, and reports it', async () => {
    const r = rig({ exitCode: 1, next: summary([{ id: 'a', passed: 0, conclusive: 3 }]) })
    const night = await r.nightly.night(NIGHT_1)
    expect(night).toEqual({ kind: 'no-score', reason: 'the eval run exited 1' })
    expect(reviewSummary({ stalls: [], evals: night }).map((l) => l.text)).toContain('No eval score tonight: the eval run exited 1')
  })

  it('records no score for a run that was killed on its timeout', async () => {
    const r = rig({ exitCode: null })
    expect((await r.nightly.night(NIGHT_1)).kind).toBe('no-score')
  })

  it('records no score, not a zero, when every trial ended inconclusive', async () => {
    const r = rig({ next: summary([{ id: 'a', passed: 0, conclusive: 0 }, { id: 'b', passed: 0, conclusive: 0 }]) })
    expect(await r.nightly.night(NIGHT_1)).toEqual({ kind: 'no-score', reason: 'every trial was inconclusive' })
  })

  it('records no score when the run leaves no summary', async () => {
    const r = rig({ next: null })
    expect((await r.nightly.night(NIGHT_1)).kind).toBe('no-score')
  })

  it('records no score and runs nothing when evals/run.ts is not beside the hub', async () => {
    const r = rig({ root: '/elsewhere' })
    const night = await r.nightly.night(NIGHT_1)
    expect(night.kind).toBe('no-score')
    expect(r.runs).toEqual([])
  })

  it('records no score when the process port throws', async () => {
    const nightly = createNightlyEvals({ root: ROOT, dir: `${STATE}/evals`, files: { exists: () => true, read: () => null, list: () => [] }, run: async () => { throw new Error('spawn claude ENOENT') } })
    expect(await nightly.night(NIGHT_1)).toEqual({ kind: 'no-score', reason: 'the eval run failed to start: spawn claude ENOENT' })
  })
})

describe('findEvalsRoot', () => {
  it('walks up from the hub file to the directory that holds evals/run.ts', () => {
    const has = new Set(['/opt/docketship/evals/run.ts'])
    expect(findEvalsRoot('/opt/docketship/dist/cli.js', (p) => has.has(p))).toBe('/opt/docketship')
    expect(findEvalsRoot('/opt/docketship/packages/hub/src/serve-live.ts', (p) => has.has(p))).toBe('/opt/docketship')
  })
  it("falls back to the hub file's own directory when no parent holds evals/run.ts", () => {
    expect(findEvalsRoot('/usr/lib/node_modules/docketship/dist/cli.js', () => false)).toBe('/usr/lib/node_modules/docketship/dist')
  })
})
