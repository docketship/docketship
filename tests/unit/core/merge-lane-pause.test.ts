// docketship#4082 (reqts/merge-pause.md): the merge lane's pause switch and freeze windows, read by the pure lane.
import { describe, expect, it } from 'vitest'
import { mergeLane } from '../../../src/core/automation.js'
import { prFacts } from '../../../src/core/facts.js'
import { laneHoldOf, laneSubject, WORKSPACE_LANE } from '../../../src/core/merge-pause.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { AutomationRecord, Facts, PolicySnapshot, PrSnapshot, RepoPolicy, Row } from '../../../src/core/model.js'
import { present } from '../../../src/core/present.js'

const NOW = new Date('2026-12-25T12:00:00.000Z')
const MIN = 60_000
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString()
const mergeTrue: RepoPolicy = { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true }

const prOf = (repo: string, number: number, over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  key: `pr:${repo}#${number}`, repo, number, title: 'pr', url: `https://github.com/${repo}/pull/${number}`, isDraft: false, checks: 'success', mergeable: 'MERGEABLE',
  reviewDecision: null, headRef: `b${number}`, baseRef: 'develop', headSha: `sha${number}`, labels: [], createdAt: ago(8 * 60 * MIN), body: '', files: [], filesTruncated: false, closes: [], reviewedSha: null, ...over,
})
const rowOf = (snap: PrSnapshot, facts: Facts): Row => ({
  key: snap.key, kind: 'pr', repo: snap.repo, title: snap.title, url: snap.url, state: { kind: 'idle', facts, t3: 'ok' },
  presentation: { section: 'running', label: 'x', actions: [] }, annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, hidden: false,
})
const autoRow = (snap: PrSnapshot): Row => rowOf(snap, prFacts(snap, [], mergeTrue, NOW))
const record = (threadId: string, rule: 'merge-pause' | 'merge-resume', at: string, value: string | null = null): AutomationRecord => ({ threadId, rule, key: null, value, at })
const policyOf = (freeze: RepoPolicy['mergeFreeze'], repo = 'o/r'): PolicySnapshot => ({ repos: { [repo]: { ...mergeTrue, ...(freeze === undefined ? {} : { mergeFreeze: freeze }) } } })

const lane = (rows: Row[], prs: PrSnapshot[], extra: { automation?: AutomationRecord[]; policy?: PolicySnapshot; now?: Date } = {}) =>
  mergeLane({ rows, prs, automation: extra.automation ?? [], policy: extra.policy, now: extra.now ?? NOW })

describe('merge lane pause (docketship#4082)', () => {
  const a = prOf('o/r', 1)
  const b = prOf('o/s', 2)

  it('returns no auto-merge action for a paused repo while another repo still merges', () => {
    const out = lane([autoRow(a), autoRow(b)], [a, b], { automation: [record(laneSubject('o/r'), 'merge-pause', ago(10 * MIN), 'registry outage')] })
    expect(out.actions.map((x) => x.subject)).toEqual([b.key])
    expect(out.queued.get(a.key)).toBe('paused: registry outage')
  })

  it('a resume record newer than the pause lifts it, and a later pause holds again (fold in at order)', () => {
    const records = [record(laneSubject('o/r'), 'merge-resume', ago(5 * MIN)), record(laneSubject('o/r'), 'merge-pause', ago(10 * MIN), 'first')]
    expect(lane([autoRow(a)], [a], { automation: records }).actions).toHaveLength(1)
    const again = [...records, record(laneSubject('o/r'), 'merge-pause', ago(1 * MIN), 'second')]
    const held = lane([autoRow(a)], [a], { automation: again })
    expect(held.actions).toEqual([])
    expect(held.queued.get(a.key)).toBe('paused: second')
  })

  it('a workspace pause holds every repo, and a repo resume does not lift it', () => {
    const records = [record(WORKSPACE_LANE, 'merge-pause', ago(10 * MIN), 'github outage'), record(laneSubject('o/r'), 'merge-resume', ago(5 * MIN))]
    const out = lane([autoRow(a), autoRow(b)], [a, b], { automation: records })
    expect(out.actions).toEqual([])
    expect(out.queued.get(b.key)).toBe('paused: github outage')
  })

  it('a freeze window holds the repo inside [from, to) and releases it at the close', () => {
    const windows = [{ from: ago(60 * MIN), to: new Date(NOW.getTime() + 60 * MIN).toISOString(), reason: 'holiday' }]
    const inside = lane([autoRow(a)], [a], { policy: policyOf(windows) })
    expect(inside.actions).toEqual([])
    expect(inside.queued.get(a.key)).toBe(`frozen until ${windows[0]!.to}: holiday`)
    const atClose = lane([autoRow(a)], [a], { policy: policyOf(windows), now: new Date(windows[0]!.to) })
    expect(atClose.actions.map((x) => x.subject)).toEqual([a.key])
  })

  it('laneHoldOf names the pause before a freeze and reads nothing for a repo with neither', () => {
    const windows = [{ from: ago(MIN), to: new Date(NOW.getTime() + MIN).toISOString(), reason: 'holiday' }]
    expect(laneHoldOf('o/r', [record(laneSubject('o/r'), 'merge-pause', ago(2 * MIN), 'x')], windows, NOW)).toBe('paused: x')
    expect(laneHoldOf('o/r', [], [], NOW)).toBeNull()
  })

  it('the PR row reads `paused: <reason>` instead of the merge time', () => {
    const facts = prFacts(a, [], mergeTrue, NOW, null, null, null, false, 'paused: registry outage')
    expect(facts).toMatchObject({ kind: 'auto', held: 'paused: registry outage' })
    const label = present({ kind: 'idle', facts, t3: 'ok' }, { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, mergeTrue, { kind: 'pr', closesIssue: false }).label
    expect(label).toBe('paused: registry outage')
  })

  it('a red PR keeps reading red under a pause, so its Fix thread still starts', () => {
    const red = prOf('o/r', 3, { checks: 'failure' })
    expect(prFacts(red, [], mergeTrue, NOW, null, null, null, false, 'paused: registry outage')).toMatchObject({ kind: 'red', why: ['checks'] })
    expect(prFacts(prOf('o/r', 4, { checks: 'pending' }), [], mergeTrue, NOW, null, null, null, false, 'paused: x')).toEqual({ kind: 'checking' })
  })

  it('a repo with no pause and no window derives the same row as before', () => {
    expect(prFacts(a, [], mergeTrue, NOW)).toEqual({ kind: 'auto', mergesAt: expect.any(String) })
    expect(prFacts(a, [], mergeTrue, NOW)).not.toHaveProperty('held')
  })
})
