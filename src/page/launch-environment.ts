import type { ActionOp } from '../core/model.js'
import { loadStartEnvironment, type EnvironmentOption } from './environment-pref.js'
import type { ActArgs } from './page-state.js'
import type { Storage } from './project-select.js'
import { repoOfKey } from './repo-filter.js'

/**
 * ENV-4 (#744): the ops that launch a thread, so the ones that carry `environmentId`. `usePickerPage` adds the Rows dropdown's choice to
 * these; `withStartEnvironment` adds the same saved choice for the pages that press them without a dropdown (the home's Stalled Start,
 * Needs' Answer and Review, the Priority row menu).
 */
export const LAUNCH_OPS: ReadonlySet<ActionOp> = new Set<ActionOp>(['start', 'start-now', 'start-new', 'start-attempts', 'answer', 'review'])

export interface StartEnvironmentDeps {
  loadProviders: (project: string) => Promise<{ environments?: EnvironmentOption[] }>
  /** The storage the Rows dropdown saves its choice in (the prefs mirror in `localStorage`). */
  storage: Storage
}

type Act<R> = (key: string, op: ActionOp, args?: ActArgs) => Promise<R>

/** `act` with the repo's saved Start environment added to every launch op, as a Rows press sends it. One environment, or a failed providers read, sends none. */
export function withStartEnvironment<R>(act: Act<R>, deps: StartEnvironmentDeps): Act<R> {
  const reads = new Map<string, Promise<readonly EnvironmentOption[]>>()
  const environmentsFor = (repo: string): Promise<readonly EnvironmentOption[]> => {
    let read = reads.get(repo)
    if (read === undefined) {
      read = deps.loadProviders(repo).then((p) => p.environments ?? [], () => { reads.delete(repo); return [] })
      reads.set(repo, read)
    }
    return read
  }
  return async (key, op, args) => {
    const repo = repoOfKey(key)
    // A press that already names its environment (the Rows dropdown) keeps it.
    if (!LAUNCH_OPS.has(op) || repo === '' || args?.environmentId !== undefined) return act(key, op, args)
    const options = await environmentsFor(repo)
    if (options.length < 2) return act(key, op, args)
    return act(key, op, { ...args, environmentId: loadStartEnvironment(deps.storage, repo, options) })
  }
}
