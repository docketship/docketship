// The /v2 pages' button feedback: a button that calls the hub shows a spinner and a busy word while its promise runs, "Done ✓" for a moment after it succeeds, and the error text beside it after it fails.
import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from 'react'

/** How long the "Done ✓" word stays on a button. */
const DONE_MS = 2_000
/** docketship#5462: how long a task may run before the button reads failed and unlocks. Slower than any hub call a button makes; a hung request cannot hold the button forever. */
export const BUSY_TIMEOUT_MS = 30_000

export type BusyPhase = 'idle' | 'busy' | 'done' | 'failed'

export interface Busy {
  phase: BusyPhase
  /** The failure text while `phase` is `failed`. */
  error: string | null
  /** Runs `task`; a rejection, an `{ ok: false, message }` answer or running past `timeoutMs` (the task's `signal` aborts then) is a failure. Answers true when the task succeeded; a press while one runs does nothing. */
  run: (task: (signal: AbortSignal) => Promise<unknown>) => Promise<boolean>
  /** Clears a failure, so its error text leaves the screen and the button reads idle again. Does nothing while a task runs. */
  reset: () => void
}

/** The text of a refused or failed answer: the `message` of an `{ ok: false }` answer, null for any other. */
export function failureOf(answer: unknown): string | null {
  if (typeof answer === 'object' && answer !== null && 'ok' in answer && answer.ok === false) return 'message' in answer && typeof answer.message === 'string' ? answer.message : 'the hub refused it'
  return null
}

/** docketship#5321: what `POST /api/env:ask-why` answers: the thread's id, and the T3 link that opens it (absent or null when the hub knows no T3 environment for the machine). */
export interface StartedThread {
  threadId: string
  threadUrl?: string | null
}

/** The page's call that starts a thread about a brief (`askWhy` of `src/page/env-api.ts`). */
export type AskWhy = (brief: string) => Promise<StartedThread>

/** The note after a thread started: `<label>: <id>`, and an "Open thread" link when the hub answered one. */
export function startedNote(label: string, started: StartedThread): ReactNode {
  const text = `${label}: ${started.threadId}`
  if (started.threadUrl === undefined || started.threadUrl === null || started.threadUrl === '') return text
  return <>{`${text} · `}<a href={started.threadUrl}>Open thread</a></>
}

/** Starts a thread about `brief` and puts what came of it in `setNote`. The answer is `{ ok: false, message }` on a failure, so a button can show it. */
export async function startThread(askWhy: AskWhy, brief: string, setNote: (note: ReactNode) => void): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    setNote(startedNote('Thread started', await askWhy(brief)))
    return { ok: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    setNote(`Couldn't start the thread: ${message}`)
    return { ok: false, message }
  }
}

export function useBusy(doneMs: number = DONE_MS, timeoutMs: number = BUSY_TIMEOUT_MS): Busy {
  const [state, setState] = useState<{ phase: BusyPhase; error: string | null }>({ phase: 'idle', error: null })
  const running = useRef(false)
  const alive = useRef(true)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inFlight = useRef<AbortController | null>(null)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (timer.current !== null) clearTimeout(timer.current)
      inFlight.current?.abort()
    }
  }, [])
  const run = useCallback(
    async (task: (signal: AbortSignal) => Promise<unknown>): Promise<boolean> => {
      if (running.current) return false
      running.current = true
      if (timer.current !== null) clearTimeout(timer.current)
      setState({ phase: 'busy', error: null })
      const controller = new AbortController()
      inFlight.current = controller
      let deadline: ReturnType<typeof setTimeout> | undefined
      const expired = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          controller.abort()
          reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`))
        }, timeoutMs)
      })
      let failed: string | null = null
      try {
        failed = failureOf(await Promise.race([task(controller.signal), expired]))
      } catch (error) {
        failed = error instanceof Error ? error.message : String(error)
      }
      clearTimeout(deadline)
      inFlight.current = null
      running.current = false
      if (!alive.current) return failed === null
      if (failed !== null) {
        setState({ phase: 'failed', error: failed })
      } else {
        setState({ phase: 'done', error: null })
        timer.current = setTimeout(() => setState({ phase: 'idle', error: null }), doneMs)
      }
      return failed === null
    },
    [doneMs, timeoutMs],
  )
  const reset = useCallback((): void => {
    if (!running.current) setState({ phase: 'idle', error: null })
  }, [])
  return { phase: state.phase, error: state.error, run, reset }
}

/** A button's content: the spinner and `busyText` while busy, the `doneText` with a check after success, otherwise `children`. String labels hold their idle width via `data-idle` so adjacent controls never shift. */
export function BusyLabel({ phase, busyText, doneText = 'Done', children }: { phase: BusyPhase; busyText: string; doneText?: string; children: string | JSX.Element }): JSX.Element {
  const content = phase === 'busy' ? <><span className="v2-spin" aria-hidden="true" />{busyText}</> : phase === 'done' ? <span className="v2-hitstop">{`${doneText} ✓`}</span> : children
  if (typeof children === 'string') return <span className="v2-busy-stack" data-idle={children}><span>{content}</span></span>
  return <>{content}</>
}

/** The failure text beside a button, red; nothing unless the press failed. */
export function BusyError({ phase, error }: { phase: BusyPhase; error: string | null }): JSX.Element | null {
  return phase === 'failed' && error !== null ? <span role="alert" className="v2-err">{error}</span> : null
}
