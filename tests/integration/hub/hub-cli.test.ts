// `docketship hub sandbox|get|call`, run as a child process of the real tsup build against a sandbox hub.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { builtCliPath } from '../../helpers/built-cli.js'

const repo = join(import.meta.dirname, '..', '..', '..')
let cli = ''
// docketship#3: the children read `~/.config/docketship/env`, where a machine's own `DOCKETSHIP_API_TOKEN` outranks the sandbox's `DOCKETSHIP_HUB_TOKEN`; an empty HOME keeps the run independent of the machine.
const home = mkdtempSync(join(tmpdir(), 'hub-cli-home-'))

/** The real build, shared with every other test and run on the same sources. */
beforeAll(() => {
  cli = builtCliPath()
}, 180_000)

const children = new Set<ChildProcess>()
const sandboxes: Array<{ pid: number; stateDir: string }> = []
afterAll(() => {
  rmSync(home, { recursive: true, force: true })
  for (const child of children) if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) process.kill(child.pid, 'SIGKILL')
  // A sandbox that was killed (or orphaned) leaves its state directory; the reported path says which one is ours.
  for (const { pid, stateDir } of sandboxes) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
    rmSync(stateDir, { recursive: true, force: true })
  }
})

interface Finished {
  code: number | null
  stdout: string
  stderr: string
}
interface Running {
  child: ChildProcess
  stdout(): string
  exited: Promise<Finished>
}

function start(args: string[], env: Record<string, string> = {}): Running {
  const child = spawn(process.execPath, [cli, ...args], { cwd: repo, env: { PATH: process.env.PATH ?? '', HOME: home, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  children.add(child)
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
  const exited = new Promise<Finished>((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })))
  return { child, stdout: () => stdout, exited }
}

/** Polls until `read` returns a value. A process that exits first fails the wait at once; a hang is bounded by vitest's own test or hook timeout, not by a deadline here. */
async function until<T>(read: () => T | undefined, what: string, exited?: Promise<Finished>): Promise<T> {
  let gone: Finished | undefined
  void exited?.then((finished) => (gone = finished))
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (gone) throw new Error(`exited with code ${gone.code} before ${what}: ${gone.stderr}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

interface Sandbox {
  url: string
  token: string
  pid: number
  stateDir: string
}
async function startSandbox(): Promise<{ run: Running; sandbox: Sandbox }> {
  const run = start(['hub', 'sandbox', '--json'])
  const line = await until(() => run.stdout().split('\n').find((l) => l.startsWith('{')), 'the sandbox JSON line', run.exited)
  const sandbox: Sandbox = JSON.parse(line)
  sandboxes.push({ pid: sandbox.pid, stateDir: sandbox.stateDir })
  return { run, sandbox }
}

const listens = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' })
    socket.on('connect', () => (socket.destroy(), resolve(true)))
    socket.on('error', () => resolve(false))
  })

describe('docketship hub', () => {
  // One sandbox serves every test that only calls it, so each of those tests costs one CLI start, not a sandbox start plus its calls.
  let shared: { run: Running; sandbox: Sandbox }
  beforeAll(async () => {
    shared = await startSandbox()
  })

  it('lists the fixture threads with `hub get`', async () => {
    const { run, sandbox } = shared
    expect(sandbox.pid).toBe(run.child.pid)
    const listed = await start(['hub', 'get', '/api/threads'], { DOCKETSHIP_HUB_URL: sandbox.url, DOCKETSHIP_HUB_TOKEN: sandbox.token }).exited
    expect(listed.code).toBe(0)
    const page: { total: number } = JSON.parse(listed.stdout)
    expect(page.total).toBeGreaterThanOrEqual(2)
  })

  it('reads --url and --token from flags, which win over the environment', async () => {
    const { sandbox } = shared
    const viaFlags = await start(['hub', 'get', '/api/system', '--url', sandbox.url, '--token', sandbox.token]).exited
    expect(viaFlags.code).toBe(0)
    expect(JSON.parse(viaFlags.stdout)).toMatchObject({ ok: true })
  })

  it('settles a fixture thread with `hub call`', async () => {
    const { sandbox } = shared
    const env = { DOCKETSHIP_HUB_URL: sandbox.url, DOCKETSHIP_HUB_TOKEN: sandbox.token }
    const listed = await start(['hub', 'get', '/api/threads'], env).exited
    const page: { data: Array<{ threadId: string }> } = JSON.parse(listed.stdout)
    const id = page.data[0]?.threadId ?? ''
    expect(id).not.toBe('')

    const settled = await start(['hub', 'call', `threads/${id}:settle`], env).exited
    expect(settled.code).toBe(0)
    // A settle answers with the thread record, as `GET /api/threads/{id}` serves it.
    expect(JSON.parse(settled.stdout)).toMatchObject({ threadId: id })
  })

  it('prints the NotAuthenticated body and a hint, and exits 1, on a wrong token', async () => {
    const { sandbox } = shared
    const bad = await start(['hub', 'get', '/api/threads', '--url', sandbox.url, '--token', 'wrong']).exited
    expect(bad.code).toBe(1)
    expect(bad.stderr).toContain('NotAuthenticated')
    expect(bad.stderr).toContain('hint: pass --token or set DOCKETSHIP_API_TOKEN')
  })

  it('prints the service-list hint, and exits 1, for a path with no service', async () => {
    const { sandbox } = shared
    const missing = await start(['hub', 'get', '/api/nothing', '--url', sandbox.url, '--token', sandbox.token]).exited
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain('hint: list services with `docketship hub get /api/system`')
  })

  it('prints the no-such-verb hint, and exits 1, for a verb the service does not declare', async () => {
    const { sandbox } = shared
    const verb = await start(['hub', 'call', 'system:bogus', '--url', sandbox.url, '--token', sandbox.token]).exited
    expect(verb.code).toBe(1)
    expect(verb.stderr).toContain('hint: this service declares no such verb')
  })

  it('stops on SIGTERM: the port stops listening and the state directory is gone', async () => {
    const { run, sandbox } = await startSandbox()
    const port = Number(new URL(sandbox.url).port)
    expect(await listens(port)).toBe(true)
    expect(existsSync(sandbox.stateDir)).toBe(true)

    run.child.kill('SIGTERM')
    const finished = await run.exited
    expect(finished.code).toBe(0)
    expect(await listens(port)).toBe(false)
    expect(existsSync(sandbox.stateDir)).toBe(false)
  }, 30_000)

  it('exits 1 with a hint, and no module-loading error, when the hub is unreachable', async () => {
    const result = await start(['hub', 'get', '/api/system', '--url', 'http://127.0.0.1:9', '--token', 'x']).exited
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('hint: start a hub with `docketship hub sandbox`')
    expect(result.stderr).not.toContain('Dynamic require')
    expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND')
  }, 30_000)

  it('answers a call with no verb with a 405 and the verb hint', async () => {
    const { sandbox } = shared
    const result = await start(['hub', 'call', 'system', '--url', sandbox.url, '--token', sandbox.token]).exited
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('MethodNotAllowed')
    expect(result.stderr).toContain('hint: this service declares no such verb')
  })

  it('stops its hub and removes its state directory when its parent is killed', async () => {
    // An intermediate process starts the sandbox, so killing it orphans the sandbox the way a dead shell or thread would.
    const script = `const { spawn } = require('node:child_process'); const c = spawn(process.execPath, [process.argv[1], 'hub', 'sandbox', '--json'], { stdio: ['ignore', 'pipe', 'inherit'] }); c.stdout.pipe(process.stdout)`
    const parent = spawn(process.execPath, ['-e', script, cli], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    parent.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()))
    const line = await until(() => out.split('\n').find((l) => l.startsWith('{')), 'the orphan sandbox JSON line')
    const sandbox: Sandbox = JSON.parse(line)
    sandboxes.push({ pid: sandbox.pid, stateDir: sandbox.stateDir })
    const port = Number(new URL(sandbox.url).port)
    expect(await listens(port)).toBe(true)
    if (parent.pid === undefined) throw new Error('the intermediate process has no pid')
    process.kill(parent.pid, 'SIGKILL')
    await until(() => (existsSync(sandbox.stateDir) ? undefined : true), 'the orphan sandbox to remove its state directory')
    expect(await listens(port)).toBe(false)
  }, 30_000)
})
