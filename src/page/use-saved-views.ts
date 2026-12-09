import { useCallback, useEffect, useRef, useState } from 'react'
import type { ViewSnapshot } from './page-state.js'
import type { ListedView, ViewsApi } from './views-api.js'

import { errorMessage } from '../util/errors.js'
export interface SavedViews {
  views: ListedView[]
  /** The last failed save, publish or delete; cleared by the next success. */
  error: string | null
  /** Resolves true once the hub took the change and the list was re-read; false after a failure (its text is in `error`). */
  save(name: string, snapshot: ViewSnapshot): Promise<boolean>
  remove(name: string, source?: ListedView['source']): Promise<boolean>
  publish(name: string): Promise<boolean>
  /** VIEWS-352 (#352): true once the viewer reads as a maintainer; false while unread, for any other role, and when the read fails. */
  canPublish: boolean
}

/** VIEWS-2 (#40): the saved-view list for the chip row. `api` absent: no list and no saving. */
export function useSavedViews(api: ViewsApi | undefined): SavedViews | null {
  const [views, setViews] = useState<ListedView[]>([])
  const [error, setError] = useState<string | null>(null)
  const [canPublish, setCanPublish] = useState(false)
  // A read or write that started later wins: an older one finishing last must not put back its list or clear a newer failure.
  const latest = useRef(0)
  const reload = useCallback(
    async (call: () => Promise<void>): Promise<boolean> => {
      if (api === undefined) return false
      const mine = ++latest.current
      try {
        await call()
        const list = await api.list()
        if (mine === latest.current) {
          setViews(list)
          setError(null)
        }
        return true
      } catch (e) {
        if (mine === latest.current) setError(errorMessage(e))
        return false
      }
    },
    [api],
  )
  useEffect(() => {
    void reload(async () => {})
  }, [reload])
  useEffect(() => {
    if (api === undefined) return
    let live = true
    api.viewer().then(
      (viewer) => live && setCanPublish(viewer.role === 'maintainer'),
      () => live && setCanPublish(false),
    )
    return () => {
      live = false
    }
  }, [api])
  if (api === undefined) return null
  return {
    views,
    error,
    save: (name, snapshot) => reload(() => api.save(name, snapshot)),
    remove: (name, source) => reload(() => api.remove(name, source)),
    publish: (name) => reload(() => api.publish(name)),
    canPublish,
  }
}
