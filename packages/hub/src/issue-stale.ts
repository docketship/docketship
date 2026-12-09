// docketship#2610 (reqts/self-healing.md): invariant `issue-stale`. Many open issues described bridge work after both bridges stopped. The event is a merged pull_request delivery
// (`createHubGithub`'s `onMerged`). The merged PR's changed files are compared with the paths an open issue's body names; a match gets a `heal:issue-stale` record on the issue's subject, and the
// row shows "possibly done or obsolete: PR #N" (`staleNoteOf`). Nothing closes or edits the issue: a owner-approved batch closes. The repair happens on most merges, so it opts out of the story filing.
import { HEAL_INVARIANTS } from '../../../src/core/heal.ts'
import { storyKeyOf } from '../../../src/core/model.ts'
import { closingIssuesFromBody } from '../../../src/github-mirror/closing-keywords.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import type { HubHeal } from './heal.ts'

/** The merged PR a `pull_request` delivery names. */
export interface MergedPr {
  repo: string
  number: number
  title: string
  body: string
}

export interface IssueStaleOptions {
  heal: Pick<HubHeal, 'run'>
  /** The repo's issues as the mirror holds them; only open ones are looked at. */
  issues: (repo: string) => Promise<readonly MirrorIssue[]>
  /** The paths the PR changed (`gh api repos/R/pulls/N/files`), deleted and renamed files included. */
  files: (repo: string, pr: number) => Promise<readonly string[]>
  warn?: (message: string) => void
}

/** A path with at least one directory and an extension, standing alone in the text or inside backticks, quotes or parentheses. */
const PATH = /(?:^|[\s`'"(\[])((?:[\w.@-]+\/)+[\w.@-]+\.\w+)(?=$|[\s`'")\]:,;.])/g

/** The paths an issue body names. */
function pathsIn(body: string): Set<string> {
  const found = new Set<string>()
  for (const match of body.matchAll(PATH)) if (match[1] !== undefined) found.add(match[1])
  return found
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function createIssueStale(options: IssueStaleOptions): { onMerged(pr: MergedPr): Promise<void> } {
  const warn = options.warn ?? (() => undefined)
  return {
    async onMerged(pr) {
      try {
        const closing = new Set(closingIssuesFromBody(pr.body, pr.repo))
        const candidates = (await options.issues(pr.repo))
          .filter((issue) => issue.state === 'open' && issue.number !== pr.number && !closing.has(issue.number))
          .map((issue) => ({ issue, paths: pathsIn(issue.body) }))
          .filter((c) => c.paths.size > 0)
        // Nothing names a path: the PR's files are not read.
        if (candidates.length === 0) return
        const changed = new Set(await options.files(pr.repo, pr.number))
        for (const { issue, paths } of candidates) {
          if (![...paths].some((path) => changed.has(path))) continue
          await options.heal.run(
            { subject: storyKeyOf(pr.repo, issue.number), invariant: 'issue-stale', cause: `PR #${pr.number}`, reversal: HEAL_INVARIANTS['issue-stale']?.reversal ?? '', story: false },
            async () => undefined,
          )
        }
      } catch (error) {
        warn(`hub heal: issue-stale for PR #${pr.number} of ${pr.repo} failed: ${errorText(error)}`)
      }
    },
  }
}
