import { copyFileSync, existsSync, fstatSync, renameSync, rmSync, statSync, truncateSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { errorMessage } from '../util/errors.js'
/** #576: a log over this size is rotated. */
const MAX_BYTES = 10 * 1024 * 1024
/** The live file plus its archives: `<log>`, `<log>.1`, `<log>.2`. */
const KEEP_FILES = 3
const CHECK_EVERY_MS = 60_000

/**
 * Copies `path` to `<path>.1` and truncates it to 0 bytes once it is over 10 MB, shifting older archives up and dropping
 * the one past the third file. Copy-truncate leaves launchd's open descriptor valid: launchd opens StandardOutPath and
 * StandardErrorPath with O_APPEND, so the next write lands at offset 0. A line written between the copy and the truncate is lost.
 */
export function rotateLog(path: string): boolean {
  if (!existsSync(path) || statSync(path).size <= MAX_BYTES) return false
  rmSync(`${path}.${KEEP_FILES - 1}`, { force: true })
  for (let generation = KEEP_FILES - 2; generation >= 1; generation--) {
    if (existsSync(`${path}.${generation}`)) renameSync(`${path}.${generation}`, `${path}.${generation + 1}`)
  }
  copyFileSync(path, `${path}.1`)
  truncateSync(path, 0)
  return true
}

export interface LogRotationTarget {
  home?: string
  stdoutFd?: number
  stderrFd?: number
  /** The process whose logs these are: `bridge` (default), `agent` or `hub`. The launchd files are `docketship-<name>.{stdout,stderr}.log`. */
  name?: string
}

/**
 * The launchd log files this process writes to: fd 1 and fd 2 count only when each is the regular file at
 * `~/.claude/conductor-state/docketship-bridge.{stdout,stderr}.log`. A terminal run matches neither.
 */
export function bridgeLogPaths({ home = homedir(), stdoutFd = 1, stderrFd = 2, name = 'bridge' }: LogRotationTarget = {}): string[] {
  const stateDir = join(home, '.claude', 'conductor-state')
  const candidates: [number, string][] = [
    [stdoutFd, join(stateDir, `docketship-${name}.stdout.log`)],
    [stderrFd, join(stateDir, `docketship-${name}.stderr.log`)],
  ]
  return candidates.flatMap(([fd, path]) => (isFdFile(fd, path) ? [path] : []))
}

function isFdFile(fd: number, path: string): boolean {
  try {
    const open = fstatSync(fd)
    const named = statSync(path)
    return open.isFile() && open.dev === named.dev && open.ino === named.ino
  } catch {
    return false
  }
}

/** Rotates the bridge's own launchd logs now and then once a minute; returns a handle that stops the timer. */
export function startLogRotation(target: LogRotationTarget = {}, warn: (message: string) => void = (message) => console.warn(message)): { stop(): void } {
  const paths = bridgeLogPaths(target)
  const rotateAll = () => {
    for (const path of paths) {
      try {
        rotateLog(path)
      } catch (error) {
        warn(`log rotation failed for ${path}: ${errorMessage(error)}`)
      }
    }
  }
  rotateAll()
  const timer = setInterval(rotateAll, CHECK_EVERY_MS)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}
