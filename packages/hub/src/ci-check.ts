// STL-6: the completed check run a relay delivery carries. A `check_run` delivery's state patch (src/github-mirror/webhook.ts) holds GitHub's `check_run` object. The hub archives each completed one with its duration,
// so `docketship metrics paths` can report CI minutes per story state. This reads the delivery and decides nothing else: where the entry goes and which stories its PR closes are the caller's.
import { z } from 'zod'
import { hubKey, type HubStore } from '../../../src/ports/hub-store.ts'
import type { Delivery } from '../../../src/producer/runtime/deliveries.ts'
import { storeRepo } from './hub-records.ts'

const CheckRunSchema = z.object({
  name: z.string().min(1),
  status: z.literal('completed'),
  conclusion: z.string().nullish(),
  started_at: z.string(),
  completed_at: z.string(),
  // GitHub lists the PRs a check run's branch and commit belong to; the list is empty for a run on a fork's branch.
  pull_requests: z.array(z.object({ number: z.number().int().positive() })).nullish(),
})
const StateSchema = z.object({ check_run: CheckRunSchema })

export interface CompletedCheck {
  repo: string
  /** The PR the run belongs to: the delivery's own, else the first of the check run's `pull_requests`; null when neither names one. The archive entry's subject. */
  pr: number | null
  /** STL-13: every PR the run belongs to: the delivery's own, then each of the check run's `pull_requests`, once each. A run on a commit that several PRs share counts for the stories of each. */
  prs: number[]
  name: string
  startedAt: string
  completedAt: string
  conclusion: string | null
  durationMs: number
  deliveryId: string
}

/** The completed check run `delivery` carries, or null for a delivery with no `check_run`, a run that has not completed, or a `started_at` or `completed_at` that is not a time or ends before it starts. */
export function completedCheckOf(delivery: Delivery): CompletedCheck | null {
  const parsed = StateSchema.safeParse(delivery.state)
  if (!parsed.success) return null
  const run = parsed.data.check_run
  const started = Date.parse(run.started_at)
  const completed = Date.parse(run.completed_at)
  if (!Number.isFinite(started) || !Number.isFinite(completed) || completed < started) return null
  const prs = [...new Set([...(delivery.pr === undefined ? [] : [delivery.pr]), ...(run.pull_requests ?? []).map((pr) => pr.number)])]
  return {
    repo: delivery.repo,
    pr: prs[0] ?? null,
    prs,
    name: run.name,
    startedAt: run.started_at,
    completedAt: run.completed_at,
    conclusion: run.conclusion ?? null,
    durationMs: completed - started,
    deliveryId: delivery.id,
  }
}

const IssueSchema = z.object({ labels: z.array(z.object({ name: z.string() })) })
const CLOSES_TARGET = /#(\d+)$/

/** The stories any of `prs` closes, each once, in the order the PRs list them. */
export function storiesClosedByAny(read: (repo: string, pr: number) => string[], repo: string, prs: readonly number[]): string[] {
  return [...new Set(prs.flatMap((pr) => read(repo, pr)))]
}

/**
 * The stories PR `pr` of `repo` closes, as `owner/repo#N`, read from the hub store: one lookup of the PR's `closes` edges and one read of each closing issue (there is one in the usual case). It reads no
 * snapshot and no whole repo. The store writes the edges in the transaction that saves the PR, so they are the closing list as of the delivery the hub has just applied. An issue labelled `epic` is an epic, not a
 * story (the work graph's own rule, `isEpicIssue`), and an issue the store does not hold is no node of the graph, so neither is listed.
 */
export function storiesClosedBy(store: Pick<HubStore, 'edgesFrom' | 'repoItem'>, repo: string, pr: number): string[] {
  const stored = storeRepo(repo)
  return store.edgesFrom(hubKey({ repo: stored, number: pr })).flatMap((edge) => {
    const number = edge.kind === 'closes' ? Number(CLOSES_TARGET.exec(edge.to)?.[1]) : Number.NaN
    if (!Number.isInteger(number)) return []
    const issue = IssueSchema.safeParse(store.repoItem('issues', stored, number)?.data)
    return issue.success && !issue.data.labels.some((label) => label.name === 'epic') ? [`${repo}#${number}`] : []
  })
}
