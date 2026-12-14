// docketship#185: an epic's page row carries `goal`, the outcome the owner wrote: an `Outcome:` line, else the body of a `## Goal` section; null when the body has neither.
import { describe, expect, it } from 'vitest'
import { buildPageRows } from '../../../packages/hub/src/rows/page-rows.js'
import { goalOf } from '../../../packages/hub/src/rows/issue-body-summary.js'
import { epicFacts, rowFeed } from '../../helpers/row-feed.js'

const REPO = 'acme/widgets'
const EPIC = `epic:${REPO}#20`

function epicRow(body: string | null) {
  const feed = rowFeed({ issues: [epicFacts(REPO, 20, { title: 'EPIC: Owner inbox' })], prs: [], threads: [], policy: {} })
  const sources = feed.pageRows.sources()
  if (sources === null) throw new Error('no sources')
  const details = { labelColors: () => ({}), body: () => body, reviewScreenshotUrl: () => null, ladderId: () => null, epicCode: () => null }
  const rows = buildPageRows({ rows: feed.pageRows.rows(), github: sources.github, project: () => '', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at, details, viewer: { login: 'example-owner', role: 'maintainer' } })
  const row = rows.find((r) => r.key === EPIC)
  if (row === undefined) throw new Error('no epic row')
  return row
}

describe('the page row of an epic carries its goal (docketship#185)', () => {
  it('reads an Outcome: line of the body', () => {
    expect(epicRow('Some intro.\n\nOutcome: Every owner decision reaches one inbox.\n\n## Done when\n- x').goal).toBe('Every owner decision reaches one inbox.')
  })

  it('reads the body of a ## Goal section', () => {
    expect(epicRow('Some intro.\n\n## Goal\n\nOwners act from the card alone.\n\n## Won\'t\n- x').goal).toBe('Owners act from the card alone.')
  })

  it('reads the Outcome: line when the body has both', () => {
    expect(epicRow('Outcome: From the line.\n\n## Goal\n\nFrom the section.').goal).toBe('From the line.')
  })

  it('is null for a body with neither, and never falls back to the first paragraph', () => {
    const row = epicRow('The first paragraph of the summary.\n\n## Done when\n- x')
    expect(row.goal).toBeNull()
    expect(row.about).toBe('The first paragraph of the summary.')
  })
})

describe('goalOf on an Outcome: line', () => {
  it('ignores an Outcome: line inside a fenced block and reads a bold or bulleted label', () => {
    expect(goalOf('```\nOutcome: fenced\n```\n')).toBeNull()
    expect(goalOf('**Outcome:** Bold label.')).toBe('Bold label.')
    expect(goalOf('- Outcome: Bulleted label.')).toBe('Bulleted label.')
    expect(goalOf('Outcome:\n')).toBeNull()
  })
})
