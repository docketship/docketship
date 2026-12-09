// docketship#2350 (reqts/first-run-walkthrough.md): where the first-run walkthrough's sample story stands, read from the rows the hub holds. Pure: the hub passes the rows in.

/** The fields of a `PageRow` this reads. */
export interface StageRow {
  key: string
  kind: string
  url: string
  /** `owner/repo#N` of each issue a PR row closes. */
  closes: readonly string[]
  presentation: { section: string; label: string }
}

type WalkthroughStageName = 'filed' | 'ready' | 'running' | 'pr-open' | 'done'

interface WalkthroughStage {
  stage: WalkthroughStageName
  /** The story row's label, or the PR row's once a PR is open. */
  label: string
  /** The PR row that closes the story; null before one opens. */
  prUrl: string | null
}

const WAITING_FOR_ROW = 'Waiting for the hub to read GitHub'

/**
 * `filed` while no row names the story, `done` when its row reads done, `pr-open` while a PR row closes it, `running` while its thread runs, `ready` for every other section.
 * A PR row of another story is ignored. The repo compares case-insensitively, since a registry spells it one way and GitHub another.
 */
export function walkthroughStage(rows: readonly StageRow[], repo: string, number: number): WalkthroughStage {
  const ref = `${repo}#${number}`.toLowerCase()
  const story = rows.find((row) => row.kind === 'story' && row.key.toLowerCase() === `story:${ref}`)
  const pr = rows.find((row) => row.kind === 'pr' && row.closes.some((closed) => closed.toLowerCase() === ref))
  if (story === undefined) return pr === undefined ? { stage: 'filed', label: WAITING_FOR_ROW, prUrl: null } : { stage: 'pr-open', label: pr.presentation.label, prUrl: pr.url }
  if (story.presentation.section === 'done') return { stage: 'done', label: story.presentation.label, prUrl: pr?.url ?? null }
  if (pr !== undefined) return { stage: 'pr-open', label: pr.presentation.label, prUrl: pr.url }
  return { stage: story.presentation.section === 'running' ? 'running' : 'ready', label: story.presentation.label, prUrl: null }
}
