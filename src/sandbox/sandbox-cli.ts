// docketship#947, #2801: `docketship sandbox up|down|status|t3 stop|t3 start`. `up` starts two child processes (the fake T3, then the hub that serves the picker page over
// the fixture graph) on a throwaway state directory and spare ports; the other commands find them again through the directory's `sandbox.json` and stop them by recorded pid.
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { ports } from '../ports/index.js'
import { seedSandboxDir, sandboxPaths } from './fixtures.js'
import {
  SANDBOX_DIR_PREFIX, clearPointer, isSandboxProcess, readPointer, readState, resolveStateDir, sandboxExists, writePointer, writeState, type SandboxState,
} from './state.js'

export interface SandboxIo {
  out(line: string): void
  err(line: string): void
  /** The path of the `cli.js` the children run. */
  cliPath: string
  env: NodeJS.ProcessEnv
  /** docketship#2635: aborting `up` stops the children it started and removes its state directory, then rejects with the signal's reason. */
  signal?: AbortSignal
}

const USAGE = 'usage: docketship sandbox up [--json] | down [--dir <stateDir>] | status [--json] [--dir <stateDir>] | t3 stop|start [--dir <stateDir>]'
const READY_WAIT_MS = 20_000
const ROWS_WAIT_MS = 30_000
const STOP_WAIT_MS = 10_000
/** The fewest rows the fixture graph yields: one epic and its stories. */
const FIXTURE_ROW_COUNT = 4

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The only variables a sandbox child gets. HOME is inside the sandbox, so a default under `~` never reaches this machine's T3 or picker config; PATH lacks `gh`. */
function childEnv(stateDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    HOME: sandboxPaths(stateDir).home,
    PATH: '/usr/bin:/bin',
    ...(env.TMPDIR === undefined ? {} : { TMPDIR: env.TMPDIR }),
    NODE_NO_WARNINGS: '1',
    DOCKETSHIP_SANDBOX: '1',
    // docketship#362: the idle limit the children's watchdog reads.
    ...(env.DOCKETSHIP_SANDBOX_IDLE_MS === undefined ? {} : { DOCKETSHIP_SANDBOX_IDLE_MS: env.DOCKETSHIP_SANDBOX_IDLE_MS }),
    GIT_AUTHOR_NAME: 'sandbox', GIT_AUTHOR_EMAIL: 'sandbox@example.com', GIT_COMMITTER_NAME: 'sandbox', GIT_COMMITTER_EMAIL: 'sandbox@example.com',
  }
}

function spawnChild(io: SandboxIo, stateDir: string, command: string, extra: string[], log: string): number {
  return ports().env.spawnDetached(process.execPath, [io.cliPath, 'sandbox', command, '--dir', stateDir, ...extra], { env: childEnv(stateDir, io.env), logPath: join(stateDir, log) })
}

export async function readyFile<T>(stateDir: string, name: string, pid: number, log: string, signal?: AbortSignal): Promise<T> {
  const stop = ports().clock.now() + READY_WAIT_MS
  while (ports().clock.now() < stop) {
    signal?.throwIfAborted()
    try {
      const ready = JSON.parse(readFileSync(join(stateDir, name), 'utf8')) as T & { pid: number }
      if (ready.pid === pid) return ready
    } catch {
      // not written yet
    }
    try {
      process.kill(pid, 0)
    } catch {
      break
    }
    await sleep(50)
  }
  const tail = (() => {
    try {
      return readFileSync(join(stateDir, log), 'utf8').trim().split('\n').slice(-5).join('\n')
    } catch {
      return ''
    }
  })()
  throw new Error(`sandbox ${name.replace('.ready', '')} did not start (pid ${pid}); ${log} ends:\n${tail}`)
}

async function waitForRows(url: string, token: string, signal?: AbortSignal): Promise<void> {
  const stop = ports().clock.now() + ROWS_WAIT_MS
  while (ports().clock.now() < stop) {
    signal?.throwIfAborted()
    try {
      const response = await ports().env.fetch(`${url}/api/rows?%24limit=1`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2_000) })
      if ((((await response.json()) as { total?: number }).total ?? 0) >= FIXTURE_ROW_COUNT) return
    } catch {
      // the hub is still deriving its first rows
    }
    await sleep(100)
  }
  throw new Error(`the sandbox hub at ${url} held no fixture rows after ${ROWS_WAIT_MS} ms`)
}

/**
 * #3420: sets the sandbox owner's password with the hub's bearer `token` (`POST /account/password`), so a person who opens the hub's URL has something to type on the sign-in form.
 * The hub is the sandbox's own, so no real owner's password is replaced.
 */
async function setSandboxPassword(url: string, token: string, password: string): Promise<void> {
  const response = await ports().env.fetch(new URL('/account/password', url).href, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
    signal: AbortSignal.timeout(5_000),
  })
  if (response.status !== 204) throw new Error(`the sandbox hub at ${url} refused its sign-in password (${response.status})`)
}

/** SIGTERM by pid, then SIGKILL after STOP_WAIT_MS. Only a live process whose command line names `stateDir` is signalled. */
async function stopPid(pid: number | null, stateDir: string): Promise<void> {
  if (pid === null || !isSandboxProcess(pid, stateDir)) return
  process.kill(pid, 'SIGTERM')
  const stop = ports().clock.now() + STOP_WAIT_MS
  while (ports().clock.now() < stop && isSandboxProcess(pid, stateDir)) await sleep(50)
  if (isSandboxProcess(pid, stateDir)) process.kill(pid, 'SIGKILL')
}

async function up(args: string[], io: SandboxIo): Promise<number> {
  const stateDir = mkdtempSync(join(tmpdir(), SANDBOX_DIR_PREFIX))
  const started: number[] = []
  try {
    io.signal?.throwIfAborted()
    seedSandboxDir(stateDir)
    const t3Pid = spawnChild(io, stateDir, 'run-fake-t3', [], 'fake-t3.log')
    started.push(t3Pid)
    const t3 = await readyFile<{ port: number }>(stateDir, 'fake-t3.ready', t3Pid, 'fake-t3.log', io.signal)
    const hubPid = spawnChild(io, stateDir, 'run-hub', ['--t3-port', String(t3.port)], 'hub.log')
    started.push(hubPid)
    const hub = await readyFile<{ port: number; url: string; token: string }>(stateDir, 'hub.ready', hubPid, 'hub.log', io.signal)
    await waitForRows(hub.url, hub.token, io.signal)
    const password = randomBytes(12).toString('hex')
    await setSandboxPassword(hub.url, hub.token, password)
    const state: SandboxState = {
      stateDir,
      startedAt: new Date(ports().clock.now()).toISOString(),
      hub: { pid: hubPid, port: hub.port, url: hub.url, token: hub.token, password },
      t3: { pid: t3Pid, port: t3.port, url: `http://127.0.0.1:${t3.port}` },
    }
    writeState(state)
    // A second `up` leaves the first sandbox the default: a bare `down` or `drive` must not act on another thread's sandbox.
    const current = readPointer()
    const isDefault = current === null || !sandboxExists(current) || !isSandboxProcess(readState(current)?.hub.pid ?? null, current)
    if (isDefault) writePointer(stateDir)
    if (args.includes('--json')) {
      io.out(JSON.stringify({ port: hub.port, url: hub.url, token: hub.token, password, stateDir, hubPid, t3Port: t3.port, t3Pid, default: isDefault }))
    } else {
      io.out(`sandbox hub ${hub.url} (pid ${hubPid})`)
      io.out(`sign in with password ${password}`)
      io.out(`fake T3 ${state.t3.url} (pid ${t3Pid})`)
      io.out(`stateDir ${stateDir}`)
      if (!isDefault) io.out(`another sandbox is the default; pass --dir ${stateDir} to sandbox and drive commands`)
    }
    return 0
  } catch (error) {
    for (const pid of started) if (isSandboxProcess(pid, stateDir)) process.kill(pid, 'SIGKILL')
    rmSync(stateDir, { recursive: true, force: true })
    throw error
  }
}

async function down(args: string[], io: SandboxIo): Promise<number> {
  const stateDir = resolveStateDir(args, io.env)
  const state = stateDir === null ? null : readState(stateDir)
  if (stateDir === null || state === null) {
    // #1945: `status` and every `drive` subcommand exit 1 in this state; `down` does too, so a script can tell a missing sandbox from a stopped one.
    io.err('no sandbox is up')
    return 1
  }
  await stopPid(state.hub.pid, stateDir)
  await stopPid(state.t3.pid, stateDir)
  // #1092: a recorder `drive record start` left running dies with the sandbox, by the pid its start recorded.
  const recorderPid = state.recorder?.pid ?? null
  await stopPid(recorderPid, stateDir)
  // The directory goes only when its name says a sandbox made it; `--dir` pointing at another directory never deletes it.
  if (basename(stateDir).startsWith(SANDBOX_DIR_PREFIX)) rmSync(stateDir, { recursive: true, force: true })
  clearPointer(stateDir)
  io.out(`sandbox down: hub pid ${state.hub.pid}${state.t3.pid === null ? '' : `, fake T3 pid ${state.t3.pid}`}${recorderPid === null ? '' : `, recorder pid ${recorderPid}`} stopped`)
  return 0
}

function requireSandbox(args: string[], io: SandboxIo): { stateDir: string; state: SandboxState } | null {
  const stateDir = resolveStateDir(args, io.env)
  const state = stateDir === null ? null : readState(stateDir)
  if (stateDir === null || state === null) {
    io.err('no sandbox is up: run `docketship sandbox up`, or pass --dir <stateDir>')
    return null
  }
  return { stateDir, state }
}

function status(args: string[], io: SandboxIo): number {
  const found = requireSandbox(args, io)
  if (found === null) return 1
  const { stateDir, state } = found
  const hubAlive = isSandboxProcess(state.hub.pid, stateDir)
  const t3Alive = isSandboxProcess(state.t3.pid, stateDir)
  if (args.includes('--json')) io.out(JSON.stringify({ ...state, hubAlive, t3Alive }))
  else io.out(`hub ${state.hub.url} ${hubAlive ? 'running' : 'stopped'}; fake T3 ${state.t3.url} ${t3Alive ? 'running' : 'stopped'}; stateDir ${stateDir}`)
  return 0
}

async function t3(action: string | undefined, args: string[], io: SandboxIo): Promise<number> {
  if (action !== 'stop' && action !== 'start') {
    io.err(USAGE)
    return 1
  }
  const found = requireSandbox(args, io)
  if (found === null) return 1
  const { stateDir, state } = found
  if (action === 'stop') {
    await stopPid(state.t3.pid, stateDir)
    writeState({ ...state, t3: { ...state.t3, pid: null } })
    io.out('fake T3 stopped')
    return 0
  }
  if (isSandboxProcess(state.t3.pid, stateDir)) {
    io.out(`fake T3 already running (pid ${state.t3.pid})`)
    return 0
  }
  rmSync(join(stateDir, 'fake-t3.ready'), { force: true })
  const pid = spawnChild(io, stateDir, 'run-fake-t3', ['--port', String(state.t3.port)], 'fake-t3.log')
  await readyFile(stateDir, 'fake-t3.ready', pid, 'fake-t3.log')
  writeState({ ...state, t3: { ...state.t3, pid } })
  io.out(`fake T3 started on ${state.t3.url} (pid ${pid})`)
  return 0
}

export async function sandboxMain(args: string[], io: SandboxIo): Promise<number> {
  const [command, ...rest] = args
  if (command === 'up') return up(rest, io)
  if (command === 'down') return down(rest, io)
  if (command === 'status') return status(rest, io)
  if (command === 't3') return t3(rest[0], rest.slice(1), io)
  io.err(USAGE)
  return 1
}
