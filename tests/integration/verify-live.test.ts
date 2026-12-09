import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { build } from 'vite'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { readCheckoutPage } from '../../src/done-check/done-check.js'
import { pageHtml } from '../../src/page/html.js'
import { createPorts, type Ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import type { UpdaterState } from '../../src/producer/common/updater-state.js'
import type { DriveSnapshot } from '../../src/sandbox/drive-snapshot.js'
import { readJourneyMap, runLiveJourneys, type JourneyResult } from '../../src/verify/journeys.js'
import { featureMapDir, runVerifyLive, verifyLiveMain, VERIFY_LIVE_DEADLINE_MS, type VerifyLiveIo } from '../../src/cli/commands/verify-live.js'
import { builtCliPath } from '../helpers/built-cli.js'
import { realTmpDir } from '../helpers/tmp.js'

const SHA = '687d1774c0ffee1234567890abcdef1234567890'

let server: Server | undefined
let bridgeHits = 0
afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())))

/** A real HTTP server whose `GET /` serves the page shell for each build id in turn, then the last one forever. */
async function bridgeServing(ids: string[]): Promise<string> {
  let hit = 0
  bridgeHits = 0
  server = createServer((_req, res) => {
    bridgeHits++
    const id = ids[Math.min(hit++, ids.length - 1)] ?? 'dev'
    res.writeHead(200, { 'content-type': 'text/html' }).end(pageHtml(null, null, id))
  })
  await new Promise<void>((done) => server?.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
}

/** Updater states served one per read, then the last one forever; `null` is a missing state file. */
function fakeIo(
  url: string,
  isAncestor: VerifyLiveIo['isAncestor'] = async () => false,
  states: Array<UpdaterState | null> = [null],
  startMs = 0,
): VerifyLiveIo & { lines: string[]; errs: string[]; all: string[]; slept: number; asked: Array<[string, string]> } {
  let now = startMs
  let read = 0
  const io = {
    lines: [] as string[],
    all: [] as string[],
    errs: [] as string[],
    slept: 0,
    asked: [] as Array<[string, string]>,
    url,
    isAncestor: async (ancestor: string, descendant: string) => {
      io.asked.push([ancestor, descendant])
      return isAncestor(ancestor, descendant)
    },
    now: () => now,
    sleep: async (ms: number) => {
      now += ms
      io.slept += ms
    },
    readUpdaterState: () => states[Math.min(read++, states.length - 1)] ?? null,
    out: (text: string) => {
      io.lines.push(text)
      io.all.push(text)
    },
    err: (text: string) => {
      io.errs.push(text)
      io.all.push(text)
    },
  }
  return io
}

const state = (phase: UpdaterState['phase'], target: string, live: string | null = 'a317ee2000000000000000000000000000000000', error?: string): UpdaterState => ({
  phase,
  target,
  live,
  at: '2026-10-10T12:00:00.000Z',
  ...(error === undefined ? {} : { error }),
})

/** The last non-empty line of everything the command printed, stdout and stderr in print order. */
const lastLine = (io: { all: string[] }): string => io.all.join('').trimEnd().split('\n').at(-1) ?? ''

describe('docketship verify-live', () => {
  it('exits 0 and prints both ids when the live page carries the merge commit', async () => {
    const io = fakeIo(await bridgeServing(['687d177']))
    expect(await runVerifyLive([SHA], io)).toBe(0)
    expect(io.lines.join('')).toContain('live 687d177')
    expect(io.lines.join('')).toContain('expected 687d177')
    expect(io.slept).toBe(0)
  })

  it('waits for an updater tick and exits 0 once the bridge restarts onto the merge commit', async () => {
    const io = fakeIo(await bridgeServing(['a317ee2', 'a317ee2', '687d177']))
    expect(await runVerifyLive([SHA], io)).toBe(0)
    expect(io.slept).toBeGreaterThan(0)
  })

  it('exits 1 naming both ids when the bridge still runs another build after 12 minutes', async () => {
    const io = fakeIo(await bridgeServing(['a317ee2']))
    expect(await runVerifyLive([SHA], io)).toBe(1)
    expect(io.slept).toBeGreaterThanOrEqual(VERIFY_LIVE_DEADLINE_MS)
    expect(VERIFY_LIVE_DEADLINE_MS).toBe(12 * 60_000)
    const said = io.lines.join('') + io.errs.join('')
    expect(said).toContain('live a317ee2')
    expect(said).toContain('expected 687d177')
  })

  it('exits 0 without waiting when the live build has the merge commit as an ancestor', async () => {
    const io = fakeIo(await bridgeServing(['a0e2a9c']), async (ancestor, descendant) => ancestor === SHA && descendant === 'a0e2a9c')
    expect(await runVerifyLive([SHA], io)).toBe(0)
    expect(io.asked).toEqual([[SHA, 'a0e2a9c']])
    expect(io.slept).toBe(0)
    expect(io.lines.join('')).toContain('live a0e2a9c')
    expect(io.lines.join('')).toContain('descends from')
  })

  it('exits 1 when the live build is older than the merge commit or on another line of history', async () => {
    const io = fakeIo(await bridgeServing(['a317ee2']), async () => false)
    expect(await runVerifyLive([SHA], io)).toBe(1)
    expect(io.slept).toBeGreaterThanOrEqual(VERIFY_LIVE_DEADLINE_MS)
    expect(io.errs.join('')).toContain('live a317ee2')
  })

  it('keeps retrying and exits 1 when the ancestry check itself throws', async () => {
    const io = fakeIo(await bridgeServing(['a317ee2']), async () => {
      throw new Error('bad object')
    })
    expect(await runVerifyLive([SHA], io)).toBe(1)
    expect(io.slept).toBeGreaterThanOrEqual(VERIFY_LIVE_DEADLINE_MS)
  })

  it('does not ask git about a dev build or a page without a build id', async () => {
    const io = fakeIo(await bridgeServing(['dev']), async () => true)
    expect(await runVerifyLive([SHA], io)).toBe(1)
    expect(io.asked).toEqual([])
  })

  it('exits 1 when nothing listens on the bridge port', async () => {
    const io = fakeIo('http://127.0.0.1:1/')
    expect(await runVerifyLive([SHA], io)).toBe(1)
    expect(io.errs.join('')).toContain('127.0.0.1:1')
  })

  it('exits 2 with usage when the sha is missing or not hex', async () => {
    const io = fakeIo('http://127.0.0.1:1/')
    expect(await runVerifyLive([], io)).toBe(2)
    expect(await runVerifyLive(['develop'], io)).toBe(2)
    expect(io.errs.join('')).toContain('usage: docketship verify-live')
  })

  // docketship#539: the updater's own state decides the wait, so a restarting bridge is not polled.
  describe('with the updater state file', () => {
    const LIVE_SHA = 'a317ee2000000000000000000000000000000000'

    it('exits 1 at once with the build error when the updater failed to build the sha', async () => {
      const url = await bridgeServing([LIVE_SHA.slice(0, 7)])
      const io = fakeIo(url, async () => false, [state('failed', SHA, LIVE_SHA, 'Command failed: pnpm build\nERR_PNPM_RECURSIVE_RUN_FIRST_FAIL')])
      expect(await runVerifyLive([SHA], io)).toBe(1)
      expect(io.slept).toBe(0)
      expect(bridgeHits).toBe(0)
      expect(io.errs.join('')).toContain('updater: failed')
      expect(io.errs.join('')).toContain('ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL')
      expect(lastLine(io)).toMatch(/^verdict: FAIL, /)
    })

    it('exits 1 at once, naming the red gate, when the updater recorded ci-red for the sha', async () => {
      const url = await bridgeServing([LIVE_SHA.slice(0, 7)])
      const io = fakeIo(url, async () => false, [state('ci-red', SHA, LIVE_SHA, `the gate check run for ${SHA} concluded failure`)])
      expect(await runVerifyLive([SHA], io)).toBe(1)
      expect(io.slept).toBe(0)
      expect(bridgeHits).toBe(0)
      expect(io.errs.join('')).toContain('updater: ci-red')
      expect(io.errs.join('')).toContain('concluded failure')
      expect(lastLine(io)).toMatch(/^verdict: FAIL, develop CI failed for 687d177; the bridge still runs a317ee2/)
    })

    it('prints the updater phase on each wait line and does not request the bridge until the updater reports live', async () => {
      const url = await bridgeServing(['687d177'])
      const io = fakeIo(url, async () => false, [state('building', SHA), state('restarting', SHA), state('live', SHA, SHA)])
      expect(await runVerifyLive([SHA], io)).toBe(0)
      const waits = io.lines.filter((line) => line.includes('retrying') || line.includes('waiting'))
      expect(waits.map((line) => /updater: (\w+)/.exec(line)?.[1])).toEqual(['building', 'restarting'])
      expect(bridgeHits).toBe(1)
      expect(io.slept).toBeGreaterThan(0)
    })

    it('reads a sha the updater has not fetched as queued and gives up after 12 minutes without requesting the bridge', async () => {
      const url = await bridgeServing([LIVE_SHA.slice(0, 7)])
      const io = fakeIo(url, async () => false, [state('live', LIVE_SHA, LIVE_SHA)])
      expect(await runVerifyLive([SHA], io)).toBe(1)
      expect(io.lines.join('')).toContain('updater: queued')
      expect(io.errs.join('')).toContain('updater: queued')
      expect(io.slept).toBeGreaterThanOrEqual(VERIFY_LIVE_DEADLINE_MS)
      expect(bridgeHits).toBe(0)
      expect(lastLine(io)).toMatch(/^verdict: FAIL, /)
    })

    it('reads the building target as the sha when the target descends from it', async () => {
      const target = 'f'.repeat(40)
      const io = fakeIo(await bridgeServing(['fffffff']), async (ancestor, descendant) => ancestor === SHA && target.startsWith(descendant), [state('building', target), state('live', target, target)])
      expect(await runVerifyLive([SHA], io)).toBe(0)
      expect(io.lines.join('')).toContain('updater: building fffffff')
    })

    it('passes through to the bridge when the updater already built a descendant of the sha', async () => {
      const live = 'e'.repeat(40)
      const io = fakeIo(await bridgeServing(['eeeeeee']), async (ancestor, descendant) => ancestor === SHA && live.startsWith(descendant), [state('building', 'f'.repeat(40), live)])
      expect(await runVerifyLive([SHA], io)).toBe(0)
      expect(io.slept).toBe(0)
    })

    // docketship#575: the updater now holds a sha for a 5-minute quiet period, so the wait outlasts the old 5-minute deadline.
    it('prints waiting while the updater holds the sha for its quiet period, and requests the bridge only after it reports live', async () => {
      const url = await bridgeServing(['687d177'])
      const io = fakeIo(url, async () => false, [state('waiting', SHA), state('waiting', SHA), state('building', SHA), state('live', SHA, SHA)])
      expect(await runVerifyLive([SHA], io)).toBe(0)
      const waits = io.lines.filter((line) => line.includes('retrying'))
      expect(waits.map((line) => /updater: (\w+)/.exec(line)?.[1])).toEqual(['waiting', 'waiting', 'building'])
      expect(bridgeHits).toBe(1)
    })

    // docketship#619: a wait the updater starts 8 minutes into a run, plus its 5-minute maximum wait and 7 minutes for a tick and a build, outlasts the 12-minute deadline.
    describe('while the updater waits within its maximum wait', () => {
      const MIN = 60_000
      const T0 = Date.parse('2026-10-10T12:00:00.000Z')
      const waitingSince = (minutesAgo: number): UpdaterState => ({ ...state('waiting', SHA), at: new Date(T0).toISOString(), since: new Date(T0 - minutesAgo * MIN).toISOString() })
      /** The updater record as a function of the fake clock, so a transition lands at a chosen minute. */
      const serving = (io: ReturnType<typeof fakeIo>, at: (elapsedMs: number) => UpdaterState): void => {
        io.readUpdaterState = () => at(io.now() - T0)
      }
      /** Another sha is live for the first 8 minutes; then the updater starts waiting on SHA. */
      const queued = state('live', 'a'.repeat(40), 'a'.repeat(40))
      const waitsFromMinute8 = (elapsed: number, waiting: UpdaterState = waitingSince(-8)): UpdaterState => (elapsed < 8 * MIN ? queued : waiting)

      it('keeps waiting past 12 minutes and exits 0 when the updater builds the sha at minute 12.5', async () => {
        const io = fakeIo(await bridgeServing(['687d177']), async () => false, [null], T0)
        serving(io, (elapsed) => (elapsed < 12.5 * MIN ? waitsFromMinute8(elapsed) : elapsed < 12.75 * MIN ? state('building', SHA) : state('live', SHA, SHA)))
        expect(await runVerifyLive([SHA], io)).toBe(0)
        expect(io.slept).toBeGreaterThan(VERIFY_LIVE_DEADLINE_MS)
      })

      it('allows a tick and a build after the maximum wait ends, then gives up', async () => {
        const io = fakeIo(await bridgeServing(['a317ee2']), async () => false, [null], T0)
        serving(io, (elapsed) => waitsFromMinute8(elapsed))
        expect(await runVerifyLive([SHA], io)).toBe(1)
        // since (minute 8) + 5-minute maximum wait + 7 minutes for the tick and the build = 20 minutes after T0.
        expect(io.slept).toBeGreaterThanOrEqual(20 * MIN)
        expect(io.slept).toBeLessThan(21 * MIN)
        expect(lastLine(io)).toMatch(/^verdict: FAIL, /)
      })

      it('gives up at 12 minutes when the waiting record is already past the maximum wait', async () => {
        const io = fakeIo(await bridgeServing(['a317ee2']), async () => false, [null], T0)
        serving(io, () => waitingSince(45))
        expect(await runVerifyLive([SHA], io)).toBe(1)
        expect(io.slept).toBe(VERIFY_LIVE_DEADLINE_MS)
      })

      it('uses `at` when the record has no `since` (written before #585)', async () => {
        const io = fakeIo(await bridgeServing(['a317ee2']), async () => false, [null], T0)
        serving(io, (elapsed) => waitsFromMinute8(elapsed, { ...state('waiting', SHA), at: new Date(T0 + 8 * MIN).toISOString() }))
        expect(await runVerifyLive([SHA], io)).toBe(1)
        expect(io.slept).toBeGreaterThanOrEqual(20 * MIN)
      })

      it('does not extend the deadline for a queued sha', async () => {
        const io = fakeIo(await bridgeServing(['a317ee2']), async () => false, [null], T0)
        serving(io, () => state('live', 'a'.repeat(40), 'a'.repeat(40)))
        expect(await runVerifyLive([SHA], io)).toBe(1)
        expect(io.slept).toBe(VERIFY_LIVE_DEADLINE_MS)
      })
    })

    it('exits 0 without requesting the bridge when the updater recorded the sha as unchanged (docs-only), naming the build that runs', async () => {
      const url = await bridgeServing([LIVE_SHA.slice(0, 7)])
      const io = fakeIo(url, async () => false, [state('unchanged', SHA, LIVE_SHA)])
      expect(await runVerifyLive([SHA], io)).toBe(0)
      expect(bridgeHits).toBe(0)
      expect(io.slept).toBe(0)
      expect(lastLine(io)).toMatch(/^verdict: ok, .*a317ee2/)
    })

    it('keeps the old bridge poll when there is no updater state file', async () => {
      const io = fakeIo(await bridgeServing(['a317ee2', '687d177']), async () => false, [null])
      expect(await runVerifyLive([SHA], io)).toBe(0)
      expect(io.lines.join('')).toContain('updater: state unavailable')
    })
  })

  // docketship#539: #482's thread distrusted an exit 0 whose output ended on an error line.
  describe('the last line', () => {
    it('is a verdict, not the earlier connection error, when the bridge comes up after a refused connection', async () => {
      const url = await bridgeServing(['687d177'])
      const io = fakeIo('http://127.0.0.1:1/')
      io.sleep = async (ms) => {
        io.url = url
        io.slept += ms
      }
      expect(await runVerifyLive([SHA], io)).toBe(0)
      expect(io.all.join('')).toContain('cannot read')
      expect(lastLine(io)).toMatch(/^verdict: ok, /)
      expect(lastLine(io)).not.toMatch(/cannot|error|fail/i)
    })

    it('is a verdict after the bridge never serves the merge commit', async () => {
      const io = fakeIo(await bridgeServing(['a317ee2']))
      expect(await runVerifyLive([SHA], io)).toBe(1)
      expect(lastLine(io)).toMatch(/^verdict: FAIL, /)
    })

    it('is a verdict after a usage error', async () => {
      const io = fakeIo('http://127.0.0.1:1/')
      expect(await runVerifyLive(['develop'], io)).toBe(2)
      expect(lastLine(io)).toMatch(/^verdict: FAIL, /)
    })
  })

  // docketship#949: after the build check, the story's journey: items run against the live page, read-only.
  describe('with journey: items', () => {
    const journeys = (results: JourneyResult[]): { calls: string[]; runJourneys: NonNullable<VerifyLiveIo['runJourneys']> } => {
      const calls: string[] = []
      return { calls, runJourneys: async (sha) => (calls.push(sha), results) }
    }

    it('prints one journey line per item before the verdict line, and exits 0 when each passes', async () => {
      const io = fakeIo(await bridgeServing(['687d177']))
      const run = journeys([
        { ref: 'work-graph/rows', ok: true, detail: 'rows >= 1' },
        { ref: 'health-banner/calm', ok: true, detail: 'banner none' },
      ])
      io.runJourneys = run.runJourneys
      expect(await runVerifyLive([SHA], io)).toBe(0)
      const said = io.all.join('')
      expect(said).toContain('journey work-graph/rows: pass')
      expect(said).toContain('journey health-banner/calm: pass')
      expect(said.indexOf('journey health-banner/calm: pass')).toBeLessThan(said.indexOf('verdict: ok'))
      expect(lastLine(io)).toMatch(/^verdict: ok, /)
      expect(run.calls).toEqual([SHA])
    })

    it('exits 1 with a FAIL verdict as the last line when a journey fails, naming the journey and why', async () => {
      const io = fakeIo(await bridgeServing(['687d177']))
      io.runJourneys = journeys([
        { ref: 'work-graph/rows', ok: true, detail: 'rows >= 1' },
        { ref: 'work-graph/calm', ok: false, detail: 'banner none: the page shows a banner: unreachable' },
      ]).runJourneys
      expect(await runVerifyLive([SHA], io)).toBe(1)
      const said = io.all.join('')
      expect(said).toContain('journey work-graph/rows: pass')
      expect(said).toContain('journey work-graph/calm: fail\n')
      expect(said).not.toContain('verdict: ok')
      expect(lastLine(io)).toBe('verdict: FAIL, 1 of 2 journeys failed: work-graph/calm (banner none: the page shows a banner: unreachable)')
    })

    it('prints no journey line when the story has no journey: item', async () => {
      const io = fakeIo(await bridgeServing(['687d177']))
      io.runJourneys = journeys([]).runJourneys
      expect(await runVerifyLive([SHA], io)).toBe(0)
      expect(io.all.join('')).not.toContain('journey ')
    })

    it('exits 1 with a FAIL verdict when the journey lookup throws', async () => {
      const io = fakeIo(await bridgeServing(['687d177']))
      io.runJourneys = async () => {
        throw new Error('gh: not logged in')
      }
      expect(await runVerifyLive([SHA], io)).toBe(1)
      expect(lastLine(io)).toBe('verdict: FAIL, the journey: items could not run: gh: not logged in')
    })

    it('runs no journey while the live build is not the merge commit', async () => {
      const io = fakeIo(await bridgeServing(['a317ee2']))
      const run = journeys([{ ref: 'work-graph/rows', ok: true, detail: 'rows >= 1' }])
      io.runJourneys = run.runJourneys
      expect(await runVerifyLive([SHA], io)).toBe(1)
      expect(run.calls).toEqual([])
      expect(io.all.join('')).not.toContain('journey work-graph')
    })
  })
})

// docketship#2851: `verify-live <sha> --sandbox` evaluates the story's journey: items over a sandbox hub page, so epic #2802's `rows-render` item has a command that reports it.
describe('with --sandbox (#2851)', () => {
  const ROWS_RENDER = 'sandbox-drive/rows-render'
  const fixtureRows: DriveSnapshot = {
    url: 'http://127.0.0.1:1/',
    banners: [],
    rows: [{ key: 'story:acme/widgets#5', section: 'you:ready', actions: [] }] as unknown as DriveSnapshot['rows'],
  }
  /** The real journey runner and the real feature map, over the page `sandboxPage` reads. */
  const realJourneys = (): NonNullable<VerifyLiveIo['runJourneys']> => async (_sha, page) =>
    runLiveJourneys({ map: readJourneyMap(featureMapDir()), refs: async () => [ROWS_RENDER], snapshot: page ?? (async () => { throw new Error('no page reader') }) })

  it('prints journey sandbox-drive/rows-render: pass and ends on verdict: ok, without reading the bridge', async () => {
    const io = fakeIo(await bridgeServing(['a317ee2']))
    io.runJourneys = realJourneys()
    io.sandboxPage = async () => fixtureRows
    expect(await runVerifyLive([SHA, '--sandbox'], io)).toBe(0)
    expect(io.all.join('')).toContain(`journey ${ROWS_RENDER}: pass\n`)
    expect(lastLine(io)).toMatch(/^verdict: ok, /)
    expect(bridgeHits).toBe(0)
    expect(io.asked).toEqual([])
  })

  it('prints journey sandbox-drive/rows-render: fail and exits 1 when the sandbox page has no fixture rows', async () => {
    const io = fakeIo(await bridgeServing(['a317ee2']))
    io.runJourneys = realJourneys()
    io.sandboxPage = async () => ({ ...fixtureRows, rows: [] })
    expect(await runVerifyLive([SHA, '--sandbox'], io)).toBe(1)
    expect(io.all.join('')).toContain(`journey ${ROWS_RENDER}: fail\n`)
    expect(lastLine(io)).toMatch(/^verdict: FAIL, 1 of 1 journeys failed: sandbox-drive\/rows-render \(.*the page lists 0 rows/)
  })

  it('takes the flag before or after the sha, and exits 2 with usage for a second argument', async () => {
    const io = fakeIo(await bridgeServing(['a317ee2']))
    io.runJourneys = realJourneys()
    io.sandboxPage = async () => fixtureRows
    expect(await runVerifyLive(['--sandbox', SHA], io)).toBe(0)
    const bad = fakeIo(await bridgeServing(['a317ee2']))
    expect(await runVerifyLive([SHA, '--sandbox', 'extra'], bad)).toBe(2)
    expect(bad.errs.join('')).toContain('usage: docketship verify-live <merge sha> [--sandbox]')
  })

  it('exits 1 with a FAIL verdict when the sandbox cannot start', async () => {
    const io = fakeIo(await bridgeServing(['a317ee2']))
    io.runJourneys = realJourneys()
    io.sandboxPage = async () => {
      throw new Error('sandbox up exited 1')
    }
    expect(await runVerifyLive([SHA, '--sandbox'], io)).toBe(1)
    expect(lastLine(io)).toMatch(/^verdict: FAIL, 1 of 1 journeys failed: sandbox-drive\/rows-render \(cannot read the live page: sandbox up exited 1\)$/)
  })

  it('without --sandbox reads the bridge and never starts a sandbox', async () => {
    const io = fakeIo(await bridgeServing(['687d177']))
    let started = 0
    io.sandboxPage = async () => (started++, fixtureRows)
    io.runJourneys = realJourneys()
    expect(await runVerifyLive([SHA], io)).toBe(1)
    expect(started).toBe(0)
    expect(bridgeHits).toBeGreaterThan(0)
  })
})

// docketship#2851: the real sandbox. Like sandbox-drive-page.test.ts, a machine without Chromium skips it; CI installs Chromium (docketship#3050).
const repo = join(import.meta.dirname, '..', '..')
const chromiumInstalled = async (): Promise<boolean> => {
  try {
    return existsSync((await import('playwright-core')).chromium.executablePath())
  } catch {
    return false
  }
}
const runnable = await chromiumInstalled()

describe.skipIf(!runnable)('verify-live --sandbox over a real sandbox hub (#2851)', () => {
  const checkout = join(repo, 'node_modules', '.cache', `verify-live-sandbox-${process.pid}`)
  let work: string
  let previousPorts: Ports

  beforeAll(async () => {
    previousPorts = installPorts(createPorts())
    cpSync(dirname(builtCliPath()), join(checkout, 'dist'), { recursive: true })
    await build({ root: repo, configFile: join(repo, 'vite.config.ts'), mode: 'production', logLevel: 'warn', build: { outDir: join(checkout, 'dist', 'page'), emptyOutDir: true } })
    work = realTmpDir('verify-live-sandbox-')
    mkdirSync(join(work, 'tmp'))
  }, 180_000)

  afterAll(() => {
    installPorts(previousPorts)
    rmSync(checkout, { recursive: true, force: true })
  })

  it('reports sandbox-drive/rows-render passing, ends on verdict: ok, and leaves no sandbox directory or process', async () => {
    const env = { ...process.env, TMPDIR: join(work, 'tmp') }
    const io = fakeIo('http://127.0.0.1:1/')
    io.runJourneys = async (_sha, page) => runLiveJourneys({ map: readJourneyMap(featureMapDir()), refs: async () => ['sandbox-drive/rows-render'], snapshot: page ?? (async () => { throw new Error('no page reader') }) })
    io.sandboxPage = () => readCheckoutPage(checkout, env)
    expect(await runVerifyLive([SHA, '--sandbox'], io)).toBe(0)
    expect(io.all.join('')).toContain('journey sandbox-drive/rows-render: pass\n')
    expect(lastLine(io)).toMatch(/^verdict: ok, /)
    expect(readdirSync(join(work, 'tmp')).filter((name) => name.startsWith('docketship-sandbox-'))).toEqual([])
    expect(spawnSync('/bin/ps', ['-axo', 'command'], { encoding: 'utf8' }).stdout).not.toContain(join(work, 'tmp'))
  }, 180_000)
})

// #4115: no launchd job starts a bridge on the old port, so a run with no hub has nothing to read and says what to set.
describe('docketship verify-live with no hub configured (#4115)', () => {
  it('exits 2 naming DOCKETSHIP_HUB_URL and reads no page', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch')
    const err: string[] = []
    try {
      const code = await verifyLiveMain([SHA], { hub: { env: {}, envFile: '/nonexistent/env' }, err: (text) => err.push(text) })
      expect(code).toBe(2)
      expect(err.join('')).toContain('DOCKETSHIP_HUB_URL')
      expect(err.join('')).toMatch(/verdict: FAIL/)
      expect(fetched).not.toHaveBeenCalled()
    } finally {
      fetched.mockRestore()
    }
  })
})
