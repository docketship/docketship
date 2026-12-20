// docketship#4303: pickMoscowReviews picks a red PR row whose failing checks are all process checks and include `moscow-review`.
import { describe, expect, it } from 'vitest'
import type { AutomationRecord, Row, SubjectKey } from '../../../src/core/model.js'
import { MOSCOW_REVIEW_RULE, MOSCOW_REVIEW_MAX_ROUNDS, pickMoscowReviews } from '../../../src/launch/moscow-review.js'
import { prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const failing = (...names: string[]) => names.map((name) => ({ name, signature: 'FAILURE' }))
const key = (n: number): SubjectKey => `pr:${REPO}#${n}`
const row = (n: number, why: Array<'checks' | 'conflict'> = ['checks'], state: Partial<Row['state']> = {}): Row =>
  ({ key: key(n), kind: 'pr', repo: REPO, title: key(n), url: 'https://github.com/x', state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why }, ...state }, presentation: { section: 'needs-you', need: 'fix', label: 'Red', actions: [] }, annotations: {}, hidden: false }) as unknown as Row

const pick = (over: Partial<Parameters<typeof pickMoscowReviews>[0]> = {}, names = ['moscow-review'], n = 7) =>
  pickMoscowReviews({
    rows: [row(n)],
    prs: [prSnapshot(REPO, n, { checks: 'failure', headSha: `sha-${n}`, failingChecks: failing(...names) })],
    automation: [],
    policyOf: () => ({ autostart: { max: 2 }, fixSkipChecks: ['moscow-review', 'hygiene', 'comment-present'] }) as never,
    maxThreads: Number.POSITIVE_INFINITY,
    queued: () => false,
    ...over,
  })

describe('pickMoscowReviews', () => {
  it('picks a head failing moscow-review alone, with its head sha', () => {
    expect(pick()).toEqual([{ key: key(7), repo: REPO, headSha: 'sha-7' }])
  })
  it('matches check names without regard to case', () => {
    expect(pick({}, ['MoSCoW-Review'])).toHaveLength(1)
  })
  it('picks a head that also fails hygiene or comment-present', () => {
    expect(pick({}, ['moscow-review', 'hygiene', 'comment-present'])).toHaveLength(1)
  })
  it('skips a head with a failing check a person does not own, a conflict, or no moscow-review', () => {
    expect(pick({}, ['moscow-review', 'test'])).toEqual([])
    expect(pick({ rows: [row(7, ['checks', 'conflict'])] })).toEqual([])
    expect(pick({}, ['hygiene'])).toEqual([])
  })
  it('skips a repo whose fix.skip_checks drops moscow-review (the repo turned the skip off)', () => {
    expect(pick({ policyOf: () => ({ autostart: { max: 2 }, fixSkipChecks: [] }) as never })).toEqual([])
  })
  it('skips a repo with no autostart, a draft, a head with no sha, a queued row and a busy row', () => {
    expect(pick({ policyOf: () => ({ autostart: null, fixSkipChecks: ['moscow-review'] }) as never })).toEqual([])
    expect(pick({ prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: 'sha-7', isDraft: true, failingChecks: failing('moscow-review') })] })).toEqual([])
    expect(pick({ prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: null, failingChecks: failing('moscow-review') })] })).toEqual([])
    expect(pick({ queued: () => true })).toEqual([])
    expect(pick({ rows: [row(7, ['checks'], { kind: 'busy', work: { kind: 'working', thread: { threadId: 't1' } } } as never)] })).toEqual([])
  })
  it('skips a head that already has a record, and picks a new head', () => {
    const spent: AutomationRecord[] = [{ threadId: key(7), rule: MOSCOW_REVIEW_RULE, key: 'sha-7', value: null, at: '2026-11-26T00:00:00.000Z' }]
    expect(pick({ automation: spent })).toEqual([])
    expect(pick({ automation: spent, prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: 'sha-8', failingChecks: failing('moscow-review') })] })).toHaveLength(1)
  })
  // docketship#2: every push makes a new head sha, so the per-sha record alone let one PR collect seven review passes.
  it('picks no review for a PR that has records for 3 different head shas, and picks one for a PR that has 2', () => {
    const at = '2026-11-26T00:00:00.000Z'
    const record = (sha: string): AutomationRecord => ({ threadId: key(7), rule: MOSCOW_REVIEW_RULE, key: sha, value: null, at })
    expect(MOSCOW_REVIEW_MAX_ROUNDS).toBe(3)
    expect(pick({ automation: [record('sha-4'), record('sha-5'), record('sha-6')] })).toEqual([])
    expect(pick({ automation: [record('sha-5'), record('sha-6')] })).toHaveLength(1)
  })
  it('counts the 3 rounds per PR: another PR with 3 records does not hold this one', () => {
    const at = '2026-11-26T00:00:00.000Z'
    const other = ['a', 'b', 'c'].map((sha): AutomationRecord => ({ threadId: key(9), rule: MOSCOW_REVIEW_RULE, key: sha, value: null, at }))
    expect(pick({ automation: other })).toHaveLength(1)
  })
  // docketship#300: a story thread that pushed the new head and ended `claims-done` leaves the PR row busy with ended work, and the pick read only idle rows, so three prediction PRs sat red for 21 hours.
  describe('a PR whose thread said done and pushed a new head after its review', () => {
    const doneRow = (n: number, draining = false): Row =>
      row(n, ['checks'], { kind: 'busy', facts: { kind: 'red', why: ['checks'] }, work: { kind: 'ended', draining, thread: { threadId: 't1', createdAt: '2026-12-19T20:00:00.000Z' }, ending: { kind: 'claims-done' } } } as never)
    const reviewed = (sha: string): AutomationRecord => ({ threadId: key(7), rule: MOSCOW_REVIEW_RULE, key: sha, value: null, at: '2026-12-19T20:30:00.000Z' })
    it('gets a confirming review that targets the current head sha', () => {
      expect(pick({ rows: [doneRow(7)], automation: [reviewed('sha-old')] })).toEqual([{ key: key(7), repo: REPO, headSha: 'sha-7' }])
    })
    it('gets the confirming review after a pure rebase: the head sha changed, whatever the patch holds', () => {
      const rebased = prSnapshot(REPO, 7, { checks: 'failure', headSha: 'rebased-sha', failingChecks: failing('moscow-review') })
      expect(pick({ rows: [doneRow(7)], prs: [rebased], automation: [reviewed('sha-old')] })).toEqual([{ key: key(7), repo: REPO, headSha: 'rebased-sha' }])
    })
    it('keeps the cap of 3 review heads per PR and the one record per head', () => {
      expect(pick({ rows: [doneRow(7)], automation: ['a', 'b', 'c'].map(reviewed) })).toEqual([])
      expect(pick({ rows: [doneRow(7)], automation: [reviewed('sha-7')] })).toEqual([])
    })
    it('waits while the ended thread still drains, and for a thread that did not say done', () => {
      expect(pick({ rows: [doneRow(7, true)] })).toEqual([])
      const asking = row(7, ['checks'], { kind: 'busy', facts: { kind: 'red', why: ['checks'] }, work: { kind: 'asking', thread: { threadId: 't1' }, question: 'q' } } as never)
      expect(pick({ rows: [asking] })).toEqual([])
    })
    it('takes no slot for the ended thread itself', () => {
      expect(pick({ rows: [doneRow(7)], policyOf: () => ({ autostart: { max: 1 }, fixSkipChecks: ['moscow-review'] }) as never })).toHaveLength(1)
    })
  })
  it('takes at most as many picks as the slot budget and the thread cap leave', () => {
    const rows = [1, 2, 3].map((n) => row(n))
    const prs = [1, 2, 3].map((n) => prSnapshot(REPO, n, { checks: 'failure', headSha: `sha-${n}`, failingChecks: failing('moscow-review') }))
    expect(pick({ rows, prs, slotBudget: 2 })).toHaveLength(2)
    expect(pick({ rows, prs, maxThreads: 1 })).toHaveLength(1)
    expect(pick({ rows, prs, slotBudget: 0 })).toEqual([])
  })
  it("takes at most the repo's autostart max less the repo's running threads", () => {
    const rows = [1, 2, 3].map((n) => row(n))
    const prs = [1, 2, 3].map((n) => prSnapshot(REPO, n, { checks: 'failure', headSha: `sha-${n}`, failingChecks: failing('moscow-review') }))
    const policyOf = () => ({ autostart: { max: 1 }, fixSkipChecks: ['moscow-review'] }) as never
    expect(pick({ rows, prs, policyOf })).toHaveLength(1)
    const running = row(9, ['checks'], { kind: 'busy', work: { kind: 'working', thread: { threadId: 't1' } } } as never)
    expect(pick({ rows: [running, ...rows], prs, policyOf })).toEqual([])
  })
  it('drains a backlog over ticks: each tick records its picks and the next tick takes the heads left', () => {
    const rows = [1, 2, 3].map((n) => row(n))
    const prs = [1, 2, 3].map((n) => prSnapshot(REPO, n, { checks: 'failure', headSha: `sha-${n}`, failingChecks: failing('moscow-review') }))
    const automation: AutomationRecord[] = []
    const seen: SubjectKey[] = []
    for (let tick = 0; tick < 4; tick += 1) {
      const picks = pick({ rows, prs, automation, maxThreads: 1 })
      expect(picks.length).toBeLessThanOrEqual(1)
      for (const p of picks) {
        seen.push(p.key)
        automation.push({ threadId: p.key, rule: MOSCOW_REVIEW_RULE, key: p.headSha, value: null, at: '2026-11-26T00:00:00.000Z' })
      }
    }
    expect(seen).toEqual([key(1), key(2), key(3)])
  })
})
