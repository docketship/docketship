// reqts/fix-skips-process-checks.md: a red PR whose failing checks wait on a person reads as a wait on that reviewer, not as a spent Fix.
import { describe, expect, it } from 'vitest'
import { buildPageRows } from '../../../packages/hub/src/rows/page-rows.js'
import { fixSkipNotes } from '../../../src/launch/autostart.js'
import { touchpointCounts } from '../../../src/core/touchpoints.js'
import { prSnapshot, rowFeed } from '../../helpers/row-feed.js'

const REPO = 'acme/widgets'
const PR = `pr:${REPO}#12`

function build(note: string | null) {
  const pr = prSnapshot(REPO, 12, { title: 'feat: solver', checks: 'failure', failingChecks: [{ name: 'hygiene', signature: 'failure' }, { name: 'moscow-review', signature: 'failure' }], requestedReviewers: ['kiya-Rah'] })
  const feed = rowFeed({ issues: [], prs: [pr] })
  const sources = feed.pageRows.sources()
  if (sources === null) throw new Error('no sources')
  const rows = buildPageRows({ rows: feed.pageRows.rows(), github: sources.github, project: () => '', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at, fixNoteFor: (key) => (key === PR ? note : null) })
  const found = rows.find((r) => r.key === PR)
  if (found === undefined) throw new Error('no PR row')
  return { row: found, feed, sources }
}

describe('a red PR row with a process-wait note', () => {
  it('leaves needs-you, names the reviewer and the step, and drops its Fix card', () => {
    const { row } = build('process checks wait on kiya-Rah: hygiene, moscow-review')
    expect(row.presentation).toMatchObject({ section: 'waiting', label: 'Waiting on kiya-Rah: add the domain-reviewed label (hygiene); post a MoSCoW review for the current head (moscow-review)' })
    expect(row.presentation).not.toHaveProperty('need')
    expect(row.presentation).not.toHaveProperty('decision')
  })

  // docketship#4303: admission refuses a press the row does not list, so the hub's MoSCoW review launch needs `review` on the row.
  it('lists Review on a row that fails moscow-review, so the hub can launch the review', () => {
    const { row } = build('process checks wait on kiya-Rah: hygiene, moscow-review')
    expect(row.presentation.actions.map((a) => a.op)).toContain('review')
  })

  it('counts as an external-reviewer touchpoint and not as fix-exhausted', () => {
    const { row } = build('process checks wait on kiya-Rah: hygiene, moscow-review')
    const counts = touchpointCounts([{ key: PR, kind: 'pr', repo: REPO, labels: [], closes: [], presentation: row.presentation }], new Set([PR]))
    expect(counts[REPO]?.classes['external-reviewer']).toBe(1)
    expect(counts[REPO]?.classes['fix-exhausted']).toBeUndefined()
  })

  it('reads fix-exhausted when the note is a spent launch cap, as before', () => {
    const { row } = build('3 Fix launches spent')
    expect(row.presentation).toMatchObject({ section: 'needs-you', need: 'fix' })
  })

  it('takes its note from the Fix scan over the same snapshot', () => {
    const { feed, sources } = build(null)
    const note = fixSkipNotes({
      rows: feed.pageRows.rows(),
      issues: sources.github.issues,
      prs: sources.github.prs,
      policyOf: () => ({ autostart: { max: 2 } }) as never,
      maxThreads: Number.POSITIVE_INFINITY,
      queued: () => false,
      automation: [],
      launches: [],
    }).get(PR)
    expect(note).toBe('process checks wait on kiya-Rah: hygiene, moscow-review')
  })
})
