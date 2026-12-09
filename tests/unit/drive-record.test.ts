// docketship#1092: `docketship drive record start|stop` and the recorder `sandbox down` stops, driven at the CLI main boundary. The
// recorder child the tests spawn is a plain node process that writes the ready file, answers a stop request file with a fake video and
// dies on SIGTERM, so no test opens Chromium; the real Chromium run is the story's `cmd:` evidence.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPorts, ports, type Ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import { recordMain } from '../../src/sandbox/drive-record.js'
import { sandboxMain } from '../../src/sandbox/sandbox-cli.js'
import { readState, writeState, type SandboxState } from '../../src/sandbox/state.js'
import { tmpDir } from '../helpers/tmp.js'

/** Watches for `recorder.stop`, writes the "video" it names, and cleans up its ready file — what the real recorder child does around its browser. */
const RECORDER_SCRIPT = `
const fs = require('fs'), path = require('path')
const dir = process.argv[1]
fs.writeFileSync(path.join(dir, 'recorder.ready'), JSON.stringify({ pid: process.pid }))
const poll = setInterval(() => {
  try {
    const stop = JSON.parse(fs.readFileSync(path.join(dir, 'recorder.stop'), 'utf8'))
    clearInterval(poll)
    fs.mkdirSync(path.dirname(stop.path), { recursive: true })
    fs.writeFileSync(stop.path, 'RIFFfake-webm')
    fs.rmSync(path.join(dir, 'recorder.ready'), { force: true })
    fs.rmSync(path.join(dir, 'recorder.stop'), { force: true })
    process.exit(0)
  } catch { /* not asked to stop yet */ }
}, 25)
`

// The harness ports refuse every subprocess; `isSandboxProcess` reads a pid's command line with `/bin/ps`, so this file lets that one binary through.
let harnessPorts: Ports | undefined
beforeAll(() => {
  const real = createPorts()
  const base = { ...ports() }
  harnessPorts = installPorts({
    ...base,
    env: { ...base.env, runSync: (file, args, opts) => (file === '/bin/ps' ? real.env.runSync(file, args, opts) : base.env.runSync(file, args, opts)) },
  })
})

const work = tmpDir('drive-record-test-')
const children: ChildProcess[] = []
afterAll(() => {
  if (harnessPorts !== undefined) installPorts(harnessPorts)
  for (const child of children) {
    try {
      child.kill('SIGKILL')
    } catch {
      // already gone
    }
  }
})

const stateOf = (stateDir: string): SandboxState => ({
  stateDir,
  startedAt: new Date().toISOString(),
  hub: { pid: process.pid, port: 4567, url: 'http://127.0.0.1:4567', token: 'sandbox-token', password: 'sandbox-password' },
  t3: { pid: null, port: 4568, url: 'http://127.0.0.1:4568' },
})

/** Makes the state directory and writes its `sandbox.json`. */
const seed = (stateDir: string, state: SandboxState = stateOf(stateDir)): void => {
  mkdirSync(stateDir, { recursive: true })
  writeState(state)
}

interface Io {
  out: string[]
  err: string[]
}

const ioOf = (stateDir: string): { io: Parameters<typeof recordMain>[1]; lines: Io } => {
  const lines: Io = { out: [], err: [] }
  return {
    lines,
    io: {
      out: (line) => lines.out.push(line),
      err: (line) => lines.err.push(line),
      cliPath: 'unused-in-tests',
      env: { DOCKETSHIP_SANDBOX_DIR: stateDir } as NodeJS.ProcessEnv,
      spawnRecorder: (dir: string) => {
        const child = spawn(process.execPath, ['-e', RECORDER_SCRIPT, dir], { stdio: 'ignore' })
        children.push(child)
        return child.pid ?? -1
      },
    },
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const psNames = (pid: number, stateDir: string): boolean => {
  try {
    return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).includes(stateDir)
  } catch {
    return false
  }
}

const untilSync = (done: () => boolean, ms = 5_000): boolean => {
  const stop = Date.now() + ms
  while (Date.now() < stop) {
    if (done()) return true
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
  }
  return done()
}

/** A dead pid, from a child that has already exited. */
const deadPid = async (): Promise<number> => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  const pid = child.pid ?? -1
  await new Promise<void>((resolve) => child.once('exit', resolve))
  return pid
}

describe('drive record (#1092)', () => {
  it('start and stop without a sandbox error with the sandbox hint', async () => {
    const missing = join(work, 'no-sandbox')
    const first = ioOf(missing)
    expect(await recordMain(['start'], first.io)).toBe(1)
    expect(first.lines.err.join('\n')).toContain('no sandbox is up')

    const stateDir = join(work, 'stop-without-recorder')
    seed(stateDir)
    const second = ioOf(stateDir)
    expect(await recordMain(['stop', join(work, 'out.webm')], second.io)).toBe(1)
    expect(second.lines.err.join('\n')).toContain('no recorder is running')
  })

  it('start spawns a recorder, records its pid in sandbox.json, and a second start refuses', async () => {
    const stateDir = join(work, 'start')
    seed(stateDir)
    const { io, lines } = ioOf(stateDir)
    expect(await recordMain(['start'], io)).toBe(0)
    const pid = readState(stateDir)?.recorder?.pid ?? -1
    expect(lines.out.join('\n')).toContain(`recorder started (pid ${pid})`)
    expect(alive(pid)).toBe(true)
    expect(existsSync(join(stateDir, 'recorder.ready'))).toBe(true)

    const again = ioOf(stateDir)
    expect(await recordMain(['start'], again.io)).toBe(1)
    expect(again.lines.err.join('\n')).toContain('already running')
  })

  it('start with a stale recorder pid cleans it up and starts a new one', async () => {
    const stateDir = join(work, 'stale')
    const state = stateOf(stateDir)
    seed(stateDir, { ...state, recorder: { pid: await deadPid() } })
    const { io } = ioOf(stateDir)
    expect(await recordMain(['start'], io)).toBe(0)
    const pid = readState(stateDir)?.recorder?.pid ?? -1
    expect(alive(pid)).toBe(true)
  })

  it('stop asks the recorder for the target path, waits for the video, and clears the recorded pid', async () => {
    const stateDir = join(work, 'stop')
    seed(stateDir)
    const { io } = ioOf(stateDir)
    expect(await recordMain(['start'], io)).toBe(0)
    const pid = readState(stateDir)?.recorder?.pid ?? -1

    const target = join(work, 'click.webm')
    expect(await recordMain(['stop', target], io)).toBe(0)
    expect(existsSync(target)).toBe(true)
    expect(readFileSync(target, 'utf8')).toContain('RIFF')
    expect(psNames(pid, stateDir)).toBe(false)
    expect(readState(stateDir)?.recorder).toBeUndefined()
    expect(existsSync(join(stateDir, 'recorder.ready'))).toBe(false)
    expect(existsSync(join(stateDir, 'recorder.stop'))).toBe(false)
  })

  it('stop whose recorder already died errors and clears the stale pid', async () => {
    const stateDir = join(work, 'stop-dead')
    const state = stateOf(stateDir)
    seed(stateDir, { ...state, recorder: { pid: await deadPid() } })
    const { io, lines } = ioOf(stateDir)
    expect(await recordMain(['stop', join(work, 'never.webm')], io)).toBe(1)
    expect(lines.err.join('\n')).toContain('no recorder is running')
    expect(readState(stateDir)?.recorder).toBeUndefined()
  })

  it('sandbox down stops a recorder by its recorded pid', async () => {
    // `down` removes only a state directory whose basename carries the sandbox prefix, so the test's directory carries it too.
    const stateDir = join(work, 'docketship-sandbox-down')
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)', stateDir], { stdio: 'ignore' })
    children.push(child)
    const exited = new Promise<void>((resolve) => child.once('exit', resolve))
    const pid = child.pid ?? -1
    // The recorder's command line names the stateDir, as the real child's `--dir` does; that is what makes the pid safe to signal.
    seed(stateDir, { ...stateOf(stateDir), recorder: { pid } })
    const { io, lines } = ioOf(stateDir)
    // `stopPid` only signals a pid whose command line names the stateDir; wait until the child has exec'd and `ps` can see it.
    const visible = untilSync(() => alive(pid) && psNames(pid, stateDir))
    expect(visible, 'the fake recorder never showed up in ps').toBe(true)
    expect(await sandboxMain(['down'], io)).toBe(0)
    expect(lines.out.join('\n')).toContain(`recorder pid ${pid} stopped`)
    // A just-killed child can stay a zombie under the vitest worker, where `kill(pid, 0)` still answers; the pid is gone when
    // `ps` no longer shows a command for it — the same check `stopPid` itself makes before it signals.
    await exited
    expect(psNames(pid, stateDir)).toBe(false)
    expect(existsSync(stateDir)).toBe(false)
  }, 30_000)
})
