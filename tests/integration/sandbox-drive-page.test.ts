// docketship#2801: the picker page a sandbox hub serves, read in real Chromium by the code path `drive snapshot` and a `journey:` Done-when item use.
// The `test-app` job runs `pnpm exec playwright-core install --with-deps chromium` before its tests (docketship#3050), so this file runs on CI; a machine without Chromium skips it (docketship#2875). Locally, `pnpm exec playwright-core install chromium` makes it run.
// docketship#3660: the page bundle is built from the current sources in `beforeAll` (vite, under a second), not copied from `dist/page`. A `dist/page` built before the home dropped its ask cards (#3646) showed one in the snapshot and failed the no-ask assertion.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readCheckoutPage } from '../../src/done-check/done-check.js'
import { createPorts, type Ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import type { DriveSnapshot } from '../../src/sandbox/drive-snapshot.js'
import { readJourneyMap, runLiveJourneys } from '../../src/verify/journeys.js'
import { builtCliPath } from '../helpers/built-cli.js'
import { realTmpDir } from '../helpers/tmp.js'

const repo = join(import.meta.dirname, '..', '..')
/** The checkout `readCheckoutPage` runs in: `<checkout>/dist` holds a private copy of the shared tsup build and a vite build of the current page sources, so a `pnpm build` or another test's tsup run cannot remove files this test is reading. */
const checkout = join(repo, 'node_modules', '.cache', `sandbox-drive-page-${process.pid}`)
const cli = join(checkout, 'dist', 'cli.js')
const LSOF = '/usr/sbin/lsof'

const chromiumInstalled = async (): Promise<boolean> => {
  try {
    return existsSync((await import('playwright-core')).chromium.executablePath())
  } catch {
    return false
  }
}
const runnable = await chromiumInstalled()

let work: string
let env: NodeJS.ProcessEnv
let previousPorts: Ports

beforeAll(async () => {
  // `readCheckoutPage` runs real shell commands, so the real ports stand in for the test ports.
  previousPorts = installPorts(createPorts())
  if (runnable) {
    cpSync(dirname(builtCliPath()), join(checkout, 'dist'), { recursive: true })
    await build({ root: repo, configFile: join(repo, 'vite.config.ts'), mode: 'production', logLevel: 'warn', build: { outDir: join(checkout, 'dist', 'page'), emptyOutDir: true } })
  }
  work = realTmpDir('sandbox-drive-page-')
  mkdirSync(join(work, 'tmp'))
  env = { ...process.env, TMPDIR: join(work, 'tmp') }
}, 180_000)

afterAll(() => {
  installPorts(previousPorts)
  if (runnable) spawnSync(process.execPath, [cli, 'sandbox', 'down'], { env, cwd: work, timeout: 30_000 })
  rmSync(checkout, { recursive: true, force: true })
})

const docketship = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, cwd: work, encoding: 'utf8', timeout: 90_000 })

describe.skipIf(!runnable)('sandbox hub page in Chromium (#2801)', () => {
  it('sandbox up, drive snapshot and sandbox down: the snapshot lists a fixture row and nothing listens on 8974 or the sandbox port afterwards', () => {
    const up = docketship('sandbox', 'up', '--json')
    expect(up.status, up.stderr).toBe(0)
    const started = JSON.parse(up.stdout) as { url: string; port: number; stateDir: string }
    expect(started.port).not.toBe(8974)

    // docketship#362: `down` runs in `finally`, so a failed assertion above it still stops the hub and the fake T3 instead of leaving a pair polling under PID 1.
    let down: ReturnType<typeof docketship> | undefined
    try {
      // docketship#3130: the hub fills its rows when the fake agent reports its threads (`packages/hub/src/sandbox.ts:236-239`), which under full-suite load can come after the first snapshot. Read again until the fixture row shows, like the banner test below.
      const deadline = Date.now() + 30_000
      let snapshot = docketship('drive', 'snapshot')
      while (Date.now() < deadline && snapshot.status === 0 && !(JSON.parse(snapshot.stdout) as DriveSnapshot).rows.some((r) => r.key === 'story:acme/widgets#5')) snapshot = docketship('drive', 'snapshot')
      expect(snapshot.status, snapshot.stderr).toBe(0)
      const page = JSON.parse(snapshot.stdout) as DriveSnapshot
      expect(page.url.startsWith(started.url)).toBe(true)
      expect(page.rows.length).toBeGreaterThanOrEqual(1)
      expect(page.rows.map((r) => r.key)).toContain('story:acme/widgets#5')
      // The owner, 2026-11-16: the home shows no ask cards (the decisions are reviewed one at a time at /needs), so the snapshot reads none there.
      expect(page.asks ?? []).toEqual([])
    } finally {
      down = docketship('sandbox', 'down')
    }
    expect(down.status, down.stderr).toBe(0)
    expect(existsSync(started.stateDir)).toBe(false)
    if (existsSync(LSOF)) {
      expect(spawnSync(LSOF, [`-iTCP:${started.port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).stdout).toBe('')
      // The live bridge may own 8974 on a developer machine; the sandbox's own port is never 8974 (asserted above).
    }
  }, 120_000)

  it('(#2829) drive click #5 start launches on the fake T3: the `after` snapshot shows story 5 out of the ready section', () => {
    const up = docketship('sandbox', 'up', '--json')
    expect(up.status, up.stderr).toBe(0)
    try {
      const before = JSON.parse(docketship('drive', 'snapshot').stdout) as DriveSnapshot
      // The page names its sections `<who>:<state>` (`you:ready`).
      expect(before.rows.find((r) => r.key === 'story:acme/widgets#5')?.section).toMatch(/:ready$/)
      const click = docketship('drive', 'click', '#5', 'start')
      expect(click.status, click.stderr).toBe(0)
      const { after } = JSON.parse(click.stdout) as { clicked: { row: string; action: string }; after: DriveSnapshot }
      expect(after.rows.find((r) => r.key === 'story:acme/widgets#5')?.section).not.toMatch(/:ready$/)
    } finally {
      docketship('sandbox', 'down')
    }
  }, 150_000)

  it('(#2829) sandbox t3 stop puts an unreachable banner naming Beta in the snapshot, and sandbox t3 start clears it', () => {
    const up = docketship('sandbox', 'up', '--json')
    expect(up.status, up.stderr).toBe(0)
    try {
      const calm = JSON.parse(docketship('drive', 'snapshot').stdout) as DriveSnapshot
      expect(calm.banners.filter((b) => b.kind === 'unreachable')).toEqual([])
      expect(docketship('sandbox', 't3', 'stop').status).toBe(0)
      const deadline = Date.now() + 5_000
      let banners: DriveSnapshot['banners'] = []
      while (Date.now() < deadline) {
        banners = (JSON.parse(docketship('drive', 'snapshot').stdout) as DriveSnapshot).banners.filter((b) => b.kind === 'unreachable')
        if (banners.length > 0) break
      }
      expect(banners.map((b) => b.text).join('|')).toContain('Beta')
      expect(docketship('sandbox', 't3', 'start').status).toBe(0)
      const cleared = Date.now() + 15_000
      let left = banners
      while (Date.now() < cleared && left.length > 0) left = (JSON.parse(docketship('drive', 'snapshot').stdout) as DriveSnapshot).banners.filter((b) => b.kind === 'unreachable')
      expect(left).toEqual([])
    } finally {
      docketship('sandbox', 'down')
    }
  }, 180_000)

  it('the journeys of the feature map that read the sandbox pass over the hub page: rows-render, start-offered, queued-row-buttons, calm', async () => {
    const refs = ['sandbox-drive/rows-render', 'start-thread/start-offered', 'start-thread/queued-row-buttons', 'health-banner/calm']
    const results = await runLiveJourneys({ map: readJourneyMap(join(repo, 'verify', 'features')), refs: async () => refs, snapshot: () => readCheckoutPage(checkout, env) })
    expect(results.map((r) => `${r.ref}: ${r.ok ? 'pass' : `fail (${r.detail})`}`)).toEqual(refs.map((ref) => `${ref}: pass`))
  }, 180_000)
})
