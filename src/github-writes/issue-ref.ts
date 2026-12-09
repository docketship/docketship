/**
 * The issue-URL shapes the callers read, one name per anchoring. The shapes differ on purpose (scheme, host, end anchor, repo characters), so a caller names
 * its own shape instead of sharing one loose pattern.
 */
export const ISSUE_URL_SHAPES = {
  /** A github.com https url; whatever follows the number is ignored. */
  'github-prefix': /^https:\/\/github\.com\/(?<repo>[^/]+\/[^/]+)\/issues\/(?<number>\d+)/,
  /** `src/producer/picker/review-actions.ts`: http or https on any host; whatever follows the number is ignored. */
  'any-host-prefix': /^https?:\/\/[^/]+\/(?<repo>[^/]+\/[^/]+)\/issues\/(?<number>\d+)/,
  /** `parseIssueRef`, `src/app/actions.ts`, `src/github-writes/merge-pr.ts`: http or https on any host; the url ends at the number. */
  'any-host-exact': /^https?:\/\/[^/]+\/(?<repo>[^/]+\/[^/]+)\/issues\/(?<number>\d+)$/,
  /** `src/templates/context-bundle.ts`: a github.com https url with no whitespace in owner or repo; only a `?` or `#` tail may follow the number. */
  'github-exact': /^https:\/\/github\.com\/(?<repo>[^/\s]+\/[^/\s]+)\/issues\/(?<number>\d+)(?:[?#].*)?$/,
  /** `src/hooks/goal-stop-cap.ts`, `packages/hub/src/github-read/github-source.ts`: a github.com https url anywhere inside text; owner and name are `[\w.-]` runs. */
  'github-in-text': /https:\/\/github\.com\/(?<owner>[\w.-]+)\/(?<name>[\w.-]+)\/issues\/(?<number>\d+)/,
} as const

type IssueUrlShape = keyof typeof ISSUE_URL_SHAPES

/** `owner/repo` and the issue number of `url` under `shape`, or `null` when `url` is absent or does not have that shape. */
export function parseIssueUrl(url: string | undefined, shape: IssueUrlShape): { repo: string; number: number } | null {
  const groups = url === undefined ? undefined : ISSUE_URL_SHAPES[shape].exec(url)?.groups
  if (groups === undefined) return null
  return { repo: groups.repo ?? `${groups.owner}/${groups.name}`, number: Number(groups.number) }
}

/** Parses `owner/repo` and the trailing `/issues/<n>` from `option.url` (`ActionTarget.url`, the story's tracker issue URL). Throws naming `optionId` when `url` is absent or doesn't have that shape. */
export function parseIssueRef(url: string | undefined, optionId: string, caller = 'closeOption'): { repo: string; number: number } {
  const ref = parseIssueUrl(url, 'any-host-exact')
  if (ref === null) {
    throw new Error(`${caller}: option ${optionId} has no issue URL to parse an issue number from (url: ${url ?? '(none)'})`)
  }
  return ref
}

/** The first issue URL inside `text` (http or https, any host), or `null`; for `gh` output that prints a created issue's URL among other lines. */
export function findIssueUrl(text: string): string | null {
  return /https?:\/\/\S+\/issues\/\d+/.exec(text)?.[0] ?? null
}
