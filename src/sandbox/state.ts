// docketship#947: where a sandbox keeps what `sandbox down` and `drive` need to find it again. One `sandbox.json` per sandbox state directory,
// and a pointer file in the OS temp dir naming the sandbox that bare `sandbox` and `drive` commands act on.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ports } from '../ports/index.js'
import { writeJson } from '../state/json-file.js'

export interface SandboxState {
  stateDir: string
  startedAt: string
  /** #2801: the hub that serves the picker page; `token` is its bearer token. #3420: `password` is what a person types on its sign-in form; a `sandbox.json` an older build wrote has none. */
  hub: { pid: number; port: number; url: string; token: string; password?: string }
  /** `pid` is null while the fake T3 is stopped; `port` stays so `t3 start` listens on the same one. */
  t3: { pid: number | null; port: number; url: string }
  /** `docketship drive record start` records the recorder's pid here, so `record stop` and `sandbox down` find it again (#1092). */
  recorder?: { pid: number }
}

/** The directory prefix every sandbox state directory carries; `down` removes only a directory that has it. */
export const SANDBOX_DIR_PREFIX = 'docketship-sandbox-'

const stateFile = (stateDir: string): string => join(stateDir, 'sandbox.json')
const pointerFile = (): string => join(tmpdir(), 'docketship-sandbox-current')

export function readState(stateDir: string): SandboxState | null {
  try {
    return JSON.parse(readFileSync(stateFile(stateDir), 'utf8')) as SandboxState
  } catch {
    return null
  }
}

export function writeState(state: SandboxState): void {
  writeJson(stateFile(state.stateDir), state)
}

export function readPointer(): string | null {
  try {
    const dir = readFileSync(pointerFile(), 'utf8').trim()
    return dir === '' ? null : dir
  } catch {
    return null
  }
}

export function writePointer(stateDir: string): void {
  writeFileSync(pointerFile(), `${stateDir}\n`)
}

export function clearPointer(stateDir: string): void {
  if (readPointer() === stateDir) rmSync(pointerFile(), { force: true })
}

/** `--dir <path>`, then `DOCKETSHIP_SANDBOX_DIR`, then the pointer file; null when none names a sandbox. */
export function resolveStateDir(args: readonly string[], env: NodeJS.ProcessEnv): string | null {
  const at = args.indexOf('--dir')
  if (at !== -1 && args[at + 1] !== undefined) return args[at + 1] ?? null
  const fromEnv = env.DOCKETSHIP_SANDBOX_DIR
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  return readPointer()
}

/** True when `pid` is a live process whose command line names `stateDir`: a recycled pid does not count. */
export function isSandboxProcess(pid: number | null, stateDir: string): boolean {
  if (pid === null) return false
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    return ports().env.runSync('/bin/ps', ['-p', String(pid), '-o', 'command=']).stdout.includes(stateDir)
  } catch {
    return false
  }
}

export const sandboxExists = (stateDir: string): boolean => existsSync(stateFile(stateDir))
