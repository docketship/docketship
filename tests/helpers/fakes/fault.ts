// #1070: the fault every fake port takes. One injector per fake decides what each call meets; the fake turns the verdict into the
// failure its real counterpart shows (a RunError from `gh`, a refused `fetch`, a locked sqlite file).
import { RunError } from '../../../src/ports/types.js'

export const FAULTS = ['up', 'down', 'slow', 'flapping', 'rate-limited', 'partial'] as const
export type Fault = (typeof FAULTS)[number]

/** `slow` is a verdict only from `next()`; `verdict()` and `verdictSync()` wait out the slowness and answer `ok`. */
export type Verdict = 'ok' | 'down' | 'slow' | 'rate-limited' | 'partial'

export interface FaultInjector {
  mode(): Fault
  set(fault: Fault): void
  /** Calls counted so far, whatever the verdict. */
  readonly calls: number
  /** Counts a call. `down` answers `down`; `flapping` answers `down` on the first call after `set` and every second call after; `slow` answers `slow` without waiting. */
  next(): Verdict
  /** `next()`, and for `slow` an awaited `slowMs` before `ok`. */
  verdict(): Promise<Exclude<Verdict, 'slow'>>
  /** `next()`, and for `slow` a blocked `slowMs` before `ok`, for ports that answer synchronously. */
  verdictSync(): Exclude<Verdict, 'slow'>
}

export function faultInjector({ fault = 'up', slowMs = 20 }: { fault?: Fault; slowMs?: number } = {}): FaultInjector {
  let mode: Fault = fault
  let calls = 0
  /** Calls since the fault was last set, so `flapping` starts down whenever it is set. */
  let phase = 0
  const next = (): Verdict => {
    calls += 1
    phase += 1
    switch (mode) {
      case 'up':
        return 'ok'
      case 'flapping':
        return phase % 2 === 1 ? 'down' : 'ok'
      default:
        return mode
    }
  }
  return {
    mode: () => mode,
    set(f) {
      mode = f
      phase = 0
    },
    get calls() {
      return calls
    },
    next,
    async verdict() {
      const v = next()
      if (v !== 'slow') return v
      await new Promise((resolve) => setTimeout(resolve, slowMs))
      return 'ok'
    },
    verdictSync() {
      const v = next()
      if (v !== 'slow') return v
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, slowMs)
      return 'ok'
    },
  }
}

/** What a `partial` answer keeps of a body: its first half. */
export const cut = (body: string): string => body.slice(0, Math.floor(body.length / 2))

/** The error `fetch` rejects with when nothing listens at the address. */
export function refusedFetch(host = '127.0.0.1:3773'): TypeError {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ECONNREFUSED ${host}`), { code: 'ECONNREFUSED' }) })
}

/** Turns a verdict into the Response a rate-limited or half-delivered HTTP service gives; `ok` returns `body` as scripted. */
export function httpAnswer(v: Exclude<Verdict, 'slow' | 'down'>, ok: () => Response | Promise<Response>, rateLimited: () => Response): Promise<Response> | Response {
  if (v === 'rate-limited') return rateLimited()
  if (v === 'ok') return ok()
  return Promise.resolve(ok()).then(async (res) => new Response(cut(await res.text()), { status: res.status, headers: res.headers }))
}

/** The `RunError` of a program that ran and failed, or did not start. */
export const failedRun = (message: string, stderr: string, code: number | string): RunError => new RunError(message, { stderr, code })
