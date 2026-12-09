// FRAME-11 (#1725): `supplyOf()` turns the autostart queue, the close rate and the launch ledger into the runway the wall frame shows.
import { describe, expect, it } from 'vitest'
import { buildSupply, runwayOf, startsTodayOf } from '../../src/frame/supply.js'
import { storyFacts } from '../helpers/story-oracle.js'
import { DEFAULT_REPO_POLICY, type IssueFacts, type LaunchRecord, type Row } from '../../src/core/model.js'

const launch = (threadId: string, createdAt: string, autostart?: true): LaunchRecord => ({
  threadId, subjectKey: `story:acme/widgets#${threadId}`, kind: 'start', commandId: 'c', attempts: 1, branch: null, createdAt, attemptedAt: createdAt, sentAt: null, step: 'worktree',
  errorCode: null, errorText: null, dismissedAt: null, ...(autostart === true ? { autostart: true as const } : {}),
}) as LaunchRecord

describe('runwayOf', () => {
  it('38 stories at 5.1 closes per hour is 7.5 hours', () => {
    expect(runwayOf(38, 5.1)).toBe(7.5)
  })
  it('0 closes per hour is null, never Infinity', () => {
    expect(runwayOf(38, 0)).toBeNull()
    expect(runwayOf(0, 0)).toBeNull()
  })
})

describe('startsTodayOf', () => {
  const now = new Date(2026, 10, 3, 15, 0, 0)
  const at = (h: number, day = 3) => new Date(2026, 10, day, h, 0, 0).toISOString()
  it('counts launches with overrides.autostart as auto and the rest as manual, for the local day only', () => {
    const launches = [launch('a', at(9), true), launch('b', at(10), true), launch('c', at(11)), launch('d', at(23, 2), true), launch('e', at(1, 2))]
    expect(startsTodayOf(launches, now)).toEqual({ auto: 2, manual: 1 })
  })
})

describe('buildSupply: the queue follows blocked_by chains that no human gates', () => {
  const NOW = new Date('2026-11-04T16:00:00Z')
  const policyOf = (repo: string) => ({ autostart: repo === 'o/r' ? { max: 3, labels: [] } : null })

  const issueOf = (number: number, over: Partial<IssueFacts> = {}, repo = 'o/r'): IssueFacts =>
    ({
      key: `story:${repo}#${number}`, repo, number, kind: 'story', title: `story ${number}`, url: `https://github.com/${repo}/issues/${number}`, state: 'open', stateReason: null,
      createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', closedAt: null, labels: ['agent-ready'], marker: null, after: [], blockedBy: [], markerRefs: [],
      hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], children: [], epic: null, dataFindings: [], closingPrs: [], ...over,
    }) as IssueFacts
  const idleRow = (facts: IssueFacts): Row =>
    ({ key: facts.key, kind: 'story', repo: facts.repo, title: facts.title, url: facts.url, state: { kind: 'idle', t3: 'ok', facts: storyFacts(facts, DEFAULT_REPO_POLICY, NOW).disposition } }) as unknown as Row
  const withState = (row: Row, state: unknown): Row => ({ ...row, state }) as unknown as Row
  const blockedBy = (...numbers: number[]): Partial<IssueFacts> => ({ blockedBy: numbers.map((n) => ({ ref: `o/r#${n}`, state: 'open' as const })) })
  const queueOf = (issues: IssueFacts[], rows: Row[] = issues.map(idleRow)): number =>
    buildSupply({ rows, issues, policyOf, queued: () => false, automation: [], launches: [], cap: 4, now: NOW }).queue

  it('a ready story counts once, as before', () => {
    expect(queueOf([issueOf(1)])).toBe(1)
  })

  it('docketship#1514: a defect row awaiting its repro counts, until a repro launch spends it', () => {
    const defect = issueOf(1, { labels: ['agent-ready', 'defect'] })
    expect(queueOf([defect])).toBe(1)
    const spent = { subjectKey: defect.key, kind: 'repro', createdAt: '2026-11-04T00:00:00Z' } as LaunchRecord
    expect(buildSupply({ rows: [idleRow(defect)], issues: [defect], policyOf, queued: () => false, automation: [], launches: [spent], cap: 4, now: NOW }).queue).toBe(0)
  })

  it('a story blocked by a ready story counts, and so does a story blocked by that one', () => {
    expect(queueOf([issueOf(1), issueOf(2, blockedBy(1)), issueOf(3, blockedBy(2))])).toBe(3)
  })

  it('a story blocked by a story that runs a thread counts', () => {
    const running = issueOf(1)
    const rows = [withState(idleRow(running), { kind: 'busy', work: { kind: 'working', thread: { id: 't1' }, lastActivityAt: NOW.toISOString() }, facts: { kind: 'ready' } }), idleRow(issueOf(2, blockedBy(1)))]
    expect(queueOf([running, issueOf(2, blockedBy(1))], rows)).toBe(1)
  })

  it('a story blocked by a story in review counts', () => {
    const reviewed = issueOf(1)
    const rows = [withState(idleRow(reviewed), { kind: 'idle', t3: 'ok', facts: { kind: 'in-review', prs: [] } }), idleRow(issueOf(2, blockedBy(1)))]
    expect(queueOf([reviewed, issueOf(2, blockedBy(1))], rows)).toBe(1)
  })

  it('a story with a blocker GitHub counts and does not list stays out, alone or beside a ready listed blocker (#4829)', () => {
    expect(queueOf([issueOf(2, { unlistedBlockers: 1 })])).toBe(0)
    expect(queueOf([issueOf(1), issueOf(2, { ...blockedBy(1), unlistedBlockers: 1 })])).toBe(1)
  })

  it('a story blocked by an on-hold story stays out, and so does the story behind it', () => {
    const held = issueOf(1, { labels: ['agent-ready', 'on-hold'] })
    expect(queueOf([held, issueOf(2, blockedBy(1)), issueOf(3, blockedBy(2))])).toBe(0)
  })

  it('a story blocked by a story that needs James stays out', () => {
    const needsJames = issueOf(1, { labels: ['agent-ready', 'needs-decision'] })
    expect(queueOf([needsJames, issueOf(2, blockedBy(1))])).toBe(0)
  })

  it('a story with one agent-side blocker and one human-gated blocker stays out', () => {
    const held = issueOf(2, { labels: ['agent-ready', 'on-hold'] })
    expect(queueOf([issueOf(1), held, issueOf(3, blockedBy(1, 2))])).toBe(1)
  })

  it('a story blocked by a ready story in a repo without autostart stays out, since a human must start that story', () => {
    const elsewhere = issueOf(1, {}, 'o/other')
    const blocked = issueOf(2, { blockedBy: [{ ref: 'o/other#1', state: 'open' }] })
    expect(queueOf([elsewhere, blocked])).toBe(0)
  })

  it('a story blocked by an issue no row names stays out', () => {
    expect(queueOf([issueOf(2, blockedBy(99))])).toBe(0)
  })

  it('two stories that block each other stay out', () => {
    expect(queueOf([issueOf(1, blockedBy(2)), issueOf(2, blockedBy(1))])).toBe(0)
  })

  it('a blocked story that is itself labelled needs-decision stays out, though its blocker is ready', () => {
    expect(queueOf([issueOf(1), issueOf(2, { ...blockedBy(1), labels: ['agent-ready', 'needs-decision'] })])).toBe(1)
  })

  it('a story blocked by a closed story is ready, not chain-waiting, and counts once', () => {
    const closed = issueOf(1, { state: 'closed', closedAt: '2026-11-03T00:00:00Z' })
    expect(queueOf([closed, issueOf(2, { blockedBy: [{ ref: 'o/r#1', state: 'closed' }] })])).toBe(1)
  })

  it('runwayH uses the chain-inclusive queue', () => {
    const issues = [issueOf(1), issueOf(2, blockedBy(1)), issueOf(3, blockedBy(2))]
    const closed = Array.from({ length: 168 }, (_, i) => issueOf(100 + i, { state: 'closed', stateReason: 'completed', closedAt: '2026-11-04T10:00:00Z' }))
    const supply = buildSupply({ rows: issues.map(idleRow), issues: [...issues, ...closed], policyOf, queued: () => false, automation: [], launches: [], cap: 4, now: NOW })
    expect(supply.queue).toBe(3)
    expect(supply.runwayH).toBe(3)
  })
})
