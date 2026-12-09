// docketship#2760: `docketship design loop` keeps a change only when the panel's scores rise. No test opens a browser, spawns a model or touches the source tree: the renderer, the judge, the change command, the build and the guard are injected.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { designMain, type DesignIo } from '../../src/cli/commands/design-cli.ts'
import { PERSONAS, type Persona, type Verdict } from '../../src/core/design-judge.ts'
import type { Shot } from '../../src/core/design-scenes.ts'

const FIXTURES = join(import.meta.dirname, '../fixtures/design')
const region = { x: 0, y: 0, width: 1, height: 0.1 }

let out: string[]
let err: string[]
let dir: string
const io: DesignIo = { out: (line) => out.push(line), err: (line) => err.push(line) }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'design-loop-'))
  out = []
  err = []
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** A fake screen: `state` is its source, and the judge scores whatever `state` holds. `script[n]` is the state round n's change writes. */
function harness(opts: { start: number[]; script: Array<number[] | 'none' | 'change-fails' | 'guard-fails' | 'build-fails' | 'judge-fails'> }) {
  let state = opts.start
  let snapshot = state
  let round = 0
  let judgeFails = false
  const calls: string[] = []
  const briefs: string[] = []
  const judge = async (persona: Persona): Promise<Verdict> => {
    if (judgeFails) throw new Error('the judge command exited 1')
    return { score: state[PERSONAS.indexOf(persona)] ?? 1, findings: [{ region, note: `note for ${persona.id}` }] }
  }
  let pending: (typeof opts.script)[number] = 'none'
  const loop = {
    workspace: () => ({
      snapshot: async () => void (snapshot = state),
      changed: async () => state !== snapshot,
      restore: async () => {
        calls.push('restore')
        state = snapshot
      },
    }),
    change: async (brief: string) => {
      pending = opts.script[round] ?? 'none'
      round += 1
      briefs.push(brief)
      calls.push('change')
      if (pending === 'change-fails') throw new Error('claude exited 1')
      if (Array.isArray(pending)) state = pending
      else if (pending !== 'none') state = [9, 9, 9, 9, 9]
    },
    build: async () => {
      calls.push('build')
      if (pending === 'build-fails') throw new Error('tsup failed')
    },
    guard: async () => {
      calls.push('guard')
      if (pending === 'guard-fails') throw new Error('frame-page.test.tsx: 1 failed')
      if (pending === 'judge-fails') judgeFails = true
    },
  }
  const shots: string[] = []
  const render = {
    fixturesDir: FIXTURES,
    openRenderer: async () => ({
      shoot: async (shot: Shot) => {
        shots.push(shot.file)
        return new TextEncoder().encode(`png:${shot.file}`)
      },
      close: async () => {},
    }),
  }
  return { deps: { judge, render, loop }, calls, briefs, shots, state: () => state }
}

const run = (h: ReturnType<typeof harness>, extra: string[] = []) => designMain(['loop', 'frame', '--out', dir, ...extra], io, h.deps)
const record = () => JSON.parse(readFileSync(join(dir, 'loop.json'), 'utf8'))

describe('designMain loop', () => {
  it('keeps a change that raises the mean and stops once every persona is at 7', async () => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: [[7, 7, 7, 7, 7]] })
    expect(await run(h)).toBe(0)
    const r = record()
    expect(r.stop).toBe('bar')
    expect(r.bestRound).toBe(1)
    expect(r.best.mean).toBe(7)
    expect(r.rounds.map((x: { outcome: string }) => x.outcome)).toEqual(['baseline', 'kept'])
    expect(h.state()).toEqual([7, 7, 7, 7, 7])
    expect(h.calls).toEqual(['change', 'build', 'guard'])
  })

  it('renders the frame only, into one directory per round, and judges each', async () => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: [[7, 7, 7, 7, 7]] })
    await run(h)
    const round = ['frame-busy-live-1280x800.png', 'frame-busy-stale-1280x800.png', 'frame-empty-live-1280x800.png', 'frame-empty-stale-1280x800.png', 'frame-live-1280x800.png', 'frame-stale-1280x800.png']
    expect(h.shots).toEqual([...round, ...round])
    expect(readFileSync(join(dir, 'round-0', 'frame-live-1280x800.judge.json'), 'utf8')).toContain('"mean": 5')
    expect(readFileSync(join(dir, 'round-1', 'frame-stale-1280x800.judge.json'), 'utf8')).toContain('"mean": 7')
  })

  it('reverts a change that lowers the mean, then keeps a later one that raises it', async () => {
    const h = harness({ start: [6, 6, 6, 6, 6], script: [[5, 5, 5, 5, 5], [7, 7, 7, 7, 7]] })
    expect(await run(h)).toBe(0)
    const r = record()
    expect(r.rounds.map((x: { outcome: string }) => x.outcome)).toEqual(['baseline', 'reverted', 'kept'])
    expect(r.rounds[1].reason).toMatch(/did not rise/)
    expect(r.bestRound).toBe(2)
    expect(h.calls).toEqual(['change', 'build', 'guard', 'restore', 'change', 'build', 'guard'])
  })

  it('reverts a change that raises the mean while one persona falls by more than 1', async () => {
    const h = harness({ start: [6, 6, 6, 6, 6], script: [[4, 9, 9, 6, 6]] })
    await run(h, ['--rounds', '1'])
    const r = record()
    expect(r.rounds[1]).toMatchObject({ outcome: 'reverted' })
    expect(r.rounds[1].reason).toMatch(/james-phone/)
    expect(h.state()).toEqual([6, 6, 6, 6, 6])
  })

  it('stops after 5 rounds and reports the best round', async () => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: [[6, 6, 6, 6, 6], [4, 4, 4, 4, 4], [5, 5, 5, 5, 5], [6, 6, 6, 6, 6], [5, 6, 6, 6, 6]] })
    expect(await run(h)).toBe(0)
    const r = record()
    expect(r.stop).toBe('rounds')
    expect(r.rounds).toHaveLength(6)
    expect(r.bestRound).toBe(1)
    expect(r.best.mean).toBe(6)
    expect(out.join('\n')).toMatch(/best round 1/)
  })

  it('does not start a round when the baseline already meets the bar', async () => {
    const h = harness({ start: [8, 8, 8, 8, 8], script: [] })
    expect(await run(h)).toBe(0)
    expect(record()).toMatchObject({ stop: 'bar', bestRound: 0 })
    expect(h.calls).toEqual([])
  })

  it('skips the build and the render when the change command left no file different', async () => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: ['none'] })
    await run(h, ['--rounds', '1'])
    expect(record().rounds[1]).toMatchObject({ outcome: 'reverted', reason: 'the change command changed no file', panel: null })
    expect(h.calls).toEqual(['change', 'restore'])
  })

  it.each([
    ['change-fails', /change command failed: claude exited 1/, ['change', 'restore']],
    ['build-fails', /build failed: tsup failed/, ['change', 'build', 'restore']],
    ['guard-fails', /guard failed: frame-page.test.tsx: 1 failed/, ['change', 'build', 'guard', 'restore']],
  ] as const)('reverts the round when %s and records why', async (failure, reason, calls) => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: [failure] })
    await run(h, ['--rounds', '1'])
    expect(record().rounds[1]).toMatchObject({ outcome: 'reverted', panel: null })
    expect(record().rounds[1].reason).toMatch(reason)
    expect(h.calls).toEqual(calls)
    expect(h.state()).toEqual([5, 5, 5, 5, 5])
  })

  it('reverts a round whose judge fails instead of scoring it low', async () => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: ['judge-fails'] })
    await run(h, ['--rounds', '1'])
    expect(record().rounds[1]).toMatchObject({ outcome: 'reverted', panel: null })
    expect(record().rounds[1].reason).toMatch(/judge failed/)
    expect(h.state()).toEqual([5, 5, 5, 5, 5])
  })

  it('exits 1 and writes no record when the baseline cannot be judged', async () => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: [] })
    const failing = { ...h.deps, judge: async () => { throw new Error('no model') } }
    expect(await designMain(['loop', 'frame', '--out', dir], io, failing)).toBe(1)
    expect(err.join('\n')).toMatch(/baseline/)
    expect(() => readFileSync(join(dir, 'loop.json'))).toThrow()
  })

  it('gives the change command the findings of each persona under the bar', async () => {
    const h = harness({ start: [8, 5, 8, 8, 8], script: ['none'] })
    await run(h, ['--rounds', '1'])
    expect(h.briefs[0]).toContain('wall-display')
    expect(h.briefs[0]).toContain('note for wall-display')
    expect(h.briefs[0]).not.toContain('note for james-phone')
  })

  it('honours --bar and --rounds', async () => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: [[6, 6, 6, 6, 6]] })
    await run(h, ['--bar', '6', '--rounds', '3'])
    expect(record()).toMatchObject({ bar: 6, maxRounds: 3, stop: 'bar', bestRound: 1 })
  })

  it('runs the loop on the picker: renders only the typical scene at phone and desktop size', async () => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: [[8, 8, 8, 8, 8]] })
    expect(await designMain(['loop', 'picker', '--out', dir], io, h.deps)).toBe(0)
    expect(h.shots).toEqual(['picker-typical-390x844.png', 'picker-typical-1440x900.png', 'picker-typical-390x844.png', 'picker-typical-1440x900.png'])
    expect(record()).toMatchObject({ target: 'picker', stop: 'bar', bestRound: 1 })
  })

  it.each([
    [['loop']],
    [['loop', 'frame']],
    [['loop', 'dashboard', '--out', 'x']],
    [['loop', 'frame', '--out', 'x', '--rounds', '0']],
    [['loop', 'frame', '--out', 'x', '--bar', '11']],
    [['loop', 'frame', '--out', 'x', '--rounds', 'many']],
    [['loop', 'frame', '--out', 'x', '--speed', '3']],
  ])('prints usage and exits 2 for %j', async (args) => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: [] })
    expect(await designMain(args, io, h.deps)).toBe(2)
    expect(err.join('\n')).toContain('usage: design loop <frame|picker> --out <dir>')
  })
})

/** The report page's `<section>` for one round, so a test reads that round's own images and text. */
function reportSection(html: string, round: number): string {
  const match = new RegExp(`<section id="round-${round}"[\\s\\S]*?</section>`).exec(html)
  if (match === null) throw new Error(`report.html has no section for round ${round}`)
  return match[0]
}
/** The `before` or `after` block of a round's section. */
const part = (section: string, name: 'before' | 'after'): string => new RegExp(`<div class="${name}">[\\s\\S]*?</div>`).exec(section)?.[0] ?? ''
const imgSources = (html: string): string[] => [...html.matchAll(/<img src="([^"]+)"/g)].map((m) => m[1] ?? '')
const report = () => readFileSync(join(dir, 'report.html'), 'utf8')
/** The six frame shots one round writes (docketship#2971: busy, empty and typical scene, each live and stale). */
const roundShots = (round: number): string[] =>
  ['frame-busy-live', 'frame-busy-stale', 'frame-empty-live', 'frame-empty-stale', 'frame-live', 'frame-stale'].map((n) => `round-${round}/${n}-1280x800.png`)

describe('designMain loop report.html (docketship#2972)', () => {
  it('lists every round with its outcome, reason and mean, and the previous kept round as before', async () => {
    const h = harness({ start: [6, 6, 6, 6, 6], script: [[5, 5, 5, 5, 5], [7, 7, 7, 7, 7], [6, 6, 6, 6, 6]] })
    expect(await run(h, ['--rounds', '3', '--bar', '9'])).toBe(0)
    const html = report()
    const rounds = record().rounds as Array<{ round: number; outcome: string; reason: string; panel: { mean: number } | null }>
    expect(rounds.map((r) => r.outcome)).toEqual(['baseline', 'reverted', 'kept', 'reverted'])
    for (const r of rounds) {
      const section = reportSection(html, r.round)
      expect(section).toContain(r.outcome)
      expect(section).toContain(r.reason.replace(/&/g, '&amp;'))
      expect(section).toContain(`mean ${r.panel?.mean}`)
      expect(imgSources(part(section, 'after'))).toEqual(roundShots(r.round))
    }
    // round 1 and 2 compare with the baseline; round 3 compares with kept round 2, not reverted round 1.
    expect(imgSources(part(reportSection(html, 1), 'before'))).toEqual(roundShots(0))
    expect(imgSources(part(reportSection(html, 2), 'before'))).toEqual(roundShots(0))
    expect(imgSources(part(reportSection(html, 3), 'before'))).toEqual(roundShots(2))
    expect(reportSection(html, 0)).not.toContain('class="before"')
  })

  it('every image in the report is a relative path to a PNG that exists', async () => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: [[7, 7, 7, 7, 7]] })
    await run(h)
    const sources = imgSources(report())
    expect(sources.length).toBeGreaterThan(0)
    for (const src of sources) {
      expect(src.startsWith('/')).toBe(false)
      expect(src).toMatch(/\.png$/)
      expect(existsSync(join(dir, src))).toBe(true)
    }
  })

  it('shows a round whose judge failed with its reason and no scores', async () => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: ['judge-fails'] })
    await run(h, ['--rounds', '1'])
    expect(record().rounds[1]).toMatchObject({ panel: null })
    const section = reportSection(report(), 1)
    expect(section).toContain('reverted')
    expect(section).toMatch(/render or judge failed/)
    expect(section).not.toMatch(/mean \d/)
    expect(section).toContain('no scores')
  })

  it('escapes the reason of a failed round', async () => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: ['change-fails'] })
    h.deps.loop.change = async () => { throw new Error('<script>alert(1)</script>') }
    await run(h, ['--rounds', '1'])
    expect(report()).not.toContain('<script>')
    expect(reportSection(report(), 1)).toContain('&lt;script&gt;')
  })

  it('writes no report when the baseline cannot be judged', async () => {
    const h = harness({ start: [5, 5, 5, 5, 5], script: [] })
    await designMain(['loop', 'frame', '--out', dir], io, { ...h.deps, judge: async () => { throw new Error('no model') } })
    expect(existsSync(join(dir, 'report.html'))).toBe(false)
  })
})
