// docketship#342: a red PR younger than FIX_NEW_PR_WAIT_MS gets no Fix and a note. The note is a typed payload, so `fix-clear` and the card read its kind, not its prose.
import { describe, expect, it } from 'vitest'
import type { Row, SubjectKey } from '../../../src/core/model.js'
import { classifyFixNote } from '../../../src/core/red-card.js'
import { FIX_NEW_PR_WAIT_MS, type FixInput, fixSkipNotes } from '../../../src/launch/autostart.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'
import { prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const SHA = 'sha-7'
const NOW = new Date('2026-12-23T00:13:00.000Z')

const redRow = (): Row =>
  ({
    key: KEY, kind: 'pr', repo: REPO, title: KEY, url: 'https://github.com/x',
    state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why: ['checks'] } },
    presentation: { section: 'needs-you', label: 'x', actions: [] }, annotations: {}, hidden: false,
  }) as unknown as Row

const input = (createdAgoMs: number): FixInput => ({
  rows: [redRow()],
  issues: [],
  prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: SHA, createdAt: new Date(NOW.getTime() - createdAgoMs).toISOString() })],
  policyOf: () => ({ autostart: { max: 2 } }) as never,
  maxThreads: Number.POSITIVE_INFINITY,
  queued: () => false,
  automation: [],
  launches: [],
  now: NOW,
})

describe('the note of a red PR row inside the new-PR wait', () => {
  it('keeps its words and classifies as new-pr-wait', () => {
    const note = fixSkipNotes(input(60_000)).get(KEY)
    expect(note).toBeDefined()
    expect(fixNoteText(note ?? '')).toBe('this PR opened minutes ago; its author thread may not have linked it yet')
    expect(classifyFixNote(note)).toEqual({ kind: 'new-pr-wait' })
  })

  it('is not written once the PR is older than FIX_NEW_PR_WAIT_MS', () => {
    const note = fixSkipNotes(input(FIX_NEW_PR_WAIT_MS + 1_000)).get(KEY)
    expect(classifyFixNote(note).kind).not.toBe('new-pr-wait')
  })

  it('classifies the prose note an older hub wrote, which carries no marker', () => {
    expect(classifyFixNote('this PR opened minutes ago; its author thread may not have linked it yet')).toEqual({ kind: 'new-pr-wait' })
  })
})
