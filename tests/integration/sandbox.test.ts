// docketship#947, #2801: `docketship sandbox up|t3|down` runs a throwaway hub (serving the picker page over fixture data) and a fake T3 as two child
// processes, with no read of this machine's real T3 or picker config. The test bundles `src/cli.ts` with esbuild into a temp directory (no `dist/` needed, so it runs in every CI job) and drives it
// the way the story's Done-when lines do: through the CLI, over HTTP and with `lsof`.
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import type { BrowserContext } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PageRow } from '../../src/core/page-rows-types.js'
import { signIn } from '../../src/sandbox/drive-cli.js'
import { realTmpDir } from '../helpers/tmp.js'

const LSOF = '/usr/sbin/lsof'
// T3's own config file; a read of it by the sandbox is a leak.
const DEFAULT_T3_SETTINGS_PATH = join(homedir(), '.t3', 'userdata', 'settings.json')
const hasLsof = existsSync(LSOF)
const LSOF_HEADER = 'COMMAND   PID  USER   FD     TYPE             DEVICE SIZE/OFF                NODE NAME'

interface UpJson {
  port: number
  url: string
  stateDir: string
  /** #2801: the bearer token of the sandbox hub. */
  token: string
  /** #3420: the password a person types on the sandbox hub's sign-in form. */
  password: string
  hubPid: number
  t3Port: number
  t3Pid: number
}

let work: string
let cli: string
let env: NodeJS.ProcessEnv

beforeAll(async () => {
  work = realTmpDir('sandbox-test-')
  mkdirSync(join(work, 'bundle', 'page'), { recursive: true })
  // `resolvePagePaths` reads ./page/page.js beside the bundle; the page assets are empty files here because the test never opens the page.
  writeFileSync(join(work, 'bundle', 'page', 'page.js'), '')
  writeFileSync(join(work, 'bundle', 'page', 'page.css'), '')
  // `src/templates/templates.ts` snapshots ./templates beside the bundle when it loads (#1306); tsup copies the directory for dist/cli.js, so this bundle gets the same copy.
  cpSync('src/templates', join(work, 'bundle', 'templates'), { recursive: true })
  // The work rules name the Node CI runs by reading the `.nvmrc` above the templates directory; a brief preview (#952) fails without it.
  copyFileSync('.nvmrc', join(work, '.nvmrc'))
  cli = join(work, 'bundle', 'cli.js')
  await build({
    entryPoints: ['src/cli.ts'],
    outfile: cli,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['playwright-core', 'node:*'],
    define: {
      __PICKER_BUILD_ID__: JSON.stringify('sandbox-test'),
      __PICKER_VERSION__: JSON.stringify('v0.0.0-test'),
    },
    // The hub's dependency tree (Feathers, socket.io) reads `__dirname`, which tsup's real build shims the same way (#2801).
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import { dirname as __dn } from 'node:path'; const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);",
    },
    logLevel: 'silent',
  })
  mkdirSync(join(work, 'tmp'))
  // TMPDIR moves the sandbox's state directory and its "current sandbox" pointer into this test's directory.
  env = { ...process.env, TMPDIR: join(work, 'tmp') }
}, 60_000)

afterAll(() => {
  // A failed test leaves the sandbox up; `down` after the sandbox is gone exits 1 (ignored here) and the directory goes after it.
  if (cli !== undefined) spawnSync(process.execPath, [cli, 'sandbox', 'down'], { env, cwd: work, timeout: 30_000 })
})

// `cwd` is the sandbox's own directory, not the checkout: the children inherit it, and a checkout at
// ~/.t3/worktrees/... would put that path in lsof's `cwd` row and read as a bridge opening T3's data.
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, cwd: work, encoding: 'utf8', timeout: 60_000 })

// #947's rule is about T3's data and the picker's config, not about every path that contains `~/.t3`: T3 keeps its worktrees under
// ~/.t3/worktrees, so a checkout there carries its own `node_modules/.pnpm/node@runtime…/bin/node`, and lsof lists that binary as a `txt` row
// (the executable the process runs) on every run (#1273). These roots are the data the rule protects.
const DATA_ROOTS = [join(homedir(), '.t3', 'userdata'), join(homedir(), '.config', 'docketship'), join(homedir(), '.config', 't3-work-picker')]

/** The `lsof -p` rows (header aside) that name a file under a T3 or picker data root. */
function dataLeakRows(open: string, roots: string[] = DATA_ROOTS): string[] {
  return open
    .split('\n')
    .slice(1)
    .filter((row) => row.trim() !== '' && roots.some((root) => row.includes(`${root}/`) || row.endsWith(root)))
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
// process.kill(pid, 0) succeeds for a killed process its parent has not reaped yet (docketship#2272), so a "gone" check polls.
const expectGone = (pid: number) => vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 2000, interval: 25 })
/** The rows the sandbox hub serves at `GET /api/rows`, read with its bearer token. */
const rowsOf = async (url: string, token: string): Promise<{ rows: PageRow[] }> => {
  const response = await fetch(`${url}/api/rows?%24limit=200`, { headers: { authorization: `Bearer ${token}` } })
  if (!response.ok) throw new Error(`GET /api/rows answered ${response.status}`)
  return { rows: ((await response.json()) as { data: PageRow[] }).data }
}
// #1762: a bridge on a loaded host resets a connection now and then (`fetch failed`, `read ECONNRESET`); that read counts as not done yet, and the last error throws at the deadline.
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 15_000): Promise<T> {
  const stop = Date.now() + ms
  let failure: unknown = null
  for (;;) {
    try {
      const value = await read()
      failure = null
      if (done(value) || Date.now() > stop) return value
    } catch (error) {
      failure = error
      if (Date.now() > stop) throw failure
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

describe('docketship sandbox (#947, #2801)', () => {
  let up: UpJson

  it('up --json prints a port, a token and a stateDir under the OS temp dir, and the hub opens no file under T3\'s data or the picker\'s config', async () => {
    const result = run('sandbox', 'up', '--json')
    expect(result.status, result.stderr).toBe(0)
    up = JSON.parse(result.stdout) as UpJson
    expect(up.port).toBeGreaterThan(0)
    expect(up.url).toBe(`http://127.0.0.1:${up.port}`)
    expect(up.token).not.toBe('')
    expect(up.password.length).toBeGreaterThanOrEqual(16)
    expect(up.password).not.toBe(up.token)
    expect(up.stateDir.startsWith(join(work, 'tmp'))).toBe(true)
    expect(alive(up.hubPid)).toBe(true)
    // #2801: the sandbox is a hub on a free port, never the live bridge's 8974.
    expect(up.port).not.toBe(8974)
    if (!hasLsof) return
    expect(spawnSync(LSOF, ['-iTCP:8974', '-sTCP:LISTEN', '-a', '-p', `${up.hubPid},${up.t3Pid}`], { encoding: 'utf8' }).stdout).toBe('')
    for (const pid of [up.hubPid, up.t3Pid]) {
      expect(dataLeakRows(execFileSync(LSOF, ['-p', String(pid)], { encoding: 'utf8' }))).toEqual([])
    }
    // The narrower check still catches a read of T3's real config: `settings.json` is T3's config file, and it is not the db.
    const settingsRow = `node  1 james   12r     REG  1,14  4096  1 ${DEFAULT_T3_SETTINGS_PATH}`
    expect(dataLeakRows(`${LSOF_HEADER}\n${settingsRow}`)).toEqual([settingsRow])
    // And it clears the checkout's own node binary, which sits under ~/.t3/worktrees because that is where T3 keeps worktrees (#1273).
    const binaryRow = `node  1 james  txt     REG  1,14 122564432  1 ${join(homedir(), '.t3', 'worktrees', 'docketship', 'x', 'node_modules', '.pnpm', 'node@runtime+24.22.2', 'node_modules', 'node', 'bin', 'node')}`
    expect(dataLeakRows(`${LSOF_HEADER}\n${binaryRow}`)).toEqual([])
  }, 60_000)

  it('serves the picker page: the shell after a sign-in with the printed password, its script and stylesheet, and a sign-in screen without it (#2801, #3420)', async () => {
    const anonymous = await fetch(`${up.url}/`)
    expect(anonymous.status).toBe(401)
    const login = await fetch(`${up.url}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: up.password }) })
    expect(login.status).toBe(303)
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    expect(cookie).toMatch(/^docketship_session=/)
    const shell = await fetch(`${up.url}/`, { headers: { cookie } })
    expect(shell.status).toBe(200)
    expect(await shell.text()).toContain('<script')
    expect((await fetch(`${up.url}/page.js`)).status).toBe(200)
    expect((await fetch(`${up.url}/page.css`)).status).toBe(200)
  })

  // #3420: `drive` and the recorder sign in through `signIn`; a reset there would replace the password `sandbox up` printed, and a person's next sign-in would answer 401.
  it('(#3420) drive\'s signIn with the stored password leaves the printed password working', async () => {
    const post = async (url: string, init: { headers?: Record<string, string>; data?: unknown; form?: Record<string, string> }) => {
      const body = init.form === undefined ? JSON.stringify(init.data) : new URLSearchParams(init.form).toString()
      const contentType = init.form === undefined ? 'application/json' : 'application/x-www-form-urlencoded'
      const res = await fetch(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': contentType, ...init.headers }, body })
      return { status: () => res.status }
    }
    const context = { request: { post } } as unknown as BrowserContext
    await signIn(context, up.url, up.token, up.password)
    const login = await fetch(`${up.url}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: up.password }) })
    expect(login.status).toBe(303)
  })

  it('serves the fixture graph\'s rows, as the page reads them from /api/rows', async () => {
    const { rows } = await until(() => rowsOf(up.url, up.token), (p) => p.rows.length >= 4)
    const keys = rows.map((r) => r.key)
    expect(keys).toEqual(expect.arrayContaining(['epic:acme/widgets#1', 'story:acme/widgets#5', 'story:acme/widgets#7', 'story:acme/widgets#9', 'story:acme/widgets#10']))
    expect(rows.find((r) => r.key === 'story:acme/widgets#8')?.presentation.label).toBe('Which fixture colour should the widget use? Claude recommends blue, because the fixture theme is blue.')
  })

  // docketship#2951: the home's System health, Pace and Backlog cards read `GET /api/env`; the sandbox serves two fixture machines, one hot, so `drive` and a screenshot show the panel.
  it('(#2951) GET /api/env answers a hot machine and an ok machine with slots and the default reserve of 2', async () => {
    const res = await fetch(`${up.url}/api/env`, { headers: { Authorization: `Bearer ${up.token}` } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { machines: Array<{ machine: string; state: string; slots: { total: number; reserved: number } | null }>; reserveSlots: number }
    expect(body.machines.map((m) => [m.machine, m.state])).toEqual([['alpha', 'hot'], ['beta', 'ok']])
    expect(body.reserveSlots).toBe(2)
    expect(body.machines.flatMap((m) => (m.slots === null ? [] : [m.slots.reserved]))).toEqual([2, 0])
  })

  it('(#1570) a fixture row offers the start action, the row the start-offered journey in verify/features/start-thread.md reads', async () => {
    const { rows } = await rowsOf(up.url, up.token)
    const offering = rows.filter((r) => r.presentation.actions.some((a) => a.op === 'start')).map((r) => r.key)
    expect(offering, JSON.stringify(rows.map((r) => [r.key, r.presentation.label, r.presentation.actions.map((a) => a.op)]))).not.toEqual([])
  })

  it('(#1635) the seeded Start for story 10 reads Queued and offers Cancel, Move to top and Start now, the row the queued-row-buttons journey reads', async () => {
    const { rows } = await rowsOf(up.url, up.token)
    const queued = rows.find((r) => r.key === 'story:acme/widgets#10')
    expect(queued?.presentation.label, JSON.stringify(rows.map((r) => [r.key, r.presentation.label]))).toMatch(/^Queued/)
    expect(queued?.presentation.actions.map((a) => a.op)).toEqual(['cancel', 'move-to-top', 'start-now'])
  })

  it('(#952) the fixture defect reads as a Repro row that does not offer start', async () => {
    const { rows } = await rowsOf(up.url, up.token)
    const defect = rows.find((r) => r.key === 'story:acme/widgets#9')
    expect(defect?.labels).toContain('defect')
    expect(defect?.presentation.label).toMatch(/^Repro/)
    expect(defect?.presentation.actions.map((a) => a.op)).toContain('repro')
    expect(defect?.presentation.actions.map((a) => a.op)).not.toContain('start')
  })

  it('(#2829) the repro brief preview for acme/widgets#9 comes from the sandbox hub and names verify/features/triage-rows.md', async () => {
    const response = await fetch(`${up.url}/api/templates/repro/preview`, {
      method: 'POST',
      headers: { authorization: `Bearer ${up.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'acme/widgets#9' }),
    })
    const body = (await response.json()) as { text: string; error?: string }
    expect(response.status, body.error).toBe(200)
    expect(body.text).toContain('verify/features/triage-rows.md')
    expect(body.text).toMatch(/Write no fix/)
    // The route sits behind the hub's bearer check, as every /api route does.
    const anonymous = await fetch(`${up.url}/api/templates/repro/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'acme/widgets#9' }) })
    expect(anonymous.status).toBe(401)
  })

  it('(#2829) a Start press on story 5 launches on the fake T3: the row leaves ready and no real thread starts', async () => {
    const before = (await rowsOf(up.url, up.token)).rows.find((r) => r.key === 'story:acme/widgets#5')
    expect(before?.presentation.actions.map((a) => a.op)).toContain('start')
    const response = await fetch(`${up.url}/api/rows/${encodeURIComponent('story:acme/widgets#5')}:start`, {
      method: 'POST',
      headers: { authorization: `Bearer ${up.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'start' }),
    })
    expect(response.status, await response.clone().text()).toBeLessThan(300)
    const after = await until(() => rowsOf(up.url, up.token), (p) => !(p.rows.find((r) => r.key === 'story:acme/widgets#5')?.presentation.actions.map((a) => a.op) ?? []).includes('start'))
    const row = after.rows.find((r) => r.key === 'story:acme/widgets#5')
    expect(row?.presentation.actions.map((a) => a.op), JSON.stringify(row?.presentation)).not.toContain('start')
  }, 30_000)

  it('t3 stop stops the fake T3 by pid and the hub health names Beta unreachable; t3 start starts it again on the same port and clears it (#2829)', async () => {
    const healthOf = async (): Promise<{ unreachable: Array<{ id: string; label: string }> }> => {
      const response = await fetch(`${up.url}/api/system/health`, { headers: { authorization: `Bearer ${up.token}` } })
      if (!response.ok) throw new Error(`GET /api/system/health answered ${response.status}`)
      return (await response.json()) as { unreachable: Array<{ id: string; label: string }> }
    }
    expect((await until(healthOf, (h) => h.unreachable.length === 0, 10_000)).unreachable).toEqual([])
    const stopped = run('sandbox', 't3', 'stop')
    expect(stopped.status, stopped.stderr).toBe(0)
    await expectGone(up.t3Pid)
    const down = await until(healthOf, (h) => h.unreachable.length > 0, 6_000)
    expect(down.unreachable.map((e) => e.label)).toEqual(['Beta'])
    const started = run('sandbox', 't3', 'start')
    expect(started.status, started.stderr).toBe(0)
    const status = JSON.parse(run('sandbox', 'status', '--json').stdout) as { t3: { pid: number; port: number }; t3Alive: boolean }
    expect(status.t3Alive).toBe(true)
    expect(status.t3.port).toBe(up.t3Port)
    const back = await until(healthOf, (h) => h.unreachable.length === 0, 10_000)
    expect(back.unreachable).toEqual([])
  }, 45_000)

  it('down stops the hub and the fake T3 by pid, frees the port and removes the stateDir', async () => {
    const pids = [up.hubPid, JSON.parse(run('sandbox', 'status', '--json').stdout).t3.pid as number]
    const result = run('sandbox', 'down')
    expect(result.status, result.stderr).toBe(0)
    for (const pid of pids) await expectGone(pid)
    expect(existsSync(up.stateDir)).toBe(false)
    if (hasLsof) {
      // This test process fetched from the port, so its own closed client sockets would show in a bare `-i :<port>`; LISTEN selects the server side.
      const listening = spawnSync(LSOF, [`-iTCP:${up.port}`, '-sTCP:LISTEN'], { encoding: 'utf8' })
      expect(listening.stdout).toBe('')
    }
    // #1945: a second `down` finds no sandbox and exits 1, the code `status` and `drive` exit with then.
    const again = run('sandbox', 'down')
    expect(again.status).toBe(1)
    expect(again.stderr).toContain('no sandbox is up')
  }, 30_000)
})
