import { describe, expect, it } from 'vitest'
import { createRowCache, deriveRows } from '../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type IssueFacts, type PrSnapshot, type RepoPolicy } from '../../src/core/model.js'
import { issueFacts, prSnapshot } from '../helpers/row-feed.js'

// docketship#2349: a repo that sets no `afterPr`, `promotion_branch` or `review_standard` (no Pipecraft config, no MoSCoW status) takes a story's PR to merge-ready.
const REPO = 'acme/widgets'
const NOW = new Date('2026-10-09T12:00:00.000Z')
const PLAIN: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] }, risk: 'low' }

const story = (withPr: boolean): IssueFacts =>
  issueFacts(REPO, 1, { labels: ['approved'], createdAt: '2026-10-01T00:00:00Z', closingPrs: withPr ? [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] : [] })

function rowOf(prs: PrSnapshot[], withPr: boolean, key: string) {
  const world = {
    github: { issues: [story(withPr)], prs, envs: [], problem: null },
    t3: { threads: [], problem: null },
    ledger: { launches: [], snoozes: [], automation: [], adopted: {} },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...PLAIN } } },
  }
  return deriveRows(world as never, NOW, createRowCache()).rows.find((row) => row.key === key)
}

describe('a repo with the default after-PR policy (docketship#2349)', () => {
  it('reads an approved story with no PR as ready to start, with no review or promotion setting in the policy', () => {
    expect(rowOf([], false, `story:${REPO}#1`)?.state).toMatchObject({ facts: { kind: 'ready' } })
  })

  it('reads the story PR into develop as merge-ready once its checks pass: no review hold, no promotion hold', () => {
    const pr = prSnapshot(REPO, 50, { closes: [`story:${REPO}#1`], baseRef: 'develop', headRef: 'story/1-a-story', checks: 'success' })
    expect(rowOf([pr], true, `pr:${REPO}#50`)?.state).toMatchObject({ facts: { kind: 'mergeable' } })
    expect(rowOf([pr], true, `story:${REPO}#1`)?.state).toMatchObject({ facts: { kind: 'in-review' } })
  })

  it('reads a develop-to-main PR as merge-ready too, since the repo names no promotion branch', () => {
    const pr = prSnapshot(REPO, 51, { baseRef: 'main', headRef: 'develop', checks: 'success' })
    expect(rowOf([pr], false, `pr:${REPO}#51`)?.state).toMatchObject({ facts: { kind: 'mergeable' } })
  })
})
