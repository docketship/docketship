// docketship#362: a sandbox's two detached children (`run-hub`, `run-fake-t3`) exit on their own when nothing calls `sandbox down`.
// A test worker killed by SIGKILL or a timeout leaves them under PID 1; each one then polls 127.0.0.1 every 400 ms for days.
// Each test starts a sandbox with `sandbox up --json` from an esbuild bundle of `src/cli.ts` (the setup of `sandbox.test.ts`) and asserts both pids are gone without `sandbox down`.
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { realTmpDir } from '../helpers/tmp.js'

interface UpJson {
  stateDir: string
  hubPid: number
  t3Pid: number
}

const EXIT_WITHIN_MS = 10_000

let work: string
let cli: string
let env: NodeJS.ProcessEnv
const started: UpJson[] = []

beforeAll(async () => {
  work = realTmpDir('sandbox-ttl-')
  mkdirSync(join(work, 'bundle', 'page'), { recursive: true })
  writeFileSync(join(work, 'bundle', 'page', 'page.js'), '')
  writeFileSync(join(work, 'bundle', 'page', 'page.css'), '')
  cpSync('src/templates', join(work, 'bundle', 'templates'), { recursive: true })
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
    define: { __PICKER_BUILD_ID__: JSON.stringify('sandbox-ttl-test'), __PICKER_VERSION__: JSON.stringify('v0.0.0-test') },
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import { dirname as __dn } from 'node:path'; const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);",
    },
    logLevel: 'silent',
  })
  mkdirSync(join(work, 'tmp'))
  env = { ...process.env, TMPDIR: join(work, 'tmp') }
}, 60_000)

afterAll(() => {
  // A failing assertion leaves the children running: kill them by the pids this file recorded, then drop the state directories.
  for (const sandbox of started) {
    for (const pid of [sandbox.hubPid, sandbox.t3Pid]) if (alive(pid)) process.kill(pid, 'SIGKILL')
    rmSync(sandbox.stateDir, { recursive: true, force: true })
  }
  rmSync(work, { recursive: true, force: true })
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function up(extraEnv: NodeJS.ProcessEnv = {}): UpJson {
  const result = spawnSync(process.execPath, [cli, 'sandbox', 'up', '--json'], { env: { ...env, ...extraEnv }, cwd: work, encoding: 'utf8', timeout: 60_000 })
  expect(result.status, result.stderr).toBe(0)
  const sandbox = JSON.parse(result.stdout) as UpJson
  started.push(sandbox)
  return sandbox
}

async function bothExit(sandbox: UpJson): Promise<{ hub: boolean; t3: boolean }> {
  const deadline = Date.now() + EXIT_WITHIN_MS
  while (Date.now() < deadline && (alive(sandbox.hubPid) || alive(sandbox.t3Pid))) await new Promise((resolve) => setTimeout(resolve, 100))
  return { hub: !alive(sandbox.hubPid), t3: !alive(sandbox.t3Pid) }
}

describe('sandbox children exit without `sandbox down` (#362)', () => {
  it('removing the state directory ends both the hub and the fake T3 within 10 s', async () => {
    const sandbox = up()
    expect(alive(sandbox.hubPid) && alive(sandbox.t3Pid)).toBe(true)
    rmSync(sandbox.stateDir, { recursive: true, force: true })
    expect(await bothExit(sandbox)).toEqual({ hub: true, t3: true })
  }, 30_000)

  it('DOCKETSHIP_SANDBOX_IDLE_MS=1500 ends both with no requests within 10 s', async () => {
    const sandbox = up({ DOCKETSHIP_SANDBOX_IDLE_MS: '1500' })
    expect(await bothExit(sandbox)).toEqual({ hub: true, t3: true })
  }, 30_000)

  it('requests to the hub reset its idle clock: a hub polled every second outlives a 3 s limit, then exits once the polling stops', async () => {
    const sandbox = up({ DOCKETSHIP_SANDBOX_IDLE_MS: '3000' })
    const state = JSON.parse(spawnSync(process.execPath, [cli, 'sandbox', 'status', '--json', '--dir', sandbox.stateDir], { env, cwd: work, encoding: 'utf8' }).stdout) as { hub: { url: string; token: string } }
    const pollUntil = Date.now() + 6_000
    while (Date.now() < pollUntil) {
      await fetch(`${state.hub.url}/api/rows?%24limit=1`, { headers: { authorization: `Bearer ${state.hub.token}` } })
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
    expect(alive(sandbox.hubPid)).toBe(true)
    expect(await bothExit(sandbox)).toEqual({ hub: true, t3: true })
  }, 40_000)
})
