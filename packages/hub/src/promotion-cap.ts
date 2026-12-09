// reqts/self-healing.md "promotion-cap" (the owner, 2026-11-09: "we should keep the last 3 release-to-main options only"). Pipecraft opens a promotion PR on each develop release and never closes the
// older ones; each newer promotion PR contains everything in the older ones. The event is a webhook `pull_request opened` delivery (`onPrOpened` of the hub's github). On a promotion PR the hub lists
// that repo's open PRs once (one `gh pr list`) and closes the promotion PRs beyond the newest `PROMOTION_PR_CAP` by number, each with one comment. It never deletes a branch. This module owns no timer,
// and every close passes the lease check (`holds`) immediately before the call and takes the same `effect:` claim the other github effects take, so two hubs never both close one PR.
import { isPromotionPr } from '../../../src/core/facts.ts'
import { prKeyOf } from '../../../src/core/model.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { EffectClaims } from '../../../src/state/effect-claims.ts'
import { errorMessage } from '../../../src/util/errors.ts'

/** How many open promotion PRs a repo keeps; the older ones are closed. */
export const PROMOTION_PR_CAP = 3
/** `PROMOTION_PR_CAP` in words, for the comment. */
const PROMOTION_PR_CAP_WORD = 'three'

const PIPECRAFT_HEAD_PREFIX = 'pipecraft-promote/'
const LIST_LIMIT = '200'

export interface OpenedPr {
  repo: string
  number: number
  headRef: string
  baseRef: string
  /** The PR body, for closing keywords. Empty when the delivery carried none. */
  body?: string
}

export interface PromotionCapOptions {
  /** The hub's `gh` login. */
  gh: Pick<GitHubPort, 'run'>
  /** True while the store names this hub the github class's owner; asked immediately before each write. */
  holds: () => Promise<boolean>
  /** The effect claims over the shared store; null: none are taken. */
  claims: EffectClaims | null
  warn: (message: string) => void
}

export interface PromotionCap {
  /** Runs the cap for a PR that just opened. A failure is logged and never thrown. */
  onOpened(pr: OpenedPr): Promise<void>
}

interface ListedPr {
  number: number
  headRefName: string
  baseRefName: string
}

const isPipecraftPromotion = (pr: { headRef: string; baseRef: string }): boolean => pr.headRef.startsWith(PIPECRAFT_HEAD_PREFIX) && isPromotionPr(pr)

/** The comment each closed promotion PR carries. */
const supersededComment = (newest: number): string => `Closed: superseded by the newer promotion PR #${newest}. Only the newest ${PROMOTION_PR_CAP_WORD} promotion PRs stay open.`

export function createPromotionCap(options: PromotionCapOptions): PromotionCap {
  async function closeOne(repo: string, number: number, newest: number): Promise<void> {
    if (!(await options.holds())) throw new Error('the hub no longer holds the github lease')
    let claim: Awaited<ReturnType<EffectClaims['claim']>> | undefined
    if (options.claims !== null) {
      claim = await options.claims.claim({ subject: prKeyOf(repo, number), kind: 'settle', instance: 'promotion-cap' })
      if (!claim.claimed) {
        if (claim.reason === 'held') return
        throw new Error(claim.detail)
      }
    }
    try {
      await options.gh.run(['pr', 'close', String(number), '--repo', repo, '--comment', supersededComment(newest)], { repo })
    } catch (error) {
      if (claim?.claimed === true) await options.claims?.release(claim.claim)
      throw error
    }
    if (claim?.claimed === true) await options.claims?.confirm(claim.claim, { done: true })
  }

  return {
    async onOpened(pr) {
      if (!isPipecraftPromotion(pr)) return
      try {
        if (!(await options.holds())) return
        const listed = JSON.parse((await options.gh.run(['pr', 'list', '--repo', pr.repo, '--state', 'open', '--limit', LIST_LIMIT, '--json', 'number,headRefName,baseRefName'], { repo: pr.repo })).stdout) as ListedPr[]
        const promotions = listed.filter((l) => isPipecraftPromotion({ headRef: l.headRefName, baseRef: l.baseRefName })).sort((a, b) => b.number - a.number)
        const newest = promotions[0]
        if (newest === undefined) return
        for (const old of promotions.slice(PROMOTION_PR_CAP)) {
          try {
            await closeOne(pr.repo, old.number, newest.number)
          } catch (error) {
            options.warn(`hub promotion-cap: closing ${pr.repo}#${old.number} failed: ${errorMessage(error)}`)
          }
        }
      } catch (error) {
        options.warn(`hub promotion-cap: ${pr.repo}#${pr.number} failed: ${errorMessage(error)}`)
      }
    },
  }
}
