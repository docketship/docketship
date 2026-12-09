// STL-13: a derive decides each story once, from the STORY_ROWS table (`evaluateStory`). `storyFacts` (tests/helpers/story-oracle.ts, which runs `storyDisposition`) is the test oracle that
// tests/unit/story-table/story-equivalence.test.ts compares the table to; nothing under src/ holds it.
import { describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({ evaluateStory: 0 }))

vi.mock('../../../packages/core/src/story-state.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../packages/core/src/story-state.js')>()
  return { ...real, evaluateStory: (...args: Parameters<typeof real.evaluateStory>) => { calls.evaluateStory += 1; return real.evaluateStory(...args) } }
})

import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type IssueFacts, type Sources } from '../../../src/core/model.js'
import { issueFacts } from '../../helpers/core-row-source.js'
import { storyFacts } from '../../helpers/story-oracle.js'

const NOW = new Date('2026-11-18T12:00:00.000Z')
const REPO = 'acme/widgets'

const sourcesOf = (issues: IssueFacts[]): Sources => ({
  github: { issues, prs: [], envs: [], problem: null },
  t3: { threads: [], problem: null },
  ledger: { launches: [], adopted: {}, snoozes: [], automation: [] },
  policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
})

// A ready story, a closed story, a story with no Done when, an approval-held story and one with a parked question: five different rows of the table.
const STORIES = [
  issueFacts(REPO, 1, { labels: ['approved'] }),
  issueFacts(REPO, 2, { state: 'closed', closedAt: '2026-11-17T12:00:00.000Z' }),
  issueFacts(REPO, 3, { hasDoneWhen: false, labels: ['approved'] }),
  issueFacts(REPO, 4, { labels: ['approved', 'needs-decision'], parked: ['Cache in memory or on disk?'] }),
  issueFacts(REPO, 5, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] }),
]

describe('deriveRows decides each story once', () => {
  it('runs the table once per story', () => {
    calls.evaluateStory = 0
    const { rows } = deriveRows(sourcesOf(STORIES), NOW)
    expect(rows.filter((row) => row.kind === 'story')).toHaveLength(STORIES.length)
    expect(calls.evaluateStory).toBe(STORIES.length)
  })

  it('gives each row the disposition the oracle gives', () => {
    const { rows } = deriveRows(sourcesOf(STORIES), NOW)
    for (const story of STORIES) {
      const row = rows.find((r) => r.key === story.key)
      expect(row?.state.facts).toEqual(storyFacts(story, { ...DEFAULT_REPO_POLICY }, NOW).disposition)
    }
  })
})
