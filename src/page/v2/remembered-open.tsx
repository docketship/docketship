import { createContext, useCallback, useContext, useState, type JSX, type ReactNode } from 'react'
import { defaultStorage } from '../page-state.js'
import type { Storage } from '../project-select.js'
import { st } from './frame.js'

// docketship#5473 (interface rule 7): a fold or an Advanced expander remembers whether the viewer opened it. The viewer's browser holds the answer under `picker.v2.open.<id>`; a page that
// passes its prefs storage through `RememberOpenProvider` reads and writes that one, and every other mount reads the browser's.

const RememberOpenContext = createContext<Storage | null>(null)
export const RememberOpenProvider = ({ store, children }: { store: Storage; children: ReactNode }): JSX.Element => <RememberOpenContext.Provider value={store}>{children}</RememberOpenContext.Provider>

const keyOf = (id: string): string => `picker.v2.open.${id}`

function readOpen(store: Storage | null, id: string, fallback: boolean): boolean {
  try {
    const held = (store ?? defaultStorage()).getItem(keyOf(id))
    return held === '1' ? true : held === '0' ? false : fallback
  } catch {
    return fallback
  }
}

/** One open flag, `fallback` (closed) until the viewer sets it, kept in the viewer's storage (`held`, else the provider's, else the browser's). A storage that throws leaves the flag in memory only. */
export function useRememberedOpen(id: string, held?: Storage, fallback = false): [boolean, (next: boolean) => void] {
  const provided = useContext(RememberOpenContext)
  const store = held ?? provided
  const [open, setOpen] = useState(() => readOpen(store, id, fallback))
  const set = useCallback((next: boolean): void => {
    setOpen(next)
    try {
      ;(store ?? defaultStorage()).setItem(keyOf(id), next ? '1' : '0')
    } catch {
      // The flag stays in memory for this mount.
    }
  }, [store, id])
  return [open, set]
}

/** The one "Advanced" expander of a card or section: collapsed until the viewer opens it, open when `forceOpen` holds (a refused field sits inside). `what` completes the button's name: "Advanced thread limits". */
export function Advanced({ id, what, forceOpen, children }: { id: string; what: string; forceOpen?: boolean; children: ReactNode }): JSX.Element {
  const [open, setOpen] = useRememberedOpen(`advanced.${id}`)
  const shown = open || forceOpen === true
  return (
    <div data-advanced={id} style={st('margin-top: 10px')}>
      <button type="button" className="v2-ghost" aria-expanded={shown} aria-label={`Advanced ${what}`} onClick={() => setOpen(!shown)}>
        {shown ? '▾' : '▸'} ADVANCED
      </button>
      {shown ? <div style={st('margin-top: 6px')}>{children}</div> : null}
    </div>
  )
}
