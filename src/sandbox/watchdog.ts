// docketship#362: the exit rule of a sandbox's two detached children (`run-hub`, `run-fake-t3`). A test worker killed before `sandbox down` runs leaves both alive under PID 1;
// each child now ends itself when its `--dir` state directory is gone or when no HTTP request has arrived within the idle limit.
import { existsSync } from 'node:fs'
import { ports } from '../ports/index.js'

/** The idle limit when `DOCKETSHIP_SANDBOX_IDLE_MS` is unset or not a positive integer. */
const DEFAULT_SANDBOX_IDLE_MS = 30 * 60_000
/** How often a child checks its directory and its idle clock. */
const CHECK_MS = 500

export const SANDBOX_IDLE_ENV = 'DOCKETSHIP_SANDBOX_IDLE_MS'

/** `DOCKETSHIP_SANDBOX_IDLE_MS` as milliseconds; the default when the value is absent, zero, negative or not a whole number. */
export function sandboxIdleMs(raw: string | undefined): number {
  const parsed = raw === undefined ? NaN : Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SANDBOX_IDLE_MS
}

export interface SandboxWatchdog {
  /** Records one HTTP request: the idle clock starts again. */
  touch(): void
  stop(): void
}

/**
 * Calls `onExpire` once, with the reason, when `dir` no longer exists or when `idleMs` passes with no `touch()`. The interval keeps the event loop alive,
 * which the listener of both children already does.
 */
export function startSandboxWatchdog({ dir, idleMs, onExpire }: { dir: string; idleMs: number; onExpire: (reason: string) => void }): SandboxWatchdog {
  let lastRequestAt = ports().clock.now()
  let expired = false
  const expire = (reason: string): void => {
    if (expired) return
    expired = true
    clearInterval(timer)
    onExpire(reason)
  }
  const timer = setInterval(() => {
    if (!existsSync(dir)) return expire(`state directory ${dir} is gone`)
    if (ports().clock.now() - lastRequestAt >= idleMs) expire(`no request for ${idleMs} ms`)
  }, Math.min(CHECK_MS, idleMs))
  return { touch: () => void (lastRequestAt = ports().clock.now()), stop: () => clearInterval(timer) }
}
