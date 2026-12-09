// #685: an issue's status changed only when a thread wrote it, so closing an issue left an `active` marker behind (205 of
// docketship's closed issues on 2026-10-11) and reopening an epic left its `done` marker in place. The bridge reads the issue graphs it holds,
// and for each issue whose status disagrees with the issue's state it re-reads that issue from GitHub and writes the status back:
//   closed issue, status other than done/dropped -> done (dropped for not_planned and duplicate)
//   open issue,   status done or dropped          -> the status is cleared, unless review items still wait for the owner
// The graph can lag GitHub, so the decision is made on the live issue, never on the graph's copy.
// #897: the status is the story's `docketship:status` comment. The bridge never PATCHes the issue body, so it cannot erase an edit a thread or the owner made to it.
import { z } from 'zod'
import { planClearWrite, planStatusWrite, storyMarkerOf, type IssueComment, type StatusWrite } from '../producer/common/status-comment.js'
import type { GitHubPort } from '../ports/index.js'
import type { Graph, GraphIssue } from '../producer/issue-graph/schema.js'
import { reviewItemsOf } from '../../packages/hub/src/github-read/github-source.js'
import { commentsOfGhOutput, issueCommentsArgs, statusWriteCalls } from '../producer/picker/issue-marker-write.js'

import { errorMessage } from '../util/errors.js'
/**
 * The bridge rewrites only issues closed this recently. The graph holds 30 days of closed issues in every tracked repo.
 */
export const MARKER_SYNC_WINDOW_DAYS = 2

const DAY_MS = 86_400_000

/** An issue as GitHub's REST API reports it (`state` and `state_reason` lowercase). */
export interface LiveIssue {
  state: 'open' | 'closed'
  stateReason: string | null
  body: string
  /** The issue's comments in posting order. The ids matter to a write only; `planMarkerFix` reads the bodies. */
  comments: IssueComment[]
}

export type MarkerFix = 'done' | 'dropped' | 'remove'

/** The marker change this live issue needs, or null when its marker already agrees with its state. */
export function planMarkerFix(issue: LiveIssue): MarkerFix | null {
  const parsed = storyMarkerOf(issue.body, issue.comments.map((c) => c.body))
  const retired = parsed.kind === 'valid' && (parsed.status === 'done' || parsed.status === 'dropped')
  if (issue.state === 'open') return retired ? 'remove' : null
  if (retired) return null
  return issue.stateReason === 'not_planned' || issue.stateReason === 'duplicate' ? 'dropped' : 'done'
}

/** The status write that applies `fix` to this live issue. */
function statusWriteFor(issue: LiveIssue, fix: MarkerFix): StatusWrite {
  return fix === 'remove' ? planClearWrite(issue.body, issue.comments) : planStatusWrite(issue.body, issue.comments, { status: fix })
}

const LiveIssueSchema = z.object({ body: z.string().nullable(), state: z.enum(['open', 'closed']), state_reason: z.string().nullable() })

export async function readLiveIssue(gh: Pick<GitHubPort, 'run'>, repo: string, number: number): Promise<LiveIssue> {
  const out = (await gh.run(['api', `repos/${repo}/issues/${number}`, '--jq', '{body,state,state_reason}'])).stdout
  const live = LiveIssueSchema.parse(JSON.parse(out))
  const comments = commentsOfGhOutput((await gh.run(issueCommentsArgs(repo, number))).stdout)
  return { state: live.state, stateReason: live.state_reason, body: live.body ?? '', comments }
}

/** Writes the fix to the story's status comment when the live issue still needs it. Returns the fix written, or null when the issue already agreed. */
export async function syncIssueMarker(gh: Pick<GitHubPort, 'run'>, repo: string, number: number): Promise<MarkerFix | null> {
  const live = await readLiveIssue(gh, repo, number)
  const fix = planMarkerFix(live)
  if (fix === null) return null
  const write = statusWriteFor(live, fix)
  if (write.kind === 'noop') return null
  for (const call of statusWriteCalls(repo, number, write)) await gh.run(call)
  return fix
}

/** The graph's copy of an issue, as the live shape `planMarkerFix` takes. */
const liveShapeOf = (issue: GraphIssue): LiveIssue => ({
  state: issue.state === 'OPEN' ? 'open' : 'closed',
  stateReason: issue.stateReason === null ? null : issue.stateReason.toLowerCase(),
  body: issue.body,
  comments: issue.comments.map((body) => ({ id: 0, body })),
})

export interface MarkerSyncDeps {
  /** The issue graphs the bridge holds, one per tracked repo. */
  graphs: () => ReadonlyArray<Graph>
  gh: Pick<GitHubPort, 'run'>
  now: () => Date
  warn?: (message: string) => void
}

export interface MarkerSync {
  /** Fixes the marker of each issue in the held graphs that disagrees with its state. Never throws. */
  reconcile(): Promise<void>
}

export function createMarkerSync(deps: MarkerSyncDeps): MarkerSync {
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  // An issue is looked at once per version of it: a read that agreed, a write, and a failed write all wait for the graph to show a newer `updatedAt`.
  const handled = new Set<string>()
  let running: Promise<void> | null = null
  let again = false

  const candidates = (): Array<{ repo: string; number: number; key: string }> => {
    const cutoff = deps.now().getTime() - MARKER_SYNC_WINDOW_DAYS * DAY_MS
    const out: Array<{ repo: string; number: number; key: string }> = []
    for (const graph of deps.graphs()) {
      const { repo, issues } = graph
      for (const issue of issues) {
        if (planMarkerFix(liveShapeOf(issue)) === null) continue
        // A `done` marker on an open issue that still has review items for the owner is the closed-items row (facts.ts); the marker stays until he accepts them.
        if (issue.state === 'OPEN' && reviewItemsOf(issue, graph).length > 0) continue
        if (issue.state === 'CLOSED' && Date.parse(issue.closedAt ?? issue.updatedAt) < cutoff) continue
        const key = `${repo.toLowerCase()}#${issue.number}@${issue.updatedAt}`
        if (!handled.has(key)) out.push({ repo, number: issue.number, key })
      }
    }
    return out
  }

  const pass = async (): Promise<void> => {
    for (const candidate of candidates()) {
      handled.add(candidate.key)
      try {
        await syncIssueMarker(deps.gh, candidate.repo, candidate.number)
      } catch (error) {
        warn(`marker not synced on ${candidate.repo}#${candidate.number}: ${errorMessage(error)}`)
      }
    }
  }

  return {
    reconcile() {
      // One pass at a time; a call that lands during a pass makes it run once more, so the graph change it saw is read.
      if (running !== null) {
        again = true
        return running
      }
      running = (async () => {
        try {
          do {
            again = false
            await pass()
          } while (again)
        } catch (error) {
          warn(`marker sync failed: ${errorMessage(error)}`)
        } finally {
          running = null
        }
      })()
      return running
    },
  }
}
