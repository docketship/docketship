import { useState, type JSX } from 'react'
import { TIERS, foldLine, type BugList, type ListedBug, type Tier } from '../../core/bug-budget.js'

const TIER_WORD: Record<Tier, string> = { 'stops-all': 'stops everything', 'stops-project': 'stops a project', broken: 'broken feature', rough: 'rough edge' }
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

export interface BugListViewProps {
  list: BugList
  now: number
  /** The owner picked a tier for `bug`; the caller writes the labels ({@link retierLabels}). */
  onRetier: (bug: ListedBug, tier: Tier) => void
}

/** `8 d` from one day up, else `5 h`. */
function ageLabel(createdAt: string, now: number): string {
  const age = Math.max(0, now - Date.parse(createdAt))
  return age >= DAY_MS ? `${Math.floor(age / DAY_MS)} d` : `${Math.floor(age / HOUR_MS)} h`
}

/** `r#12` for `story:o/r#12`: the short repo name and the number. */
function refOf(bug: Pick<ListedBug, 'key' | 'number'>): string {
  const repo = /^[^:]*:[^/]+\/([^#]+)#/.exec(bug.key)?.[1]
  return repo === undefined ? `#${bug.number}` : `${repo}#${bug.number}`
}

/** The owner, 2026-11-25: a flagged-card issue's title starts `Flagged card: owner/repo#n `; the row reads it as the card it flags. */
function titleOf(title: string): string {
  const flagged = /^Flagged card: [^/\s]+\/(\S+) (.*)$/s.exec(title)
  return flagged === null ? title : `card ${flagged[1]} rendered wrong: ${flagged[2]}`
}

function BugRow({ bug, now, onRetier }: { bug: ListedBug; now: number; onRetier: BugListViewProps['onRetier'] }): JSX.Element {
  const [open, setOpen] = useState(false)
  const fill = bug.view.used === null ? 0 : Math.min(1, bug.view.used)
  return (
    <li className="bug-row">
      <span className="bug-tier">{TIER_WORD[bug.tier]}</span>
      <a className="bug-title" href={bug.url} target="_blank" rel="noreferrer">{refOf(bug)} {titleOf(bug.title)}</a>
      <span className="bug-age">{ageLabel(bug.createdAt, now)}</span>
      <span className={`bug-bar bug-bar-${bug.view.bar}`} role="img" aria-label={bug.view.used === null ? 'no budget' : `${Math.round(bug.view.used * 100)}% of budget`}>
        <span className="bug-bar-fill" style={{ width: `${Math.round(fill * 100)}%` }} />
      </span>
      {/* The owner, 2026-11-25: "no fix yet" is every row's state; the row names only a running or failed fix. */}
      {bug.fixState === 'no fix yet' ? null : <span className="bug-fix">{bug.fixState}</span>}
      <span className="bug-retier">
        <button type="button" className="bug-retier-link" aria-expanded={open} onClick={() => setOpen(!open)}>re-tier</button>
        {open && (
          <span className="bug-menu" role="menu">
            {TIERS.map((tier) => (
              <button key={tier} type="button" role="menuitem" className="bug-menu-item" onClick={() => { setOpen(false); onRetier(bug, tier) }}>{TIER_WORD[tier]}</button>
            ))}
          </span>
        )}
      </span>
    </li>
  )
}

/**
 * docketship#2954 (reqts/picker-home-redesign.md, piece 5): the bugs the home lists, each with its tier, age, budget bar, fix state and a re-tier link,
 * then one fold line for the bugs inside budget. The caller builds `list` with `bugList` and writes the labels `retierLabels` returns.
 */
export function BugListView({ list, now, onRetier }: BugListViewProps): JSX.Element | null {
  const fold = foldLine({ hidden: list.hidden, found: list.found, fixed: list.fixed })
  if (list.listed.length === 0 && fold === null) return null
  return (
    <section className="bug-list" aria-label="Bugs">
      {list.listed.length > 0 && (
        <ul className="bug-rows">
          {list.listed.map((bug) => <BugRow key={bug.key} bug={bug} now={now} onRetier={onRetier} />)}
        </ul>
      )}
      {fold !== null && <p className="bug-fold">{fold}</p>}
    </section>
  )
}
