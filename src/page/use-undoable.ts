import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

// One undo window for the ops that cannot be taken back with one more tap: a press holds the op for UNDO_MS, a press of Undo drops it, and anything else that ends the window
// (the timer, leaving the card, the page unmounting) commits it. The pages pass a short `ms` in tests.
// docketship#5466: `seconds` counts the window down once a second, so the banner reads "in 5s", "in 4s", ... "in 1s" instead of freezing at the full length.

/** How long a held press waits for an Undo before it is sent. */
export const UNDO_MS = 5000

/** How long "Close cancelled" stays after an Undo. */
const CANCELLED_SHOWN_MS = 4000

/** How often the countdown redraws. */
const TICK_MS = 1000

/** The hub ops that close an issue or a PR; a press on either goes through the window. */
export const UNDO_OPS: ReadonlySet<string> = new Set(['close', 'close-pr'])

interface UndoWindow {
  /** The button that was pressed. */
  id: string
  /** What the status line says is about to happen ("Closing acme/app#12"). */
  label: string
}

interface Held extends UndoWindow {
  /** Sends the op. Runs once: on the timer, on `flush`, or on unmount. */
  commit: () => void
  /** Runs when Undo drops the press. */
  cancel?: () => void
  /** What the note says after an Undo drops the press ("Restored acme/app#12"); the note reads "Cancelled" without it. */
  restored?: string
}

export interface Undoable {
  /** The press waiting for an Undo, or null. */
  pending: UndoWindow | null
  /** True after Undo dropped a press, until the next press or `flush`. */
  cancelled: boolean
  /** The whole seconds left in the window, for the status line; it counts down from the window's length and stays at 1 until the press is sent. */
  seconds: number
  /** The note after an Undo ("Restored acme/app#12"), or null when nothing was dropped. */
  cancelledNote: string | null
  /** Holds a press for the window. A press already held is committed first. */
  start: (held: Held) => void
  /** Drops the held press: no send. */
  undo: () => void
  /** Commits the held press now and clears the cancelled note. A no-op with nothing held. */
  flush: () => void
}

export function useUndoable(ms: number = UNDO_MS): Undoable {
  const [pending, setPending] = useState<UndoWindow | null>(null)
  const [cancelled, setCancelled] = useState<string | null>(null)
  const [ticks, setTicks] = useState(0)
  const held = useRef<Held | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const ticker = useRef<number | undefined>(undefined)
  const noteTimer = useRef<number | undefined>(undefined)

  const take = useCallback((): Held | null => {
    window.clearTimeout(timer.current)
    window.clearInterval(ticker.current)
    const h = held.current
    held.current = null
    return h
  }, [])

  const flush = useCallback((): void => {
    const h = take()
    window.clearTimeout(noteTimer.current)
    setCancelled(null)
    if (h === null) return
    setPending(null)
    h.commit()
  }, [take])

  const start = useCallback((next: Held): void => {
    flush()
    held.current = next
    setPending({ id: next.id, label: next.label })
    setTicks(0)
    timer.current = window.setTimeout(flush, ms)
    ticker.current = window.setInterval(() => setTicks((t) => t + 1), TICK_MS)
  }, [flush, ms])

  const undo = useCallback((): void => {
    const h = take()
    if (h === null) return
    setPending(null)
    setCancelled(h.restored ?? 'Cancelled')
    noteTimer.current = window.setTimeout(() => setCancelled(null), CANCELLED_SHOWN_MS)
    h.cancel?.()
  }, [take])

  // Leaving the page with a press held sends it: dropping it silently would lose a press the owner made.
  useEffect(() => () => { window.clearTimeout(noteTimer.current); take()?.commit() }, [take])

  const seconds = Math.max(1, Math.ceil((ms - ticks * TICK_MS) / 1000))
  return useMemo(() => ({ pending, cancelled: cancelled !== null, cancelledNote: cancelled, seconds, start, undo, flush }), [pending, cancelled, seconds, start, undo, flush])
}
