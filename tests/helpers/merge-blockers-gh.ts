// The merge lane reads each closing issue's `blocked_by` links before it merges (docketship#4801). A fake `gh` answers those two REST reads from a list of blockers.

/** One blocker as the test states it. `hidden`: GitHub counts it in the summary and leaves it out of the list, as it does for a repo the token cannot read. */
export interface FakeBlocker {
  ref: string
  state?: 'open' | 'closed'
  hidden?: boolean
}

const ISSUE = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/
const LIST = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/dependencies\/blocked_by\?per_page=100$/

/** The answer to an issue read or a `blocked_by` list read, or undefined for any other call. `blockers` is keyed by the blocked issue's `owner/name#N`; an issue it does not name has none. */
export function blockerReadAnswer(args: readonly string[], blockers: Record<string, readonly FakeBlocker[]> = {}): string | undefined {
  if (args[0] !== 'api' || args.length !== 2) return undefined
  const path = args[1] ?? ''
  const list = LIST.exec(path)
  const match = list ?? ISSUE.exec(path)
  if (match === null) return undefined
  const of = blockers[`${match[1]}#${match[2]}`] ?? []
  if (list === null) return JSON.stringify({ issue_dependencies_summary: { blocked_by: of.filter((b) => (b.state ?? 'open') === 'open').length, total_blocked_by: of.length } })
  return JSON.stringify(of.filter((b) => b.hidden !== true).map((b) => {
    const [repo, number] = b.ref.split('#')
    return { number: Number(number), state: b.state ?? 'open', repository_url: `https://api.github.com/repos/${repo}` }
  }))
}
