// #1069: the one place a program is spawned. The GitHub, git, T3 app and Env adapters run their programs through these two functions.
import { execFile, spawn, spawnSync } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { createLineSplitter, createLineTail } from '../core/line-tail.ts'
import { RunError, type RunOptions, type RunResult } from '../ports/types.ts'

const commandLine = (file: string, args: readonly string[]): string => [file, ...args].join(' ')

/** How long an aborted process group has to exit on SIGTERM before it gets SIGKILL. docketship#363: `docker stop` waits 10 s for a container, so a test script's EXIT trap needs more than 10 s to stop its throwaway containers; 5 s killed the script first and leaked them. */
const ABORT_KILL_GRACE_MS = 15_000
const DEFAULT_MAX_BUFFER = 1024 * 1024

/**
 * docketship#2559: `runProgram` for a call with an abort signal. `execFile` cannot start the child in its own process group, so this spawns it detached; an abort (and a timeout or a full buffer, as `execFile` does)
 * signals the whole group, which reaches what a shell started and not only the shell. SIGKILL follows after a grace period if the group is still there.
 * docketship#4039: a call with `tailLines` also runs here, since `execFile` holds the whole output. It has no signal then, so the child stays in this process's group and a stop signals the child alone.
 */
function runStreaming(file: string, args: readonly string[], opts: RunOptions, signal: AbortSignal | undefined): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new RunError(`Command not started: ${commandLine(file, args)} (aborted)`, { killed: true }))
      return
    }
    const child = spawn(file, [...args], { detached: signal !== undefined, stdio: ['pipe', 'pipe', 'pipe'], ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }), ...(opts.env === undefined ? {} : { env: opts.env }) })
    const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER
    const out = stream()
    const err = stream()
    let stopped = false
    let settled = false
    let hardKill: NodeJS.Timeout | undefined
    let limitTimer: NodeJS.Timeout | undefined
    const killGroup = (name: NodeJS.Signals): void => {
      if (child.pid === undefined) return
      try {
        if (signal === undefined) child.kill(name)
        else process.kill(-child.pid, name)
      } catch {
        // The group is gone: nothing is left to signal.
      }
    }
    const stop = (): void => {
      if (stopped) return
      stopped = true
      killGroup('SIGTERM')
      hardKill = setTimeout(() => killGroup('SIGKILL'), ABORT_KILL_GRACE_MS)
      hardKill.unref()
    }
    const finish = (): boolean => {
      signal?.removeEventListener('abort', stop)
      if (limitTimer !== undefined) clearTimeout(limitTimer)
      if (hardKill !== undefined) clearTimeout(hardKill)
      const first = !settled
      settled = true
      return first
    }
    /** One output stream: the whole text, or its last `tailLines` lines. A stream that printed more than `maxBuffer` characters stops the child. */
    function stream() {
      const tail = opts.tailLines === undefined ? null : createLineTail(opts.tailLines)
      const lines = opts.onLine === undefined ? null : createLineSplitter(opts.onLine)
      let whole = ''
      let received = 0
      return {
        end: (): void => lines?.end(),
        push(chunk: string): void {
          received += chunk.length
          lines?.push(chunk)
          if (tail === null) whole += chunk
          else tail.push(chunk)
          if (received > maxBuffer) stop()
        },
        text: (): string => (tail === null ? whole : tail.text()),
        cut: (): number => tail?.cut() ?? 0,
      }
    }
    const detail = () => ({ stdout: out.text(), stderr: err.text() })
    const cutOf = (): { cutLines: number } | Record<string, never> => (opts.tailLines === undefined ? {} : { cutLines: out.cut() + err.cut() })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => out.push(chunk))
    child.stderr.on('data', (chunk: string) => err.push(chunk))
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (finish()) reject(new RunError(error.message, { ...detail(), ...cutOf(), ...(error.code === undefined ? {} : { code: error.code }), killed: false, signal: null }))
    })
    child.on('close', (code, exitSignal) => {
      if (!finish()) return
      out.end()
      err.end()
      if (!stopped && code === 0) {
        resolve({ ...detail(), ...cutOf() })
        return
      }
      reject(new RunError(`Command failed: ${commandLine(file, args)}\n${err.text()}`, { ...detail(), ...cutOf(), ...(stopped || code === null ? {} : { code }), killed: stopped, signal: exitSignal }))
    })
    signal?.addEventListener('abort', stop, { once: true })
    if (opts.timeoutMs !== undefined) limitTimer = setTimeout(stop, opts.timeoutMs)
    // stdin is closed (after `input`) so a program that reads it cannot hang. EPIPE (the program exited before reading) surfaces through the exit status.
    child.stdin.on('error', () => {})
    child.stdin.end(opts.input)
  })
}

export function runProgram(file: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  if (opts.signal !== undefined || opts.tailLines !== undefined || opts.onLine !== undefined) return runStreaming(file, args, opts, opts.signal)
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [...args],
      { encoding: 'utf8', ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }), ...(opts.env === undefined ? {} : { env: opts.env }), ...(opts.timeoutMs === undefined ? {} : { timeout: opts.timeoutMs }), ...(opts.maxBuffer === undefined ? {} : { maxBuffer: opts.maxBuffer }) },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ stdout, stderr })
          return
        }
        const failed = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null; code?: number | string }
        reject(
          new RunError(failed.message, {
            stdout,
            stderr,
            ...(failed.code === undefined || failed.code === null ? {} : { code: failed.code }),
            killed: failed.killed === true,
            signal: failed.signal ?? null,
          }),
        )
      },
    )
    // stdin is closed (after `input`) so a program that reads it cannot hang. EPIPE (the program exited before reading) surfaces through the exit status.
    child.stdin?.on('error', () => {})
    child.stdin?.end(opts.input)
  })
}

export function runProgramSync(file: string, args: readonly string[], opts: RunOptions = {}): RunResult {
  const result = spawnSync(file, [...args], {
    encoding: 'utf8',
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    ...(opts.env === undefined ? {} : { env: opts.env }),
    ...(opts.timeoutMs === undefined ? {} : { timeout: opts.timeoutMs }),
    ...(opts.maxBuffer === undefined ? {} : { maxBuffer: opts.maxBuffer }),
    ...(opts.input === undefined ? { stdio: ['ignore', 'pipe', 'pipe'] } : { input: opts.input }),
  })
  const stdout = result.stdout ?? ''
  const stderr = result.stderr ?? ''
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code
    const killed = code === 'ETIMEDOUT'
    throw new RunError(result.error.message, { stdout, stderr, ...(killed || code === undefined ? {} : { code }), killed, signal: result.signal })
  }
  if (result.signal !== null) throw new RunError(`Command failed: ${commandLine(file, args)} (terminated by ${result.signal})\n${stderr}`, { stdout, stderr, signal: result.signal })
  if (result.status !== 0) throw new RunError(`Command failed: ${commandLine(file, args)}\n${stderr}`, { stdout, stderr, ...(result.status === null ? {} : { code: result.status }) })
  return { stdout, stderr }
}

export function spawnDetachedProgram(file: string, args: readonly string[], opts: { env: NodeJS.ProcessEnv; logPath: string }): number {
  const fd = openSync(opts.logPath, 'a')
  try {
    const child = spawn(file, [...args], { detached: true, stdio: ['ignore', fd, fd], env: opts.env })
    child.unref()
    if (child.pid === undefined) throw new Error(`could not start ${commandLine(file, args)}`)
    return child.pid
  } finally {
    closeSync(fd)
  }
}
