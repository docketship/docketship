// #413: an open row's log refetches when an action on that row settles. The page's action calls report here; the row's log listens.
import type { PageApi } from './page-state.js'

const listeners = new Set<(key: string) => void>()

/** Calls `listener` with the key of every row whose action settles from now on. Returns the unsubscribe. */
export function onRowActionSettled(listener: (key: string) => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/**
 * `api` with `act` (the hub's `POST <hub>/api/rows/<id>:<verb>`) reporting its row's key once it settles, accepted or refused. The caller gets
 * the action's own promise back, so a wrapped action settles on the same tick as an unwrapped one.
 */
export function reportSettledActions(api: PageApi): PageApi {
  const report = (key: string): void => {
    for (const listener of [...listeners]) listener(key)
  }
  return {
    ...api,
    act: (key, op, args) => {
      const result = api.act(key, op, args)
      void result.then(
        () => report(key),
        () => report(key),
      )
      return result
    },
  }
}
