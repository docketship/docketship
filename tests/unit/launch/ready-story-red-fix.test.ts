// docketship#4325: a closing story reads `ready` with its PR open only through the `wake undelivered` marker. Start is refused while the PR is open, so the PR's Fix is not held on that story.
import { describe, expect, it } from 'vitest'
import type { Row, SubjectKey } from '../../../src/core/model.js'
import { fixDecisionsOf, PICKED_NOTE, type FixInput } from '../../../src/launch/autostart.js'
import { fixSkipNotes } from '../../helpers/fix-note-texts.js'
import { issueFacts, prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const STORY: SubjectKey = `story:${REPO}#3`
const SHA = 'sha-7'

const row = (key: SubjectKey, kind: 'pr' | 'story', facts: unknown): Row =>
  ({ key, kind, repo: REPO, title: key, url: 'https://github.com/x', state: { kind: 'idle', t3: 'ok', facts }, presentation: { section: 'needs-you', label: 'x', actions: [] }, annotations: {}, hidden: false }) as unknown as Row

const input = (labels: string[] = []): FixInput => ({
  rows: [row(KEY, 'pr', { kind: 'red', why: ['checks', 'conflict'] }), row(STORY, 'story', { kind: 'ready' })],
  issues: [issueFacts(REPO, 3, { labels, closingPrs: [{ repo: REPO, number: 7, url: `https://github.com/${REPO}/pull/7` }] })],
  prs: [prSnapshot(REPO, 7, { checks: 'failure', mergeable: 'CONFLICTING', headSha: SHA, closes: [STORY] })],
  policyOf: () => ({ autostart: { max: 2 } }) as never,
  maxThreads: Number.POSITIVE_INFINITY,
  queued: () => false,
  automation: [],
  launches: [],
  now: new Date('2026-11-27T12:00:00.000Z'),
})

describe('a red PR whose closing story reads ready', () => {
  it('is a Fix pick, and its note names no story', () => {
    expect(fixDecisionsOf(input()).picks).toEqual([expect.objectContaining({ key: KEY, headSha: SHA, conflictOnly: false })])
    expect(fixSkipNotes(input()).get(KEY)).toBe(PICKED_NOTE)
  })

  it.each(['ready-for-human', 'standing'])('gets no Fix while the story carries %s, and the note names the label', (label) => {
    expect(fixDecisionsOf(input([label])).picks).toEqual([])
    expect(fixSkipNotes(input([label])).get(KEY)).toBe(`story #3 ${label}`)
  })
})
