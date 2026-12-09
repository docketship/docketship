// reqts/reviewer-nudge-72h.md: the page row of a PR the hub reminded shows that the reminder went out and when, after its existing label, so the touchpoint classifier still reads `Waiting on ...`.
import { describe, expect, it } from 'vitest'
import { buildPageRows } from '../../../packages/hub/src/rows/page-rows.js'
import { touchpointCounts } from '../../../src/core/touchpoints.js'
import { issueFacts, prSnapshot, rowFeed } from '../../helpers/row-feed.js'

const REPO = 'acme/widgets'
const PR = `pr:${REPO}#91`
const POLICY = { [REPO]: { risk: 'low' as const, mergeHold: { hold: [], holdPaths: [], labels: [] } } }

function built(remindedAt: string | null) {
  const story = issueFacts(REPO, 30, { title: 'A story', labels: ['approved'] })
  const pr = prSnapshot(REPO, 91, { title: 'feat: widgets', headSha: 'headsha1', closes: [story.key], labels: ['needs-review'], author: 'carol', requestedReviewers: ['alice'] })
  const feed = rowFeed({ issues: [story], prs: [pr], threads: [], policy: POLICY })
  const sources = feed.pageRows.sources()
  if (sources === null) throw new Error('no sources')
  const rows = buildPageRows({
    rows: feed.pageRows.rows(), github: sources.github, project: () => '', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at,
    reviewerNudgeAtFor: (key) => (key === PR ? remindedAt : null),
    viewer: { login: 'example-owner', role: 'maintainer' },
  })
  const row = rows.find((r) => r.key === PR)
  if (row === undefined) throw new Error('no PR row')
  return { row, story, rows }
}

describe('the page row of a PR with a reviewer-nudge record', () => {
  it('has no reminder text without a record', () => {
    expect(built(null).row.presentation.label).not.toContain('reminder')
  })

  it('appends the reminder date to the label and keeps the external-reviewer class', () => {
    const plain = built(null).row.presentation.label
    const { row, story, rows } = built('2026-11-23T12:34:56.000Z')
    expect(row.presentation.label).toBe(`${plain} (reminder sent 2026-11-23)`)
    const counted = touchpointCounts([...rows.filter((r) => r.key === PR).map((r) => ({ ...r, repo: REPO, labels: r.labels ?? [], closes: [story.key.replace('story:', '')] }))], new Set([PR]))
    expect(counted[REPO.toLowerCase()]?.classes['external-reviewer']).toBe(1)
  })
})
