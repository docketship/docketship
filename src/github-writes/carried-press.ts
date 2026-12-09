// docketship#5139 (reqts/merge-press-behind-base.md): a Merge press on a PR behind a base that requires up-to-date branches updates the branch, and the press is
// carried to the head that update makes. Only GitHub's own merge of the base into the pressed head takes the press over; every other new head ends it.
// Nothing here rebases or force pushes: `update-branch` adds one merge commit.
import { z } from 'zod'
import { MergeRefusedError } from './merge-refused.js'
import type { GitHubPort } from '../ports/index.js'
import type { ReviewedStore } from '../state/reviewed-store.js'
import { errorMessage } from '../util/errors.js'

/** A Merge press waiting on a branch update. `head` is the head `update-branch` was asked to update; `updated` is the head it made, null until one is seen. */
export interface CarriedPress {
  head: string
  updated: string | null
  base: string
  /** The check names on the head the owner pressed; the carried merge waits until the updated head has each of them. */
  checks: string[]
  /** ISO time of the press; a later update of the same press keeps it. */
  at: string
}

/** The carried presses by PR row id (`pr:<repo>#<n>`). */
export interface PressStore {
  all(): Promise<Record<string, CarriedPress>>
  put(id: string, press: CarriedPress): Promise<void>
  drop(id: string): Promise<void>
}

export interface PressDeps {
  store: PressStore
  now(): Date
}

export interface PressOutcome {
  id: string
  outcome: 'waiting' | 'merged' | 'queued' | 'updating' | 'dropped'
  reason?: string
}

const TTL_HOURS = 6
const PR_ID = /^pr:([^#]+)#(\d+)$/

/** `gh pr merge` on a PR behind a strict base, and the GraphQL refusal of the same state. */
export const BEHIND_BASE = /the head branch is not up to date with the base branch|Head branch is out of date/i
/** A required check has not reported on the head yet, or the base moved during the call: the next pass asks again. */
const NOT_YET = /the base branch policy prohibits the merge|Base branch was modified/i
const NOT_MERGEABLE = /is not mergeable/i
/** GitHub's merge commits (the `update-branch` call and the web button) carry this committer and a verified signature. */
const GITHUB_COMMITTER = 'web-flow'

const CommitSchema = z.object({
  parents: z.array(z.object({ sha: z.string() })),
  committer: z.object({ login: z.string() }).nullable(),
  commit: z.object({ verification: z.object({ verified: z.boolean() }) }),
})
const CompareSchema = z.object({ status: z.string() })

/** The failed call's own lines, without the runner's `Command failed: <argv>` line. */
const ownLines = (message: string): string => message.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('Command failed:')).join(' ')

/**
 * Asks GitHub to merge `base` into `head`, for a Merge press and for the merge lane (docketship#5143). A refusal is a `MergeRefusedError`: a merge conflict (its message ends in
 * `onConflict`) and a moved head are final; any other is retryable, and `offerNext` marks it as one that may last.
 */
export async function updateBehindBranch(gh: Pick<GitHubPort, 'run'>, repo: string, number: number, { head, base }: { head: string; base: string }, { onConflict, offerNext = false }: { onConflict: string; offerNext?: boolean }): Promise<void> {
  try {
    await gh.run(['api', '-X', 'PUT', `repos/${repo}/pulls/${number}/update-branch`, '-f', `expected_head_sha=${head}`])
  } catch (error) {
    const message = errorMessage(error)
    if (/merge conflict/i.test(message)) throw new MergeRefusedError(`#${number} is behind ${base}, and updating its branch hits a merge conflict with ${base}; ${onConflict}`)
    if (/expected head sha/i.test(message)) throw new MergeRefusedError('PR changed, review again')
    throw new MergeRefusedError(`#${number} is behind ${base} and GitHub did not update its branch: ${ownLines(message)}`, { retryable: true, offerNext })
  }
}

interface CarriedPressDeps extends PressDeps {
  gh: Pick<GitHubPort, 'run'>
  reviewed: Pick<ReviewedStore, 'mark'>
  readPr(repo: string, number: number): Promise<{ state: string; headRefOid: string; baseRefName: string }>
  checkNames(repo: string, number: number, headSha: string): Promise<string[]>
  /** The Merge press at `press.updated`: its refusals and its merge call. `updating` means the base moved again and the branch was updated again. */
  merge(repo: string, number: number, headSha: string, press: CarriedPress): Promise<{ queued?: true; updating?: true }>
}

export function createCarriedPresses({ store, now, gh, reviewed, readPr, checkNames, merge }: CarriedPressDeps): {
  /** Asks GitHub to merge the base into `press.head` and saves the press. A refused update saves nothing and throws. */
  update(repo: string, number: number, press: Omit<CarriedPress, 'updated' | 'at'> & { at?: string }): Promise<void>
  /** One pass over the carried presses. */
  finish(): Promise<PressOutcome[]>
} {
  async function update(repo: string, number: number, press: Omit<CarriedPress, 'updated' | 'at'> & { at?: string }): Promise<void> {
    await updateBehindBranch(gh, repo, number, press, { onConflict: 'resolve the conflict, then press Merge again' })
    await store.put(`pr:${repo}#${number}`, { head: press.head, updated: null, base: press.base, checks: press.checks, at: press.at ?? now().toISOString() })
  }

  /** True when `sha` is GitHub's own merge of `base` into `head`: two parents, `head` first and a commit of `base` second. */
  async function isBaseUpdate(repo: string, sha: string, head: string, base: string): Promise<boolean> {
    const commit = CommitSchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/commits/${sha}`])).stdout))
    const [first, second, ...more] = commit.parents
    if (first?.sha !== head || second === undefined || more.length > 0) return false
    if (commit.committer?.login !== GITHUB_COMMITTER || !commit.commit.verification.verified) return false
    const { status } = CompareSchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/compare/${encodeURIComponent(base)}...${second.sha}?per_page=1`])).stdout))
    return status === 'behind' || status === 'identical'
  }

  async function finishOne(id: string, press: CarriedPress): Promise<PressOutcome> {
    const drop = async (reason: string): Promise<PressOutcome> => {
      await store.drop(id)
      return { id, outcome: 'dropped', reason }
    }
    const waiting = (reason?: string): PressOutcome => ({ id, outcome: 'waiting', ...(reason === undefined ? {} : { reason }) })
    const match = PR_ID.exec(id)
    if (match === null) return drop(`${id} is not a pull request row`)
    const repo = match[1] ?? ''
    const number = Number(match[2])
    if (now().getTime() - Date.parse(press.at) > TTL_HOURS * 3_600_000) return drop(`the PR did not merge within ${TTL_HOURS} hours of the press`)
    try {
      const pr = await readPr(repo, number)
      if (pr.state !== 'OPEN') return await drop(`the PR is ${pr.state.toLowerCase()}`)
      if (pr.baseRefName !== press.base) return await drop(`the base changed from ${press.base} to ${pr.baseRefName}`)
      let { updated } = press
      if (updated === null) {
        if (pr.headRefOid === press.head) return waiting()
        if (!(await isBaseUpdate(repo, pr.headRefOid, press.head, press.base))) return await drop(`${pr.headRefOid.slice(0, 7)} is not GitHub's update of the pressed head ${press.head.slice(0, 7)}`)
        updated = pr.headRefOid
        await store.put(id, { ...press, updated })
        // The press's approval, a merge hold included, covers the updated head, so the row asks for no second review.
        reviewed.mark(id, updated)
      } else if (pr.headRefOid !== updated) {
        return await drop(`the head moved from the updated ${updated.slice(0, 7)} to ${pr.headRefOid.slice(0, 7)}`)
      }
      const present = new Set(await checkNames(repo, number, updated))
      const missing = press.checks.filter((name) => !present.has(name))
      if (missing.length > 0) return waiting(`no ${missing.join(', ')} check on ${updated.slice(0, 7)} yet`)
      const result = await merge(repo, number, updated, { ...press, updated })
      if (result.updating === true) return { id, outcome: 'updating' }
      await store.drop(id)
      return { id, outcome: result.queued === true ? 'queued' : 'merged' }
    } catch (error) {
      const message = errorMessage(error)
      if (error instanceof MergeRefusedError) return error.retryable ? waiting(message) : drop(message)
      if (NOT_MERGEABLE.test(message) && !NOT_YET.test(message)) return drop(ownLines(message))
      return waiting(ownLines(message) || message)
    }
  }

  return {
    update,
    async finish() {
      const outcomes: PressOutcome[] = []
      for (const [id, press] of Object.entries(await store.all())) outcomes.push(await finishOne(id, press))
      return outcomes
    },
  }
}
