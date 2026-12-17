// docketship#2648 (reqts/hub-event-derive.md, rule 5): evaluating only the subjects a feed names, plus the subjects a runner still owes work on, leaves no due settle action behind and fires none the whole-world `due()` would not.
// The oracle is the bridge's `due()` and `cancelledSettles` over every row. Each step changes the world, takes the feed's changed subjects, runs the scoped evaluation, applies its actions as records, and then asks the oracle what is still due.
import { describe, expect, it } from 'vitest'
import { due } from '../../../src/core/automation.ts'
import { cancelledSettles } from '../../../src/core/cancelled-settles.ts'
import { DEFAULT_REPO_POLICY, type AutomationAction, type AutomationRecord, type IssueFacts, type LaunchRecord, type PrSnapshot, type SubjectKey, type ThreadFacts } from '../../../src/core/model.ts'
import { bind, threadIdFor } from '../../../src/core/work.ts'
import { DEFAULT_BUDGETS } from '../../../src/core/model.ts'
import { isStandingRow } from '../../../packages/hub/src/automation-github.ts'
import { scopedDueInput } from '../../../packages/hub/src/automation-scope.ts'
import type { HubWorld } from '../../../packages/hub/src/automation-world.ts'
import { testRowFeed } from '../../helpers/hub-row-feed.ts'
import { iso, message, MIN, pr as prFixture, REPO, T0, thread } from '../../helpers/runtime-fixtures.ts'

const DONE = 'done.\nYOU CAN SETTLE THIS ISSUE NOW.'
const storyKey = (n: number): SubjectKey => `story:${REPO}#${n}`
const issueOf = (n: number, over: Partial<IssueFacts> = {}): IssueFacts => ({
  key: storyKey(n), repo: REPO, number: n, kind: 'story', title: `Story ${n}`, url: `https://github.com/${REPO}/issues/${n}`, state: 'open', stateReason: null,
  createdAt: iso(-10 * 24 * 60 * MIN), updatedAt: iso(-60 * MIN), closedAt: null, labels: [], marker: null, blockedBy: [], markerRefs: [], hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [],
  children: [], epic: null, dataFindings: [], closingPrs: [], ...over,
})
const idOf = (n: number, tag = 'a'): string => threadIdFor(storyKey(n), `${tag.repeat(8)}-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`)
const threadOf = (n: number, over: Partial<ThreadFacts> = {}, tag = 'a'): ThreadFacts => thread({ threadId: idOf(n, tag), ...over })
const launchOf = (n: number): LaunchRecord => ({ threadId: idOf(n), subjectKey: storyKey(n), kind: 'start', commandId: `c${n}`, branch: null, createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN), sentAt: iso(-60 * MIN), attempts: 1, step: 'thread', errorCode: null, errorText: null }) as LaunchRecord

interface World { issues: IssueFacts[]; prs: PrSnapshot[]; threads: ThreadFacts[]; launches: LaunchRecord[]; automation: AutomationRecord[] }
const keyOf = (a: AutomationAction): string => `${a.rule}|${'threadId' in a ? a.threadId : ''}`
const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }

describe('scoped settle evaluation equals the whole-world evaluation (docketship#2648)', () => {
  it('fires every due settle action and none extra over a sequence of world changes', async () => {
    const w: World = { issues: [1, 2, 3, 4, 5, 6, 7].map((n) => issueOf(n)), prs: [], threads: [1, 2, 3, 4, 5, 6, 7].map((n) => threadOf(n, { messages: [message(`w${n}`, 'working on it')] })), launches: [], automation: [] }
    const ledger = () => ({ launches: w.launches, adopted: {}, snoozes: [], automation: w.automation })
    const feed = testRowFeed({ github: () => ({ issues: w.issues, prs: w.prs, envs: [], problem: null }), threads: () => w.threads, ledger, policy: () => policy }, () => new Date(T0))
    const worldOf = (): HubWorld => ({ at: new Date(T0), threads: w.threads, github: { issues: w.issues, prs: w.prs, envs: [], problem: null }, ledger: ledger(), policy, t3: { threads: w.threads, problem: null } })
    let carry = new Set<SubjectKey>()
    const fired: string[] = []

    const oracle = async (): Promise<AutomationAction[]> => {
      await feed.settle()
      const rows = [...w.issues.map((i) => i.key), ...w.prs.map((p) => p.key)].flatMap((key) => feed.rowOf(key) ?? [])
      const world = worldOf()
      const found = due({ rows, bound: bind(w.threads, world.ledger), allThreads: new Map(w.threads.map((t) => [t.threadId, t])), launches: w.launches, automation: w.automation, prs: w.prs, issues: w.issues, budgets: DEFAULT_BUDGETS, now: world.at })
        .filter((a) => ['settle-on-done', 'settle-superseded', 'settle-blocked'].includes(a.rule))
      return [...found, ...cancelledSettles({ rows, ledger: world.ledger, t3: world.t3, foreign: () => false })]
    }
    const step = async (name: string, change: () => void, expectDue: string[]): Promise<void> => {
      change()
      const batch = await feed.take('settle')
      const working = new Set([...batch.subjects, ...carry])
      const expected = (await oracle()).map(keyOf).sort()
      expect(expected, `${name}: the oracle finds the rules the step is built to trigger`).toEqual(expectDue.sort())
      const world = worldOf()
      const scope = scopedDueInput(world, working, feed.rowOf)
      const actions = [...due(scope.input).filter((a) => ['settle-on-done', 'settle-superseded', 'settle-blocked'].includes(a.rule)), ...cancelledSettles({ rows: scope.rows, ledger: world.ledger, t3: world.t3, foreign: () => false })]
      expect(actions.map(keyOf).sort(), `${name}: scoped equals whole-world`).toEqual(expected)
      for (const a of actions) {
        fired.push(keyOf(a))
        w.automation.push({ threadId: 'threadId' in a ? a.threadId : '', rule: a.rule, key: a.rule === 'settle-cancelled' ? a.subject : null, value: null, at: iso(0), status: 'sent' } as AutomationRecord)
        w.threads = w.threads.map((t) => (t.threadId === ('threadId' in a ? a.threadId : '') ? { ...t, settledAt: iso(0), updatedAt: iso(0) } : t))
      }
      carry = new Set(actions.map((a) => a.subject))
      // After the actions are recorded and their threads settled, the oracle finds nothing left.
      await feed.take('settle')
      expect(await oracle(), `${name}: nothing is left due`).toEqual([])
    }

    await step('an open story whose thread ended with the settle block and no PR', () => {
      w.threads = w.threads.map((t) => (t.threadId === idOf(1) ? { ...t, messages: [message('d1', DONE)] } : t))
    }, [`settle-on-done|${idOf(1)}`])

    await step('a closed story settles its done thread, the thread carried by a PR row', () => {
      w.prs = [prFixture({ key: `pr:${REPO}#12`, number: 12, closes: [storyKey(2)], headRef: 'feature/x' })]
      w.threads = w.threads.map((t) => (t.threadId === idOf(2) ? { ...t, pullRequests: [{ repo: REPO, number: 12, url: 'https://github.com/acme/app/pull/12', source: 'tool' }] as never, messages: [message('d2', DONE)] } : t))
    }, [])

    await step('the story closes under a done thread whose PR row carries it', () => {
      w.issues = w.issues.map((i) => (i.number === 2 ? issueOf(2, { state: 'closed', stateReason: 'completed', closedAt: iso(-MIN) }) : i))
    }, [`settle-on-done|${idOf(2)}`])

    await step('a newer thread on the same story supersedes the older one', () => {
      w.threads = [...w.threads, threadOf(3, { createdAt: iso(-5 * MIN), messages: [message('n3', 'new work')], runs: [{ status: 'running', ordinal: 1, requestedAt: iso(-5 * MIN), runId: null }] }, 'b')]
    }, [`settle-superseded|${idOf(3)}`])

    await step('a thread cancelled with a launch record', () => {
      w.launches = [launchOf(5)]
      w.threads = w.threads.map((t) => (t.threadId === idOf(5) ? { ...t, runs: [{ status: 'cancelled', ordinal: 1, requestedAt: iso(-60 * MIN), runId: 'r1' }] } : t))
    }, [`settle-cancelled|${idOf(5)}`])

    await step('nothing changes', () => undefined, [])
    expect(fired.length).toBe(4)
  })

  // docketship#292: an epic's passing verify thread settles once a child story closes after the verify run launched. The epic row (one closed child, same count) does not change when that child's `closedAt` advances, so the scope must widen from the child story to its epic.
  it('settles an epic verify thread in the scoped evaluation when a child story closes after the verify run launched', async () => {
    const EPIC = `epic:${REPO}#60` as SubjectKey
    const CHILD = storyKey(61)
    const VERIFY = threadIdFor(EPIC, 'dddddddd-aaaa-4aaa-8aaa-000000000060')
    const childOf = (closedAt: string, title = 'Story 61'): IssueFacts => issueOf(61, { state: 'closed', stateReason: 'completed', closedAt, epic: EPIC, title })
    const w: World = {
      issues: [issueOf(60, { key: EPIC, kind: 'epic', title: 'EPIC: mirror', url: `https://github.com/${REPO}/issues/60`, children: [{ ref: `${REPO}#61`, state: 'closed' }] }), childOf(iso(-60 * MIN))],
      prs: [],
      threads: [thread({ threadId: VERIFY, messages: [message('verify60', 'WAITING ON OWNER: epic verification passed (docketship closes the epic unless a hold keeps it for the owner)')] })],
      launches: [{ ...launchOf(60), threadId: VERIFY, subjectKey: EPIC, kind: 'verify', createdAt: iso(-30 * MIN) }],
      automation: [],
    }
    const ledger = () => ({ launches: w.launches, adopted: {}, snoozes: [], automation: w.automation })
    const feed = testRowFeed({ github: () => ({ issues: w.issues, prs: w.prs, envs: [], problem: null }), threads: () => w.threads, ledger, policy: () => policy }, () => new Date(T0))
    const worldOf = (): HubWorld => ({ at: new Date(T0), threads: w.threads, github: { issues: w.issues, prs: w.prs, envs: [], problem: null }, ledger: ledger(), policy, t3: { threads: w.threads, problem: null } })
    const settles = (found: AutomationAction[]): string[] => found.filter((a) => a.rule === 'settle-superseded').map(keyOf).sort()
    let carry = new Set<SubjectKey>()

    const oracle = async (): Promise<string[]> => {
      await feed.settle()
      const rows = [...w.issues.map((i) => i.key), ...w.prs.map((p) => p.key)].flatMap((key) => feed.rowOf(key) ?? [])
      const world = worldOf()
      return settles(due({ rows, bound: bind(w.threads, world.ledger), allThreads: new Map(w.threads.map((t) => [t.threadId, t])), launches: w.launches, automation: w.automation, prs: w.prs, issues: w.issues, budgets: DEFAULT_BUDGETS, now: world.at }))
    }
    const step = async (name: string, change: () => void, expectDue: string[]): Promise<void> => {
      change()
      const batch = await feed.take('settle')
      const expected = await oracle()
      expect(expected, `${name}: the oracle finds what the step is built to trigger`).toEqual(expectDue)
      const scope = scopedDueInput(worldOf(), new Set([...batch.subjects, ...carry]), feed.rowOf)
      const found = due(scope.input)
      expect(settles(found), `${name}: scoped equals whole-world`).toEqual(expected)
      for (const a of found.filter((f) => f.rule === 'settle-superseded')) {
        w.automation.push({ threadId: 'threadId' in a ? a.threadId : '', rule: a.rule, key: null, value: null, at: iso(0), status: 'sent' } as AutomationRecord)
        w.threads = w.threads.map((t) => (t.threadId === ('threadId' in a ? a.threadId : '') ? { ...t, settledAt: iso(0), updatedAt: iso(0) } : t))
      }
      carry = new Set(found.filter((f) => f.rule === 'settle-superseded').map((f) => f.subject))
      await feed.take('settle')
      expect(await oracle(), `${name}: nothing is left due`).toEqual([])
    }

    await step('every child story closed before the verify run launched', () => undefined, [])
    // The feed names the child story (its title moved with the reclose) and not the epic: the epic still lists one closed child, so its row is the same.
    await step('the child story closes again after the verify run launched', () => {
      w.issues = w.issues.map((i) => (i.key === CHILD ? childOf(iso(-10 * MIN), 'Story 61, reclosed') : i))
    }, [`settle-superseded|${VERIFY}`])
  })

  it('widens the subjects to every subject that shares a thread with one asked for, and to a dk thread whose story has no row', async () => {
    const issues = [issueOf(2), issueOf(9)]
    const prs = [prFixture({ key: `pr:${REPO}#12`, number: 12, closes: [storyKey(2)], headRef: 'feature/x' })]
    const t = threadOf(2, { pullRequests: [{ repo: REPO, number: 12, source: 'agent' }], messages: [message('d2', DONE)] })
    const orphan = threadOf(7, { messages: [message('d7', DONE)] })
    const threads = [t, orphan]
    const ledger = { launches: [], adopted: {}, snoozes: [], automation: [] }
    const feed = testRowFeed({ github: () => ({ issues, prs, envs: [], problem: null }), threads: () => threads, ledger: () => ledger, policy: () => policy }, () => new Date(T0))
    await feed.take('settle')
    const world: HubWorld = { at: new Date(T0), threads, github: { issues, prs, envs: [], problem: null }, ledger, policy, t3: { threads, problem: null } }
    const only = scopedDueInput(world, new Set([storyKey(2)]), feed.rowOf)
    expect([...only.subjects].sort()).toEqual([`pr:${REPO}#12`, storyKey(2)].sort())
    expect(only.rows.map((r) => r.key).sort()).toEqual([`pr:${REPO}#12`, storyKey(2)].sort())
    expect([...only.input.allThreads.keys()]).toEqual([t.threadId])
    // Story 7 is not in the snapshot: no row carries its thread, and naming the subject reads the thread so the orphan rule can settle it.
    const gone = scopedDueInput(world, new Set([storyKey(7)]), feed.rowOf)
    expect(gone.rows).toEqual([])
    expect([...gone.input.allThreads.keys()]).toEqual([orphan.threadId])
    expect(due(gone.input).map(keyOf)).toEqual([`settle-on-done|${orphan.threadId}`])
  })

  it('fires a nudge the clock releases with no row change, and every goal, as the whole-world evaluation does', async () => {
    const clock = { at: T0 }
    const MESSAGE_RULES = ['goal', 'nudge', 'wake', 'stop-wakes']
    const w: World = { issues: [1, 2, 3].map((n) => issueOf(n)), prs: [], threads: [1, 2, 3].map((n) => threadOf(n, { messages: [message(`w${n}`, 'working on it')], runs: [{ status: 'running', ordinal: 1, requestedAt: iso(-60 * MIN), runId: null }] })), launches: [1, 2, 3].map(launchOf), automation: [] }
    const ledger = () => ({ launches: w.launches, adopted: {}, snoozes: [], automation: w.automation })
    const feed = testRowFeed({ github: () => ({ issues: w.issues, prs: w.prs, envs: [], problem: null }), threads: () => w.threads, ledger, policy: () => policy }, () => new Date(clock.at))
    await feed.take('message')
    const at = (): HubWorld => ({ at: new Date(clock.at), threads: w.threads, github: { issues: w.issues, prs: w.prs, envs: [], problem: null }, ledger: ledger(), policy, t3: { threads: w.threads, problem: null } })
    const full = async (): Promise<string[]> => {
      await feed.settle()
      const rows = [...w.issues.map((i) => i.key), ...w.prs.map((p) => p.key)].flatMap((key) => feed.rowOf(key) ?? [])
      const world = at()
      return due({ rows, bound: bind(w.threads, world.ledger), allThreads: new Map(w.threads.map((t) => [t.threadId, t])), launches: w.launches, automation: w.automation, prs: w.prs, issues: w.issues, budgets: DEFAULT_BUDGETS, now: world.at })
        .filter((a) => MESSAGE_RULES.includes(a.rule)).map(keyOf).sort()
    }
    const scoped = async (changed: ReadonlySet<SubjectKey>): Promise<string[]> => {
      const scope = scopedDueInput(at(), changed, feed.rowOf, { live: true })
      return due(scope.input).filter((a) => MESSAGE_RULES.includes(a.rule)).map(keyOf).sort()
    }

    // Story 1's thread ended without the settle block while its PR (opened 5 minutes ago, checks not registered) is still settling: the nudge waits.
    w.prs = [prFixture({ key: `pr:${REPO}#21`, number: 21, closes: [storyKey(1)], headRef: 'story/1', checks: 'none', createdAt: iso(-5 * MIN) })]
    w.threads = w.threads.map((t) => (t.threadId === idOf(1) ? { ...t, runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-60 * MIN), runId: null }], messages: [message('s1', 'I think that is all.')] } : t))
    const first = await feed.take('message')
    expect(await scoped(first.subjects)).toEqual(await full())
    expect(await full()).toEqual([])

    // The clock passes the PR's settle window. Nothing changed in the sources; the live thread is evaluated and the nudge is due.
    clock.at += 6 * MIN
    await feed.settle()
    const quiet = await feed.take('message')
    const expected = await full()
    expect(expected).toEqual([`nudge|${idOf(1)}`])
    expect(await scoped(quiet.subjects)).toEqual(expected)
    // Without the live threads the quiet step would miss it unless the feed named the subject.
    const withoutLive = scopedDueInput(at(), quiet.subjects, feed.rowOf)
    if (quiet.subjects.size === 0) expect(due(withoutLive.input).map(keyOf)).toEqual([])
  })

  // docketship#2633: the github runner's scope is the changed subjects, its carry, its standing set and the live threads. The oracle is `due()` over every row.
  it('fires the merge lane, close-claimed and close-epic exactly as the whole-world evaluation does, with the standing set keeping the queue whole', async () => {
    const GITHUB_RULES = ['auto-merge', 'close-claimed', 'close-epic', 'settle-superseded', 'settle-untyped', 'settle-stalled']
    const open = (n: number): PrSnapshot => prFixture({ key: `pr:${REPO}#${n}`, number: n, headRef: `feature/${n}`, checks: 'success', createdAt: iso(-(100 - n) * MIN - 6 * 60 * MIN), headSha: `${String(n).padStart(2, '0')}`.repeat(20) })
    const repoPolicy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' as const } } }
    const w: World = { issues: [1, 2, 3].map((n) => issueOf(n)), prs: [], threads: [], launches: [], automation: [] }
    const ledger = () => ({ launches: w.launches, adopted: {}, snoozes: [], automation: w.automation })
    const feed = testRowFeed({ github: () => ({ issues: w.issues, prs: w.prs, envs: [], problem: null }), threads: () => w.threads, ledger, policy: () => repoPolicy }, () => new Date(T0))
    const standing = new Set<SubjectKey>()
    let carry = new Set<SubjectKey>()
    const key = (a: AutomationAction): string => `${a.rule}|${a.subject}`
    const worldOf = (): HubWorld => ({ at: new Date(T0), threads: w.threads, github: { issues: w.issues, prs: w.prs, envs: [], problem: null }, ledger: ledger(), policy: repoPolicy, t3: { threads: w.threads, problem: null } })
    const oracle = async (): Promise<string[]> => {
      await feed.settle()
      const rows = [...w.issues.map((i) => i.key), ...w.prs.map((p) => p.key)].flatMap((k) => feed.rowOf(k) ?? [])
      const world = worldOf()
      return due({ rows, rowOf: feed.rowOf, bound: bind(w.threads, world.ledger), allThreads: new Map(w.threads.map((t) => [t.threadId, t])), launches: w.launches, automation: w.automation, prs: w.prs, issues: w.issues, budgets: DEFAULT_BUDGETS, now: world.at })
        .filter((a) => GITHUB_RULES.includes(a.rule)).map(key).sort()
    }
    const step = async (name: string, change: () => void, expectDue: string[], apply: (a: AutomationAction) => void): Promise<void> => {
      change()
      const batch = await feed.take('github')
      for (const subject of batch.subjects) {
        if (isStandingRow(feed.rowOf(subject))) standing.add(subject)
        else standing.delete(subject)
      }
      carry = new Set([...batch.subjects, ...carry])
      const expected = await oracle()
      expect(expected, `${name}: the oracle finds the rules the step is built to trigger`).toEqual(expectDue.sort())
      const scope = scopedDueInput(worldOf(), new Set([...carry, ...standing]), feed.rowOf, { live: true })
      const actions = due(scope.input).filter((a) => GITHUB_RULES.includes(a.rule))
      expect(actions.map(key).sort(), `${name}: scoped equals whole-world`).toEqual(expected)
      for (const a of actions) apply(a)
      carry = new Set(actions.map((a) => a.subject))
      const after = await feed.take('github')
      for (const subject of after.subjects) {
        if (isStandingRow(feed.rowOf(subject))) standing.add(subject)
        else standing.delete(subject)
      }
    }
    // The PR that shares files with the most other open PRs goes first (31 touches a.ts and b.ts; 32 is older but touches only a.ts), one merge per repo.
    const merged = (a: AutomationAction): void => {
      if (a.rule !== 'auto-merge') return
      w.prs = w.prs.filter((p) => p.key !== a.subject)
    }
    await step('three green auto PRs, one repo', () => {
      w.prs = [{ ...open(31), files: ['a.ts', 'b.ts'] }, { ...open(32), createdAt: iso(-20 * 60 * MIN), files: ['a.ts'] }, { ...open(34), files: ['b.ts'] }]
    }, [`auto-merge|pr:${REPO}#31`], merged)
    // PR 31 merged and left the snapshot. The feed names only 31; 32 and 34 are standing, so the lane still ranks them and the oldest goes next.
    await step('the lane merges the next PR; the feed names only the merged one', () => undefined, [`auto-merge|pr:${REPO}#32`], merged)
    await step('the last PR merges', () => undefined, [`auto-merge|pr:${REPO}#34`], merged)

    // A story whose thread settled with the done block and no open PR closes (close-claimed): the row reads done-claimed with autoClose.
    await step('a settled done thread on an open story', () => {
      w.threads = [threadOf(1, { runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-60 * MIN), runId: null }], messages: [message('d1', DONE)], settledAt: iso(-MIN), branch: 'story/1-the-thing' })]
    }, [`close-claimed|${storyKey(1)}`], (a) => {
      if (a.rule !== 'close-claimed') return
      w.automation.push({ threadId: a.threadId, rule: 'close-claimed', key: null, value: null, at: iso(0), status: 'sent' } as AutomationRecord)
      w.issues = w.issues.map((i) => (i.key === a.subject ? issueOf(1, { state: 'closed', stateReason: 'completed', closedAt: iso(-MIN) }) : i))
    })

    // An epic whose stories are all closed closes once its verify run passes (close-epic, docketship#4857).
    const EPIC = `epic:${REPO}#40`
    const VERIFY = threadIdFor(EPIC, 'cccccccc-aaaa-4aaa-8aaa-000000000040')
    await step('an epic whose stories are all closed and whose verify run passed', () => {
      w.threads = [...w.threads, thread({ threadId: VERIFY, messages: [message('verify40', 'WAITING ON OWNER: epic verification passed (docketship closes the epic unless a hold keeps it for the owner)')] })]
      w.launches = [...w.launches, { ...launchOf(40), threadId: VERIFY, subjectKey: EPIC, kind: 'verify', createdAt: iso(20 * MIN) }]
      const children = [41, 42].map((n) => issueOf(n, { state: 'closed', stateReason: 'completed', closedAt: iso(-(30 - n) * MIN) }))
      w.issues = [...w.issues, ...children, issueOf(40, { key: EPIC, kind: 'epic', title: 'EPIC: mirror', url: `https://github.com/${REPO}/issues/40`, children: children.map((c) => ({ ref: `${REPO}#${c.number}`, state: c.state })) })]
    }, [`close-epic|${EPIC}`], (a) => {
      if (a.rule !== 'close-epic') return
      w.automation.push({ threadId: a.subject, rule: 'close-epic', key: null, value: null, at: iso(0), status: 'sent' } as AutomationRecord)
      w.issues = w.issues.map((i) => (i.key === a.subject ? { ...i, state: 'closed', stateReason: 'completed', closedAt: iso(-MIN) } : i))
    })
    // docketship#292: an epic whose passing verify run launched before a story closed keeps the verify thread on the row; the thread settles so a fresh run can launch.
    const STALE = `epic:${REPO}#50`
    const STALE_VERIFY = threadIdFor(STALE, 'dddddddd-aaaa-4aaa-8aaa-000000000050')
    await step('an epic whose passing verify run launched before a story closed', () => {
      w.threads = [...w.threads, thread({ threadId: STALE_VERIFY, messages: [message('verify50', 'WAITING ON OWNER: epic verification passed (docketship closes the epic unless a hold keeps it for the owner)')] })]
      w.launches = [...w.launches, { ...launchOf(50), threadId: STALE_VERIFY, subjectKey: STALE, kind: 'verify', createdAt: iso(-60 * MIN) }]
      const children = [51, 52].map((n) => issueOf(n, { state: 'closed', stateReason: 'completed', closedAt: iso(-(n - 40) * 5 * MIN) }))
      w.issues = [...w.issues, ...children, issueOf(50, { key: STALE, kind: 'epic', title: 'EPIC: later story', url: `https://github.com/${REPO}/issues/50`, children: children.map((c) => ({ ref: `${REPO}#${c.number}`, state: c.state })) })]
    }, [`settle-superseded|${STALE}`], (a) => {
      if (a.rule !== 'settle-superseded') return
      w.automation.push({ threadId: a.threadId, rule: 'settle-superseded', key: null, value: null, at: iso(0), status: 'sent' } as AutomationRecord)
      w.threads = w.threads.map((t) => (t.threadId === a.threadId ? { ...t, settledAt: iso(0), updatedAt: iso(0) } : t))
    })
    await step('nothing changes', () => undefined, [], () => undefined)
  })
})
