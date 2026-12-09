// docketship#2148: whether a thread's story is parked for a decision, read from the hub's GitHub mirror with the bridge's own rule
// (`parkedDecision` over `parkedQuestions`, as the bridge's `parkedNow` does). The agent decides on it whether to archive a settled thread.
import { storyOfSubject } from '../../../src/core/attempt-launch.ts'
import { parkedDecision, subjectOf } from '../../../src/core/work.ts'
import { graphFromMirror } from '../../../src/github-mirror/adapters/picker.ts'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.ts'
import { parkedQuestions } from '../../../src/producer/issue-graph/classify.ts'

/** The slice of the hub's mirror this reads. */
export interface ParkedMirror {
  meta(repo: string): Promise<MirrorMeta | null | undefined>
  /** docketship#2744: one issue by number. The hub's store keeps no decoded copy of a repo's issues, so a whole-set read per ask would decode every issue of the repo. */
  issue(repo: string, number: number): Promise<MirrorIssue | null>
}

/** True or false when the mirror decides; undefined when it cannot tell (no story for the thread, the issue is not mirrored, the read failed). */
export type ParkedReader = (threadId: string) => Promise<boolean | undefined>

export function createParkedReader(mirror: ParkedMirror): ParkedReader {
  return async (threadId) => {
    const match = /^story:([^/]+\/[^#]+)#(\d+)$/.exec(storyOfSubject(subjectOf(threadId) ?? ''))
    if (match?.[1] === undefined || match[2] === undefined) return undefined
    const repo = match[1]
    const number = Number(match[2])
    try {
      const meta: MirrorMeta = (await mirror.meta(repo)) ?? { repo, defaultBranch: null, etag: null }
      // docketship#2744: read and convert only this story's issue. The settle runner asks once per settled thread on every pass, and a whole-repo conversion per ask was the hub's largest allocator.
      const held = await mirror.issue(repo, number)
      const issue = held === null ? undefined : graphFromMirror(meta, [held]).issues[0]
      if (issue === undefined) return undefined
      return parkedDecision({ labels: issue.labels, parked: issue.state === 'CLOSED' ? [] : (parkedQuestions(issue) ?? []) }) !== undefined
    } catch {
      return undefined
    }
  }
}
