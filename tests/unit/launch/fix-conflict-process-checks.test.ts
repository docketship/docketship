// docketship#4329: a head that conflicts while its only failing checks wait on a person (moscow-review, hygiene, comment-present) gets a conflict-only Fix, so the launch
// reads as conflict-only for the cap (docketship#1604) and the PR does not land in `fix-exhausted` while it waits on a review. A head that also fails a code check keeps its counted Fix.
import { describe, expect, it } from 'vitest'
import type { AutomationRecord, Row, SubjectKey } from '../../../src/core/model.js'
import { fixDecisionsOf, fixSkipNotes, PICKED_NOTE, type FixInput } from '../../../src/launch/autostart.js'
import { prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const NOW = new Date('2026-11-27T12:00:00.000Z')
const failing = (...names: string[]) => names.map((name) => ({ name, signature: 'FAILURE' }))

const row = (why: Array<'checks' | 'conflict'>): Row =>
  ({
    key: KEY,
    kind: 'pr',
    repo: REPO,
    title: KEY,
    url: 'https://github.com/x',
    state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why } },
    presentation: { section: 'needs-you', need: 'fix', label: 'Red: checks failing', actions: [] },
    annotations: {},
    hidden: false,
  }) as unknown as Row

const input = (checks: string[], over: Partial<FixInput> = {}, why: Array<'checks' | 'conflict'> = ['checks', 'conflict']): FixInput => ({
  rows: [row(why)],
  issues: [],
  prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: 'sha-7', failingChecks: failing(...checks), requestedReviewers: ['kiya-Rah'] })],
  policyOf: () => ({ autostart: { max: 2 } }) as never,
  maxThreads: Number.POSITIVE_INFINITY,
  queued: () => false,
  automation: [],
  launches: [],
  now: NOW,
  ...over,
})
const spent = (...shas: string[]): AutomationRecord[] => shas.map((sha) => ({ threadId: KEY, rule: 'fix', key: sha, value: null, at: '2026-11-27T01:00:00.000Z' }) as AutomationRecord)

describe('a conflicting head whose only failing checks are on fix.skip_checks', () => {
  it('gets a conflict-only Fix pick', () => {
    const i = input(['moscow-review'])
    expect(fixDecisionsOf(i).picks).toEqual([expect.objectContaining({ key: KEY, headSha: 'sha-7', conflictOnly: true })])
    expect(fixSkipNotes(i).get(KEY)).toBe(PICKED_NOTE)
  })

  it('does not land in fix-exhausted after three Fix launches on earlier heads', () => {
    const decisions = fixDecisionsOf(input(['moscow-review'], { automation: spent('a', 'b', 'c') }))
    expect(decisions.picks).toEqual([expect.objectContaining({ key: KEY, conflictOnly: true })])
    expect(decisions.exhausted).toEqual([])
  })

  it('reads the repo list: a repo with no process checks keeps the counted Fix', () => {
    const decisions = fixDecisionsOf(input(['moscow-review'], { automation: spent('a', 'b', 'c'), fixSkipChecksOf: () => [] }))
    expect(decisions.picks).toEqual([])
    expect(decisions.exhausted).toEqual([{ key: KEY, headSha: 'sha-7' }])
  })
})

describe('a conflicting head that also fails a code check', () => {
  it('keeps the counted Fix when test-frontend fails beside moscow-review', () => {
    const decisions = fixDecisionsOf(input(['moscow-review', 'test-frontend']))
    expect(decisions.picks).toEqual([expect.objectContaining({ key: KEY, conflictOnly: false })])
  })

  it('lands in fix-exhausted after three Fix launches', () => {
    const decisions = fixDecisionsOf(input(['test-frontend'], { automation: spent('a', 'b', 'c') }))
    expect(decisions.picks).toEqual([])
    expect(decisions.exhausted).toEqual([{ key: KEY, headSha: 'sha-7' }])
  })

  it('keeps the counted Fix when the snapshot read no failing checks', () => {
    const decisions = fixDecisionsOf(input([], { prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: 'sha-7', failingChecks: undefined })] }))
    expect(decisions.picks).toEqual([expect.objectContaining({ key: KEY, conflictOnly: false })])
  })
})
