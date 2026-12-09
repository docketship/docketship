import { useCallback, useEffect, useState, type JSX } from 'react'
import { browserNow } from '../../adapters/browser.js'
import type { BugList, ListedBug, Tier } from '../../core/bug-budget.js'
import { bugApi, type BugApi } from '../bug-api.js'
import { BugListView } from './bug-list.js'

export interface BugSectionProps {
  /** The repo whose bugs the section lists, `owner/repo`. */
  repo: string
  /** The hub reads and writes; the page's own by default. */
  api?: BugApi
  /** The clock the budget bars and ages read, in ms. Default: the browser's clock. */
  now?: () => number
  /** Called with the list each time it is read, so the page can count the bugs (docketship#2957). */
  onList?: (list: BugList) => void
}

/**
 * docketship#2980: the home's bug section. It reads `GET /api/bugs` for `repo`, hands the list and a re-tier handler to {@link BugListView}, and reads the list again after a re-tier.
 * A failed read keeps the last list; a failed re-tier says why under the list. The home's Needs you card holds one section per repo (docketship#2957).
 */
export function BugSection({ repo, api = bugApi, now = browserNow, onList }: BugSectionProps): JSX.Element | null {
  const [list, setList] = useState<BugList | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await api.load(repo)
      setList(next)
      onList?.(next)
    } catch {
      // The section is a status read; a failed poll leaves the last list up.
    }
  }, [api, repo, onList])
  useEffect(() => {
    void load()
  }, [load])
  const onRetier = useCallback(async (bug: ListedBug, tier: Tier): Promise<void> => {
    setProblem(null)
    try {
      await api.retier(bug, repo, tier)
    } catch (error) {
      setProblem(`Re-tier of #${bug.number} failed: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    await load()
  }, [api, repo, load])
  if (list === null) return null
  return (
    <>
      <BugListView list={list} now={now()} onRetier={(bug, tier) => void onRetier(bug, tier)} />
      {problem === null ? null : <p className="bug-problem" role="alert">{problem}</p>}
    </>
  )
}
