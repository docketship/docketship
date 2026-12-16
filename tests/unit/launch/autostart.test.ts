// docketship#821: autostart takes an approved story that has no `## Done when`, since the Start brief writes it.
import { describe, expect, it } from 'vitest'
import { storyFacts } from '../../helpers/story-oracle.js'
import { DEFAULT_REPO_POLICY, NO_STORIES_HEADING, type AutomationRecord, type IssueFacts, type LaunchRecord, type Row } from '../../../src/core/model.js'
import { cleanupCoversOf, epicVerifySkips, fixDecisionsOf, pickAutostartOps, pickCleanups, pickEpicVerifies, pickFixRetries, type FixInput } from '../../../src/launch/autostart.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'
import { fixSkipNotes } from '../../helpers/fix-note-texts.js'
import { fixRetryOf } from '../../../src/launch/fix-retry.js'
import { pickAutostarts } from '../../helpers/pick-autostarts.js'
import { envSnapshot, prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'o/r'
const NOW = new Date('2026-10-25T00:00:00Z')

it('launches one epic verify only after the last child closes, once per wait', () => {
  const epic = issue(1, { key: 'epic:o/r#1', kind: 'epic', marker: { status: 'blocked', rawStatus: 'blocked', reason: 'WAITING ON #children (thread old)', until: null, confirmedAt: '2026-10-01T00:00:00Z', refs: ['o/r#2', 'o/r#3'] }, children: [{ ref: 'o/r#2', state: 'closed' }, { ref: 'o/r#3', state: 'open' }], epicChildren: { problems: [] } } as Partial<IssueFacts>)
  const row = { ...rowOf(epic), kind: 'epic', state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'verify', detail: 'all stories closed' } } } as Row
  const select = (i: IssueFacts, automation: AutomationRecord[] = []) => pickEpicVerifies({ rows: [row], issues: [i], automation, queued: () => false, maxThreads: 4 })
  expect(select(epic)).toEqual([])
  const closed = { ...epic, children: epic.children.map((c) => ({ ...c, state: 'closed' as const })) }
  expect(select(closed)).toEqual([{ key: epic.key, wait: epic.marker!.reason }])
  expect(select(closed, [{ threadId: epic.key, rule: 'epic-verify', key: epic.marker!.reason, value: null, at: NOW.toISOString() }])).toEqual([])
  const manual = { subjectKey: epic.key, kind: 'verify', createdAt: '2026-10-02T00:00:00Z' } as LaunchRecord
  expect(pickEpicVerifies({ rows: [row], issues: [closed], automation: [], launches: [manual], queued: () => false, maxThreads: 4 })).toEqual([])
})

describe('docketship#1315: the last child of any epic closing starts a Verify', () => {
  const CLOSED_AT = '2026-10-20T00:00:00Z'
  const childOf = (number: number, over: Partial<IssueFacts> = {}) => issue(number, { state: 'closed', closedAt: CLOSED_AT, ...over })
  const epicOf = (over: Partial<IssueFacts> = {}) => issue(1, { key: 'epic:o/r#1', kind: 'epic', children: [{ ref: 'o/r#2', state: 'closed' }, { ref: 'o/r#3', state: 'closed' }], epicChildren: { problems: [] }, ...over } as Partial<IssueFacts>)
  const verifyRow = (facts: IssueFacts, state: Row['state'] = { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'verify', detail: 'all stories closed' } } as Row['state']) => ({ ...rowOf(facts), kind: 'epic', state }) as Row
  const select = (epic: IssueFacts, over: { row?: Row; children?: IssueFacts[]; automation?: AutomationRecord[]; launches?: LaunchRecord[] } = {}) =>
    pickEpicVerifies({ rows: [over.row ?? verifyRow(epic)], issues: [epic, ...(over.children ?? [childOf(2), childOf(3)])], automation: over.automation ?? [], launches: over.launches, queued: () => false, maxThreads: 4 })

  it('returns an idle epic in verify with no children wait marker, keyed by when its last child closed', () => {
    const epic = epicOf()
    expect(select(epic)).toEqual([{ key: epic.key, wait: `children closed ${CLOSED_AT}` }])
  })

  it('keys the pick on the newest child close, so a later child reopens the pick', () => {
    const epic = epicOf()
    expect(select(epic, { children: [childOf(2), childOf(3, { closedAt: '2026-10-25T00:00:00Z' })] })).toEqual([{ key: epic.key, wait: 'children closed 2026-10-25T00:00:00Z' }])
  })

  it('returns it once: an epic-verify record or a verify launch made after the last child closed blocks a second pick', () => {
    const epic = epicOf()
    const wait = `children closed ${CLOSED_AT}`
    expect(select(epic, { automation: [{ threadId: epic.key, rule: 'epic-verify', key: wait, value: null, at: NOW.toISOString() }] })).toEqual([])
    expect(select(epic, { launches: [{ subjectKey: epic.key, kind: 'verify', createdAt: '2026-10-21T00:00:00Z' } as LaunchRecord] })).toEqual([])
    expect(select(epic, { launches: [{ subjectKey: epic.key, kind: 'verify', createdAt: '2026-10-19T00:00:00Z' } as LaunchRecord] })).toHaveLength(1)
  })

  it('returns nothing for an epic with an open child, a closed epic, or a row already running a thread', () => {
    expect(select(epicOf({ children: [{ ref: 'o/r#2', state: 'closed' }, { ref: 'o/r#3', state: 'open' }] }), { children: [childOf(2), issue(3)] })).toEqual([])
    const closedEpic = epicOf({ state: 'closed' })
    expect(select(closedEpic)).toEqual([])
    const epic = epicOf()
    expect(select(epic, { row: verifyRow(epic, { kind: 'running', t3: 'ok' } as unknown as Row['state']) })).toEqual([])
  })

  it('returns nothing when no child close time is known', () => {
    expect(select(epicOf(), { children: [] })).toEqual([])
  })

  // docketship#1941: example-org/example-app#190 had no `## Stories` heading, one child closed, and was never verified.
  it('verifies an epic whose only problem is a missing ## Stories heading', () => {
    const epic = epicOf({ children: [{ ref: 'o/r#2', state: 'closed' }], epicChildren: { problems: [NO_STORIES_HEADING] } })
    expect(select(epic, { children: [childOf(2)] })).toEqual([{ key: epic.key, wait: `children closed ${CLOSED_AT}` }])
  })

  it('still skips an epic with an unfiled story or a child with no Done when', () => {
    expect(select(epicOf({ epicChildren: { problems: ['unfiled story: write the docs'] } }))).toEqual([])
    expect(select(epicOf({ epicChildren: { problems: [NO_STORIES_HEADING, 'o/r#2 has no ## Done when heading'] } }))).toEqual([])
  })

  describe('epicVerifySkips names why an epic at verify was not picked', () => {
    const skips = (epic: IssueFacts, over: { children?: IssueFacts[]; maxThreads?: number; rows?: Row[]; automation?: AutomationRecord[] } = {}) =>
      epicVerifySkips({ rows: over.rows ?? [verifyRow(epic)], issues: [epic, ...(over.children ?? [childOf(2), childOf(3)])], automation: over.automation ?? [], queued: () => false, maxThreads: over.maxThreads ?? 4 })

    it('names nothing for a picked epic', () => {
      expect(skips(epicOf())).toEqual([])
    })

    it('names the thread cap', () => {
      const epic = epicOf()
      const busy = [{ ...rowOf(issue(7)), state: { kind: 'busy', t3: 'ok', work: { kind: 'working', thread: { threadId: 't-1' } }, facts: { kind: 'ready' } } }, verifyRow(epic)] as unknown as Row[]
      expect(skips(epic, { rows: busy, maxThreads: 1 })).toEqual([{ key: epic.key, reason: 'thread cap: 1 running of 1' }])
    })

    it('names the child problems', () => {
      const epic = epicOf({ epicChildren: { problems: ['unfiled story: write the docs', 'o/r#2 has no ## Done when heading'] } })
      expect(skips(epic)).toEqual([{ key: epic.key, reason: 'child problems: unfiled story: write the docs; o/r#2 has no ## Done when heading' }])
    })

    it('names the children that carry no closedAt', () => {
      const epic = epicOf()
      expect(skips(epic, { children: [] })).toEqual([{ key: epic.key, reason: 'no closedAt for children: o/r#2, o/r#3' }])
    })

    it('names nothing for an epic that already has its epic-verify record', () => {
      const epic = epicOf()
      expect(skips(epic, { automation: [{ threadId: epic.key, rule: 'epic-verify', key: `children closed ${CLOSED_AT}`, value: null, at: NOW.toISOString() }] })).toEqual([])
    })
  })
})

function issue(number: number, over: Partial<IssueFacts> = {}): IssueFacts {
  return {
    key: `${REPO}#${number}`, repo: REPO, number, kind: 'story', title: `story ${number}`, url: `https://github.com/${REPO}/issues/${number}`, state: 'open', stateReason: null,
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', closedAt: null, labels: ['agent-ready'], marker: null, after: [], blockedBy: [], markerRefs: [],
    hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], children: [], epic: null, dataFindings: [], closingPrs: [], ...over,
  } as IssueFacts
}

function rowOf(facts: IssueFacts, policy = DEFAULT_REPO_POLICY): Row {
  return {
    key: facts.key, kind: 'story', repo: REPO, title: facts.title, url: facts.url,
    state: { kind: 'idle', t3: 'ok', facts: storyFacts(facts, policy, NOW).disposition },
    presentation: { section: 'ready', primary: 'start', actions: [] }, annotations: { stale: null, new: false }, hidden: false,
  } as unknown as Row
}

function pick(issues: IssueFacts[], policy = DEFAULT_REPO_POLICY): string[] {
  return pickAutostarts({
    rows: issues.map((i) => rowOf(i, policy)), issues, maxThreads: 4, queued: () => false,
    policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 2 } }),
  })
}

// docketship#2954: within a repo, a bug past budget starts ahead of the older ranked story, ordered by tier and then age.
describe('pickAutostarts and a bug past budget', () => {
  const pickOne = (issues: IssueFacts[]): string[] =>
    pickAutostarts({ rows: issues.map((i) => rowOf(i)), issues, maxThreads: 4, queued: () => false, now: NOW, policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 1 } }) })
  const story = issue(1, { createdAt: '2026-10-01T00:00:00Z' })
  const bug = (number: number, createdAt: string, extra: string[] = []) => issue(number, { createdAt, labels: ['agent-ready', 'bug', ...extra] })

  it('picks a broken bug past budget before the older story that would rank first', () => {
    expect(pickOne([story, bug(2, '2026-10-10T00:00:00Z')])).toEqual([bug(2, '').key])
  })

  it('leaves a broken bug inside its budget behind the older story', () => {
    expect(pickOne([story, bug(2, '2026-10-22T00:00:00Z')])).toEqual([story.key])
  })

  it('leaves a rough edge behind the older story however old the edge is', () => {
    expect(pickOne([story, bug(2, '2026-10-05T00:00:00Z', ['tier:rough'])])).toEqual([story.key])
  })

  it('orders two bugs past budget by tier, then by age', () => {
    const slots = (issues: IssueFacts[]) => pickAutostarts({ rows: issues.map((i) => rowOf(i)), issues, maxThreads: 4, queued: () => false, now: NOW, policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 3 } }) })
    const oldBroken = bug(2, '2026-10-02T00:00:00Z')
    const newStopsProject = bug(3, '2026-10-20T00:00:00Z', ['tier:stops-project'])
    const newerBroken = bug(4, '2026-10-12T00:00:00Z')
    expect(slots([story, oldBroken, newerBroken, newStopsProject])).toEqual([newStopsProject.key, oldBroken.key, newerBroken.key])
  })
})

describe('pickAutostarts and a story with no Done-when', () => {
  it('takes an open story with the autostart labels and no Done-when', () => {
    expect(pick([issue(1, { hasDoneWhen: false })])).toEqual([`${REPO}#1`])
  })

  it('leaves out a story without `approved` and without a Done-when when the policy wants approval', () => {
    expect(pick([issue(2, { hasDoneWhen: false })], { ...DEFAULT_REPO_POLICY, storyDefault: 'proposed' })).toEqual([])
    expect(pick([issue(3, { hasDoneWhen: false, labels: ['agent-ready', 'approved'] })], { ...DEFAULT_REPO_POLICY, storyDefault: 'proposed' })).toEqual([`${REPO}#3`])
  })

  it('still leaves out a story whose Done-when has lint, and one held by a blocking label', () => {
    expect(pick([issue(4, { lint: ['untagged item'] })])).toEqual([])
    expect(pick([issue(5, { hasDoneWhen: false, labels: ['agent-ready', 'needs-decision'] })])).toEqual([])
  })

  it('never takes a standing story (the audit digest), whatever labels the autostart policy asks for', () => {
    expect(pick([issue(6, { labels: ['agent-ready', 'standing'] })])).toEqual([])
    expect(pick([issue(7, { labels: ['standing'] })])).toEqual([])
  })
})

describe('cancelled story autostart guard', () => {
  const story = issue(10)
  const record = (threadId: string, at: string, extra: Partial<AutomationRecord> = {}): AutomationRecord => ({
    threadId, rule: 'settle-cancelled', key: story.key, value: null, at, ...extra,
  })
  const select = (automation: AutomationRecord[]) => pickAutostarts({
    rows: [rowOf(story)], issues: [story], maxThreads: 4, queued: () => false,
    policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 2 } }), automation, now: NOW,
  })

  it('allows one cancellation, blocks two distinct recent cancellations, and releases after an hour', () => {
    const first = record('one', '2026-10-24T23:01:00Z')
    const second = record('two', '2026-10-24T23:59:00Z')
    expect(select([first])).toEqual([story.key])
    expect(select([first, second])).toEqual([])
    expect(select([{ ...first, at: '2026-10-24T22:59:59Z' }, second])).toEqual([story.key])
    expect(select([first, first])).toEqual([story.key])
    expect(select([first, { ...second, status: 'dropped' }])).toEqual([story.key])
    expect(select([first, { ...second, key: 'o/r#other' }])).toEqual([story.key])
    expect(select([first, { ...second, payload: { action: { rule: 'settle-cancelled', threadId: 'two', subject: story.key, ordinal: 1, cleanup: true } } }])).toEqual([story.key])
  })
})

// docketship#1514: an open defect row whose facts read `repro` starts a repro thread, not a Start, and it takes a slot like any other autostart.
describe('pickAutostartOps and a defect row awaiting its repro', () => {
  const defect = (number: number, over: Partial<IssueFacts> = {}) => issue(number, { labels: ['agent-ready', 'defect'], ...over })
  const reproRow = (facts: IssueFacts): Row => ({ ...rowOf(facts), state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'repro', detail: 'no failing test posted yet' } } }) as Row
  const select = (issues: IssueFacts[], rows: Row[], over: Partial<Parameters<typeof pickAutostartOps>[0]> = {}) =>
    pickAutostartOps({ rows, issues, maxThreads: 4, queued: () => false, policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 2 } }), ...over })

  it('picks an open defect row with the repro op, and a story row with the start op', () => {
    const d = defect(1)
    const s = issue(2)
    expect(select([d, s], [reproRow(d), rowOf(s)])).toEqual([{ key: d.key, op: 'repro' }, { key: s.key, op: 'start' }])
  })

  it('counts a repro pick against the repo autostart.max, so max 1 leaves the second row out', () => {
    const a = defect(1)
    const b = defect(2, { createdAt: '2026-10-02T00:00:00Z' })
    const s = issue(3, { createdAt: '2026-10-03T00:00:00Z' })
    const policyOf = () => ({ autostart: { labels: ['agent-ready'], max: 1 } })
    expect(select([a, b, s], [reproRow(a), reproRow(b), rowOf(s)], { policyOf })).toEqual([{ key: a.key, op: 'repro' }])
  })

  it('counts a running thread on a repo against autostart.max, and the bridge maxThreads, for a repro pick', () => {
    const running = issue(4)
    const runningRow = { ...rowOf(running), state: { kind: 'busy', t3: 'ok', work: { kind: 'working', thread: { threadId: 't-1' } }, facts: { kind: 'ready' } } } as unknown as Row
    const d = defect(1)
    expect(select([running, d], [runningRow, reproRow(d)], { policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 1 } }) })).toEqual([])
    expect(select([running, d], [runningRow, reproRow(d)], { maxThreads: 1 })).toEqual([])
  })

  it('applies the story conditions to a repro row: a blocking label, a parked entry, a closing PR, a queued press and a missing autostart label each leave it out', () => {
    const cases: Array<Partial<IssueFacts>> = [{ labels: ['agent-ready', 'defect', 'needs-decision'] }, { parked: ['q'] }, { closingPrs: [{ number: 9 }] as never }, { labels: ['defect'] }, { state: 'closed' }]
    for (const over of cases) {
      const d = defect(1, over)
      expect(select([d], [reproRow(d)])).toEqual([])
    }
    const d = defect(1)
    expect(select([d], [reproRow(d)], { queued: () => true })).toEqual([])
  })

  it('does not pick a defect row again once a repro launch exists for it, since a repro that posts nothing leaves the row on repro', () => {
    const d = defect(1)
    expect(select([d], [reproRow(d)], { launches: [{ subjectKey: d.key, kind: 'repro', createdAt: '2026-10-20T00:00:00Z' } as LaunchRecord] })).toEqual([])
    expect(select([d], [reproRow(d)], { launches: [{ subjectKey: d.key, kind: 'start', createdAt: '2026-10-20T00:00:00Z' } as LaunchRecord] })).toEqual([{ key: d.key, op: 'repro' }])
  })

  it('never picks a repro row that reads another need, so the fix story after a repro stays a plain Start', () => {
    const d = defect(1, { reproPosted: true })
    expect(select([d], [rowOf(d)])).toEqual([{ key: d.key, op: 'start' }])
    const answerRow = { ...rowOf(d), state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'answer', detail: 'q' } } } as unknown as Row
    expect(select([d], [answerRow])).toEqual([])
  })
})

// docketship#2952: James's order of a repo's stories replaces the createdAt sort; unranked stories follow the ranked ones, oldest first; repo rank still sorts first.
describe('pickAutostartOps and the story order', () => {
  const older = issue(1, { createdAt: '2026-10-01T00:00:00Z' })
  const younger = issue(2, { createdAt: '2026-10-05T00:00:00Z' })
  const youngest = issue(3, { createdAt: '2026-10-09T00:00:00Z' })
  const ranks = (map: Record<string, number>) => (_repo: string, story: string): number | null => map[story] ?? null
  const select = (issues: IssueFacts[], over: Partial<Parameters<typeof pickAutostartOps>[0]> = {}) =>
    pickAutostartOps({ rows: issues.map((i) => rowOf(i)), issues, maxThreads: 4, queued: () => false, policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 1 } }), ...over })

  it('picks a younger rank-1 story over an older unranked one', () => {
    expect(select([older, younger], { storyRank: ranks({ 'o/r#2': 1 }) })).toEqual([{ key: younger.key, op: 'start' }])
  })

  it('without an order, picks the oldest', () => {
    expect(select([younger, older])).toEqual([{ key: older.key, op: 'start' }])
  })

  it('orders ranked stories by rank, then unranked ones oldest first', () => {
    const picks = select([older, younger, youngest], { storyRank: ranks({ 'o/r#3': 1, 'o/r#2': 2 }), policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 3 } }) })
    expect(picks.map((p) => p.key)).toEqual([youngest.key, younger.key, older.key])
  })

  it('picks a broken bug past budget ahead of a rank-1 story (docketship#2954 before #2952)', () => {
    const bug = issue(4, { createdAt: '2026-10-10T00:00:00Z', labels: ['agent-ready', 'bug'] })
    const picks = select([younger, bug], { now: NOW, storyRank: ranks({ 'o/r#2': 1 }), policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 2 } }) })
    expect(picks.map((p) => p.key)).toEqual([bug.key, younger.key])
  })

  it('still sorts repo rank first across repos', () => {
    const other = issue(1, { repo: 'p/q', key: 'story:p/q#1', createdAt: '2026-10-09T00:00:00Z' })
    const picks = select([older, other], {
      rows: [rowOf(older), { ...rowOf(other), repo: 'p/q' }],
      rankOf: (repo) => (repo === 'p/q' ? 0 : 1),
      storyRank: ranks({ 'o/r#1': 1 }),
      policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 1 } }),
    })
    expect(picks.map((p) => p.key)).toEqual([other.key, older.key])
  })
})

// docketship#3593: `agent-in-progress` is another thread's claim. A claimed story has no closing PR until its thread opens one, so autostart must not start a second thread on it.
describe('pickAutostarts and a story another thread claimed with agent-in-progress', () => {
  const claimed = (number: number, over: Partial<IssueFacts> = {}) => issue(number, { labels: ['agent-ready', 'agent-in-progress'], ...over })

  it('leaves out a ready story that carries agent-in-progress', () => {
    expect(pick([claimed(1)])).toEqual([])
  })

  it('still takes the same story once the claim label is gone', () => {
    expect(pick([issue(1)])).toEqual([`${REPO}#1`])
  })

  it('leaves out a claimed story but takes the unclaimed story beside it', () => {
    expect(pick([claimed(1), issue(2)])).toEqual([`${REPO}#2`])
  })

  it('leaves out a claimed story that has no Done-when', () => {
    expect(pick([claimed(3, { hasDoneWhen: false })])).toEqual([])
  })

  it('leaves out a claimed defect row awaiting its repro', () => {
    const select = (i: IssueFacts) => {
      const row = { ...rowOf(i), state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'repro', detail: 'no failing test posted yet' } } } as Row
      return pickAutostartOps({ rows: [row], issues: [i], maxThreads: 4, queued: () => false, policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 2 } }) })
    }
    const open = issue(4, { labels: ['agent-ready', 'defect'] })
    expect(select(open)).toEqual([{ key: open.key, op: 'repro' }])
    expect(select({ ...open, labels: [...open.labels, 'agent-in-progress'] })).toEqual([])
  })
})

describe('pickCleanups and a story another thread claimed with agent-in-progress', () => {
  const draftRow = (facts: IssueFacts): Row => ({ ...rowOf(facts), presentation: { section: 'draft', primary: 'start', actions: [], label: 'no Done-when' } }) as unknown as Row
  const cleanups = (issues: IssueFacts[]) => pickCleanups({
    rows: issues.map(draftRow), issues, maxThreads: 4, queued: () => false, policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 2 } }),
    isCleanupThread: () => false, coversOf: () => [],
  })

  it('covers a Draft story the Start brief cannot take because its Done-when has a lint finding', () => {
    expect(cleanups([issue(5, { lint: ['untagged item'] })]).flatMap((p) => p.rows.map((r) => r.key))).toEqual([`${REPO}#5`])
  })

  it('leaves out a Draft story that carries agent-in-progress, since its claimant is editing the record', () => {
    expect(cleanups([issue(6, { hasDoneWhen: false, labels: ['agent-ready', 'agent-in-progress'] })])).toEqual([])
    expect(cleanups([issue(7, { lint: ['untagged item'], labels: ['agent-ready', 'agent-in-progress'] })])).toEqual([])
  })
})

describe('pickCleanups and a story a cleanup already covered (docketship#4313)', () => {
  const COVERED_AT = '2026-10-02T00:00:00Z'
  const rowLabelled = (facts: IssueFacts, label: string): Row => ({ ...rowOf(facts), presentation: { section: 'draft', primary: 'start', actions: [], label } }) as unknown as Row
  const picked = (label: string, covers: Array<{ movedAt: string; problem: string }>, over: Partial<IssueFacts> = {}) => {
    const story = issue(8, { lint: ['untagged item'], ...over })
    return pickCleanups({
      rows: [rowLabelled(story, label)], issues: [story], maxThreads: 4, queued: () => false, policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 2 } }),
      isCleanupThread: () => false, coversOf: () => covers,
    }).flatMap((p) => p.rows.map((r) => ({ key: r.key, problem: r.problem })))
  }

  it('covers it again when its issue is unedited and now shows a different problem than the cleanup was sent for', () => {
    expect(picked('no ## Related', [{ movedAt: COVERED_AT, problem: 'no Done-when' }])).toEqual([{ key: `${REPO}#8`, problem: 'no ## Related' }])
  })

  it('skips it while its issue is unedited and still shows the problem the cleanup was sent for', () => {
    expect(picked('no Done-when', [{ movedAt: COVERED_AT, problem: 'no Done-when' }])).toEqual([])
  })

  it('skips it when the label carries the ran-once prefix, since the problem is the bare label', () => {
    expect(picked('Cleanup ran once, still: no Done-when', [{ movedAt: COVERED_AT, problem: 'no Done-when' }])).toEqual([])
  })

  it('does not cover a problem a third time once two covers for it left the issue unedited', () => {
    const covers = [{ movedAt: '2026-10-01T12:00:00Z', problem: 'no Done-when' }, { movedAt: COVERED_AT, problem: 'no Done-when' }]
    expect(picked('no Done-when', covers)).toEqual([])
    expect(picked('Waiting on the owner, cleanup ran twice: no Done-when', covers)).toEqual([])
  })

  it('covers it when the issue was edited after the newest cover, whatever the problem', () => {
    expect(picked('no Done-when', [{ movedAt: COVERED_AT, problem: 'no Done-when' }], { updatedAt: '2026-10-03T00:00:00Z' })).toEqual([{ key: `${REPO}#8`, problem: 'no Done-when' }])
  })
})

describe('cleanupCoversOf (docketship#4313)', () => {
  const record = (threadId: string, attemptedAt: string, problems: string[], over: Partial<{ errorCode: string | null }> = {}) => ({
    threadId, attemptedAt, errorCode: over.errorCode ?? null, args: { overrides: { cleanup: problems.map((problem, i) => ({ key: `${REPO}#${i + 1}`, number: i + 1, title: 't', url: 'u', problem })) } },
  })
  const AT = new Date('2026-10-25T00:00:00Z')

  it('lists each cover of a story with the problem it carried and when its thread last moved', () => {
    const out = cleanupCoversOf([record('t1', '2026-10-20T00:00:00Z', ['A', 'B'])], (id) => (id === 't1' ? '2026-10-21T00:00:00Z' : undefined), AT)
    expect(out.get(`${REPO}#1`)).toEqual([{ movedAt: '2026-10-21T00:00:00Z', problem: 'A' }])
    expect(out.get(`${REPO}#2`)).toEqual([{ movedAt: '2026-10-21T00:00:00Z', problem: 'B' }])
  })

  it('falls back to the launch attempt while T3 lists no thread, and orders a story\'s covers oldest first', () => {
    const out = cleanupCoversOf([record('t2', '2026-10-22T00:00:00Z', ['A']), record('t1', '2026-10-20T00:00:00Z', ['B'])], () => undefined, AT)
    expect(out.get(`${REPO}#1`)).toEqual([{ movedAt: '2026-10-20T00:00:00Z', problem: 'B' }, { movedAt: '2026-10-22T00:00:00Z', problem: 'A' }])
  })

  it('leaves out a launch that failed more than 30 minutes ago, and keeps one that failed 10 minutes ago', () => {
    const old = record('t1', '2026-10-24T23:00:00Z', ['A'], { errorCode: 'internal' })
    const fresh = record('t2', '2026-10-24T23:50:00Z', ['B'], { errorCode: 'internal' })
    const out = cleanupCoversOf([old, fresh], () => undefined, AT)
    expect(out.has(`${REPO}#1`)).toBe(true)
    expect(out.get(`${REPO}#1`)).toEqual([{ movedAt: '2026-10-24T23:50:00Z', problem: 'B' }])
  })
})

describe('docketship#4542: a conflict after a no-op Fix gets one more Fix once the base has moved past the sha the Fix launched on', () => {
  const KEY = 'pr:o/r#9'
  const at = (minute: number): string => new Date(NOW.getTime() - 3_600_000 + minute * 60_000).toISOString()
  const rec = (rule: AutomationRecord['rule'], key: string, value: string | null, minute: number): AutomationRecord => ({ threadId: KEY, rule, key, value, at: at(minute) }) as AutomationRecord
  // Three conflict-only Fix launches in a row, as on docketship#4425: the third ran on `head-3` while the base sat on `dev-1`, and pushed nothing.
  const threeLaunches = [rec('fix', 'head-1', 'conflict', 0), rec('fix', 'head-2', 'conflict', 1), rec('fix', 'head-3', 'conflict', 2), rec('fix-noop-base', 'head-3', 'dev-1', 2)]
  const input = (automation: AutomationRecord[], headSha = 'head-3'): FixInput => ({
    rows: [{ key: KEY, kind: 'pr', repo: REPO, state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why: ['conflict'] } } } as unknown as Row],
    issues: [], prs: [prSnapshot(REPO, 9, { headSha, mergeable: 'CONFLICTING' })], automation, fixSettled: () => true,
    policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 1 } }), maxThreads: 4, queued: () => false, now: NOW,
  })
  const retries = (automation: AutomationRecord[], baseSha: string) =>
    pickFixRetries(input(automation), (key, pr, why) => fixRetryOf({ key, headSha: pr.headSha!, why, baseSha, settledNoPush: true, automation })).map((p) => [p.key, p.headSha, p.retry])

  it('picks one more conflict Fix on the same head once the base moved, though that head was the third conflict-only launch in a row', () => {
    expect(retries(threeLaunches, 'dev-2')).toEqual([[KEY, 'head-3', { kind: 'fix', baseSha: 'dev-2' }]])
  })

  it('reads the head spent while the base sits on the sha the Fix launched on, and after the one retry', () => {
    expect(retries(threeLaunches, 'dev-1')).toEqual([])
    expect(retries([...threeLaunches, rec('fix-base-retry', 'head-3', 'dev-2', 3)], 'dev-2')).toEqual([])
    expect(fixDecisionsOf(input(threeLaunches)).picks).toEqual([])
  })

  it('compares with the newest launch on the head, so a relaunch that ran on the new base earns no second Fix there', () => {
    const relaunched = [...threeLaunches, rec('fix-noop-base', 'head-3', 'dev-2', 40)]
    expect(retries(relaunched, 'dev-2')).toEqual([])
    expect(retries(relaunched, 'dev-3')).toEqual([[KEY, 'head-3', { kind: 'fix', baseSha: 'dev-3' }]])
  })

  it('still stops a fourth conflict-only launch on a new head', () => {
    const decided = fixDecisionsOf(input(threeLaunches, 'head-4'))
    expect(decided.picks).toEqual([])
    expect(decided.exhausted).toEqual([{ key: KEY, headSha: 'head-4' }])
  })
})

describe('docketship#4679: a red PR whose Fix runs are used up gets one more Fix once its base moves', () => {
  const KEY = 'pr:o/r#9'
  const at = (minute: number): string => new Date(NOW.getTime() - 7_200_000 + minute * 60_000).toISOString()
  const rec = (rule: AutomationRecord['rule'], key: string, value: string | null, minute: number): AutomationRecord => ({ threadId: KEY, rule, key, value, at: at(minute) }) as AutomationRecord
  type Why = Array<'checks' | 'conflict'>
  /** Three Fix launches on `head-1` to `head-3`, each sent while develop sat on `dev-1`. */
  const spentOn = (value: string | null = null): AutomationRecord[] => [1, 2, 3].flatMap((n) => [rec('fix', `head-${n}`, value, n * 10), rec('fix-noop-base', `head-${n}`, 'dev-1', n * 10)])
  const exhaustedRecord = (head: string, base: string | null, minute = 40) => rec('fix-exhausted', head, base, minute)
  const input = ({ automation, head = 'head-4', base = 'dev-1', why = ['checks'], ...over }: { automation: AutomationRecord[]; head?: string; base?: string | null; why?: Why } & Partial<Omit<FixInput, 'automation'>>): FixInput => ({
    rows: [{ key: KEY, kind: 'pr', repo: REPO, state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why } } } as unknown as Row],
    issues: [],
    prs: [prSnapshot(REPO, 9, { headSha: head, checks: why.includes('checks') ? 'failure' : 'success', ...(why.includes('conflict') ? { mergeable: 'CONFLICTING' as const } : {}) })],
    envs: base === null ? [] : [envSnapshot(REPO, 'develop', { sha: base })],
    automation,
    policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 1 } }),
    maxThreads: 4,
    queued: () => false,
    now: NOW,
    ...over,
  })
  const picked = (i: FixInput) => fixDecisionsOf(i).picks.map((p) => [p.key, p.headSha, p.exhaustedBase])

  // A conflict-only head is exhausted by three conflict-only launches in a row; a red check, with or without a conflict, by the three-launch cap.
  describe.each<[string, Why, string | null]>([['a red check', ['checks'], null], ['a conflict', ['conflict'], 'conflict'], ['a red check with a conflict', ['checks', 'conflict'], null]])('on %s', (_name, why, value) => {
    it('writes fix-exhausted with the base tip, and launches nothing while develop has not moved', () => {
      const first = fixDecisionsOf(input({ automation: spentOn(value), why }))
      expect(first.picks).toEqual([])
      expect(first.exhausted).toEqual([{ key: KEY, headSha: 'head-4', baseSha: 'dev-1' }])
      const second = fixDecisionsOf(input({ automation: [...spentOn(value), exhaustedRecord('head-4', 'dev-1')], why }))
      expect(second.picks).toEqual([])
      expect(second.exhausted).toEqual([])
    })

    it('launches one more Fix once the base tip differs from the one recorded at the exhausting Fix', () => {
      expect(picked(input({ automation: [...spentOn(value), exhaustedRecord('head-4', 'dev-1')], base: 'dev-2', why }))).toEqual([[KEY, 'head-4', 'dev-2']])
    })

    it('writes fix-exhausted again when that Fix pushed a head that is still red on the same base tip, and waits', () => {
      const after = [...spentOn(value), exhaustedRecord('head-4', 'dev-1'), rec('fix', 'head-4', value, 50), rec('fix-noop-base', 'head-4', 'dev-2', 50)]
      const decided = fixDecisionsOf(input({ automation: after, head: 'head-5', base: 'dev-2', why }))
      expect(decided.picks).toEqual([])
      expect(decided.exhausted).toEqual([{ key: KEY, headSha: 'head-5', baseSha: 'dev-2' }])
      const recorded = [...after, exhaustedRecord('head-5', 'dev-2', 60)]
      expect(picked(input({ automation: recorded, head: 'head-5', base: 'dev-2', why }))).toEqual([])
      expect(picked(input({ automation: recorded, head: 'head-5', base: 'dev-3', why }))).toEqual([[KEY, 'head-5', 'dev-3']])
    })

    it('writes fix-exhausted again when that Fix pushed nothing, and picks the same head only on a newer base tip', () => {
      const after = [...spentOn(value), exhaustedRecord('head-4', 'dev-1'), rec('fix', 'head-4', value, 50), rec('fix-noop-base', 'head-4', 'dev-2', 50)]
      const decided = fixDecisionsOf(input({ automation: after, base: 'dev-2', why, fixNewest: () => 'settled' }))
      expect(decided.picks).toEqual([])
      expect(decided.exhausted).toEqual([{ key: KEY, headSha: 'head-4', baseSha: 'dev-2' }])
      const recorded = [...after, exhaustedRecord('head-4', 'dev-2', 60)]
      expect(fixDecisionsOf(input({ automation: recorded, base: 'dev-2', why, fixNewest: () => 'settled' })).exhausted).toEqual([])
      expect(picked(input({ automation: recorded, base: 'dev-3', why, fixNewest: () => 'settled' }))).toEqual([[KEY, 'head-4', 'dev-3']])
    })
  })

  describe.each<[string, Why]>([['a red check', ['checks']], ['a red check with a conflict', ['checks', 'conflict']]])('on %s whose third Fix pushed nothing', (_name, why) => {
    it('writes fix-exhausted for it, then launches once the base moves', () => {
      const decided = fixDecisionsOf(input({ automation: spentOn(), head: 'head-3', why, fixNewest: () => 'settled' }))
      expect(decided.picks).toEqual([])
      expect(decided.exhausted).toEqual([{ key: KEY, headSha: 'head-3', baseSha: 'dev-1' }])
      expect(picked(input({ automation: [...spentOn(), exhaustedRecord('head-3', 'dev-1')], head: 'head-3', base: 'dev-2', why, fixNewest: () => 'settled' }))).toEqual([[KEY, 'head-3', 'dev-2']])
    })
  })

  it('leaves a third conflict-only Fix that pushed nothing to the base-move retry, and exhausts the head once that retry is used', () => {
    const before = input({ automation: spentOn('conflict'), head: 'head-3', why: ['conflict'], fixNewest: () => 'settled' })
    expect(fixDecisionsOf(before).exhausted).toEqual([])
    const retried = [...spentOn('conflict'), rec('fix-base-retry', 'head-3', 'dev-2', 40)]
    const decided = fixDecisionsOf(input({ automation: retried, head: 'head-3', base: 'dev-2', why: ['conflict'], fixNewest: () => 'settled' }))
    expect(decided.picks).toEqual([])
    expect(decided.exhausted).toEqual([{ key: KEY, headSha: 'head-3', baseSha: 'dev-2' }])
    expect(picked(input({ automation: [...retried, exhaustedRecord('head-3', 'dev-2', 50)], head: 'head-3', base: 'dev-3', why: ['conflict'], fixNewest: () => 'settled' }))).toEqual([[KEY, 'head-3', 'dev-3']])
  })

  it('writes no fix-exhausted for a third Fix that has not settled with no push', () => {
    const decided = fixDecisionsOf(input({ automation: spentOn(), head: 'head-3', base: 'dev-2', fixNewest: () => 'own', fixEnding: () => 'Fix asked: which schema?' }))
    expect(decided.exhausted).toEqual([])
    expect(decided.picks).toEqual([])
    expect(fixNoteText(decided.skipped.get(KEY) ?? '')).toBe('Fix asked: which schema?')
  })

  it('records the tip the exhausting Fix launched on when the base moved during its run, and launches on the next scan', () => {
    const first = fixDecisionsOf(input({ automation: spentOn(), base: 'dev-2' }))
    expect(first.picks).toEqual([])
    expect(first.exhausted).toEqual([{ key: KEY, headSha: 'head-4', baseSha: 'dev-1' }])
    expect(picked(input({ automation: [...spentOn(), exhaustedRecord('head-4', 'dev-1')], base: 'dev-2' }))).toEqual([[KEY, 'head-4', 'dev-2']])
  })

  it('gives a record written with no base tip the tip it sees now, and launches only after the next move', () => {
    const old = [rec('fix', 'head-1', null, 10), rec('fix', 'head-2', null, 20), rec('fix', 'head-3', null, 30), exhaustedRecord('head-4', null)]
    const first = fixDecisionsOf(input({ automation: old, base: 'dev-7' }))
    expect(first.picks).toEqual([])
    expect(first.exhausted).toEqual([{ key: KEY, headSha: 'head-4', baseSha: 'dev-7' }])
    expect(picked(input({ automation: [...old, exhaustedRecord('head-4', 'dev-7', 60)], base: 'dev-8' }))).toEqual([[KEY, 'head-4', 'dev-8']])
  })

  it('writes fix-exhausted once and never retries when the snapshot holds no tip for the base branch', () => {
    expect(fixDecisionsOf(input({ automation: spentOn(), base: null })).exhausted).toEqual([{ key: KEY, headSha: 'head-4' }])
    const decided = fixDecisionsOf(input({ automation: [...spentOn(), exhaustedRecord('head-4', null)], base: null }))
    expect(decided.exhausted).toEqual([])
    expect(decided.picks).toEqual([])
    expect(fixNoteText(decided.skipped.get(KEY) ?? '')).toBe('3 Fix launches spent')
  })

  it('retries a head that the conflict-only ceiling exhausted', () => {
    const automation = [...spentOn('conflict'), exhaustedRecord('head-4', 'dev-1')]
    expect(picked(input({ automation, base: 'dev-2', why: ['conflict'] }))).toEqual([[KEY, 'head-4', 'dev-2']])
  })

  it('exhausts a conflict-only head whose one base-move retry was lost, then launches once the base moves', () => {
    const retried = [...spentOn('conflict'), rec('fix-base-retry', 'head-3', 'dev-2', 40)]
    const lost = { head: 'head-3', why: ['conflict'] as Why, fixNewest: () => 'lost' as const }
    expect(fixDecisionsOf(input({ automation: retried, base: 'dev-2', ...lost })).exhausted).toEqual([{ key: KEY, headSha: 'head-3', baseSha: 'dev-2' }])
    expect(picked(input({ automation: [...retried, exhaustedRecord('head-3', 'dev-2', 50)], base: 'dev-3', ...lost }))).toEqual([[KEY, 'head-3', 'dev-3']])
  })

  it('keeps the base tip unspent when the extra Fix launch failed on a config fault', () => {
    const faulted = [...spentOn(), exhaustedRecord('head-4', 'dev-1'), rec('fix', 'head-4', null, 50), rec('fix-noop-base', 'head-4', 'dev-2', 50), rec('fix', 'head-4', 'failed:t3-unreachable', 51)]
    expect(picked(input({ automation: faulted, base: 'dev-2' }))).toEqual([[KEY, 'head-4', 'dev-2']])
  })

  it('keeps an earlier real Fix on the count when the extra Fix on that head failed on a config fault', () => {
    const faulted = [...spentOn(), exhaustedRecord('head-3', 'dev-1'), rec('fix', 'head-3', null, 50), rec('fix-noop-base', 'head-3', 'dev-2', 50), rec('fix', 'head-3', 'failed:t3-unreachable', 51)]
    // The same head on the base it has tried, and a new head pushed over it, still have no Fix left there.
    expect(picked(input({ automation: faulted, head: 'head-3', base: 'dev-1', fixNewest: () => 'settled' }))).toEqual([])
    expect(picked(input({ automation: faulted, base: 'dev-1' }))).toEqual([])
    expect(picked(input({ automation: faulted, head: 'head-3', base: 'dev-2', fixNewest: () => 'settled' }))).toEqual([[KEY, 'head-3', 'dev-2']])
  })

  it('shows the question a second Fix on the same head asked, and launches no other over it', () => {
    const after = [...spentOn(), exhaustedRecord('head-3', 'dev-1'), rec('fix', 'head-3', null, 50), rec('fix-noop-base', 'head-3', 'dev-2', 50)]
    const i = input({ automation: after, head: 'head-3', base: 'dev-3', fixNewest: () => 'own', fixEnding: () => 'Fix asked: which schema?' })
    expect(picked(i)).toEqual([])
    expect(fixSkipNotes(i).get(KEY)).toBe('Fix asked: which schema?')
  })

  // A Fix whose wake is gone already earns one relaunch; at the cap that is the extra Fix, once the base moves.
  it('gives a Fix that ended waiting on its own checks the extra Fix once the base moves', () => {
    const after = [...spentOn(), exhaustedRecord('head-4', 'dev-1'), rec('fix', 'head-4', null, 50), rec('fix-noop-base', 'head-4', 'dev-2', 50)]
    expect(picked(input({ automation: after, base: 'dev-2', fixWaitedOnChecks: () => true }))).toEqual([])
    expect(picked(input({ automation: after, base: 'dev-3', fixWaitedOnChecks: () => true }))).toEqual([[KEY, 'head-4', 'dev-3']])
  })

  it('retries a second Fix on the same head that was lost to infrastructure once the base moves again', () => {
    const after = [...spentOn(), exhaustedRecord('head-3', 'dev-1'), rec('fix', 'head-3', null, 50), rec('fix-noop-base', 'head-3', 'dev-2', 50), rec('fix-relaunch', 'head-3', null, 51)]
    expect(picked(input({ automation: after, head: 'head-3', base: 'dev-3', fixNewest: () => 'lost', fixLost: () => true }))).toEqual([[KEY, 'head-3', 'dev-3']])
  })

  it('gives a free slot to a PR with a Fix left before one on its extra Fix, in the same repo or another', () => {
    const exhausted = input({ automation: [...spentOn(), exhaustedRecord('head-4', 'dev-1')], base: 'dev-2' })
    for (const repo of [REPO, 'o/other']) {
      const fresh = `pr:${repo}#11`
      const both: FixInput = {
        ...exhausted,
        rows: [...exhausted.rows, { key: fresh, kind: 'pr', repo, state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why: ['checks'] } } } as unknown as Row],
        prs: [...exhausted.prs, prSnapshot(repo, 11, { headSha: 'fresh-1', checks: 'failure' })],
        maxThreads: 1,
      }
      expect(fixDecisionsOf(both).picks.map((p) => p.key)).toEqual([fresh])
      expect(fixSkipNotes(both).get(KEY)).toBe('bridge full 1 of 1')
      expect(fixDecisionsOf({ ...both, maxThreads: 2 }).picks.map((p) => p.key)).toEqual([fresh, KEY])
    }
  })

  it('retries no head whose failing checks wait on a person', () => {
    const held = input({ automation: [...spentOn(), exhaustedRecord('head-4', 'dev-1')], base: 'dev-2' })
    const i = { ...held, prs: [prSnapshot(REPO, 9, { headSha: 'head-4', checks: 'failure', failingChecks: [{ name: 'moscow-review', signature: 'FAILURE' }] })] }
    expect(picked(i)).toEqual([])
    expect(fixDecisionsOf(i).exhausted).toEqual([])
    expect(fixSkipNotes(i).get(KEY)).toMatch(/^process checks wait on /)
  })

  it('leaves the extra Fix to the Fix scan, not the no-push retry scan', () => {
    const automation = [...spentOn(), exhaustedRecord('head-3', 'dev-1')]
    expect(pickFixRetries(input({ automation, head: 'head-3', base: 'dev-2', fixNewest: () => 'settled' }), () => ({ kind: 'rerun' }))).toEqual([])
  })

  it('names the base tip the row waits on moving in its note', () => {
    const waiting = input({ automation: [...spentOn(), exhaustedRecord('head-4', '0123456789abcdef')], base: '0123456789abcdef' })
    expect(fixSkipNotes(waiting).get(KEY)).toBe('3 Fix launches spent; one more once develop moves past 0123456')
  })
})

describe('docketship#4869: a red PR whose escalated Fix pushed nothing on a head below both launch limits is used up too', () => {
  const KEY = 'pr:o/r#9'
  const at = (minute: number): string => new Date(NOW.getTime() - 7_200_000 + minute * 60_000).toISOString()
  const rec = (rule: AutomationRecord['rule'], key: string, value: string | null, minute: number): AutomationRecord => ({ threadId: KEY, rule, key, value, at: at(minute) }) as AutomationRecord
  type Why = Array<'checks' | 'conflict'>
  const ATTEMPTS = 'Fix attempts: Fix settled with no push; Fix retried on new base, no push; Escalated Fix settled with no push'
  /** One Fix on `head-1`, its base-move retry and its escalated Fix: three attempts, one head sha, so no launch limit holds it. */
  const attempted = (value: string | null = null): AutomationRecord[] => [rec('fix', 'head-1', value, 10), rec('fix-noop-base', 'head-1', 'dev-1', 10), rec('fix-base-retry', 'head-1', 'dev-1', 20), rec('fix-escalated', 'head-1', null, 30)]
  const exhaustedRecord = (base: string | null, minute = 40) => rec('fix-exhausted', 'head-1', base, minute)
  const input = ({ automation, base = 'dev-1', why = ['checks'], ...over }: { automation: AutomationRecord[]; base?: string | null; why?: Why } & Partial<Omit<FixInput, 'automation'>>): FixInput => ({
    rows: [{ key: KEY, kind: 'pr', repo: REPO, state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why } } } as unknown as Row],
    issues: [],
    prs: [prSnapshot(REPO, 9, { headSha: 'head-1', checks: why.includes('checks') ? 'failure' : 'success', ...(why.includes('conflict') ? { mergeable: 'CONFLICTING' as const } : {}) })],
    envs: base === null ? [] : [envSnapshot(REPO, 'develop', { sha: base })],
    automation,
    policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 1 } }),
    maxThreads: 4,
    queued: () => false,
    now: NOW,
    fixNewest: () => 'settled',
    fixEnding: () => ATTEMPTS,
    ...over,
  })
  const picked = (i: FixInput) => fixDecisionsOf(i).picks.map((p) => [p.key, p.headSha, p.exhaustedBase])

  describe.each<[string, Why, string | null]>([['a red check', ['checks'], null], ['a conflict', ['conflict'], 'conflict']])('on %s', (_name, why, value) => {
    it('writes fix-exhausted with the base tip, launches nothing, and names the move it waits on', () => {
      const first = fixDecisionsOf(input({ automation: attempted(value), why }))
      expect(first.picks).toEqual([])
      expect(first.exhausted).toEqual([{ key: KEY, headSha: 'head-1', baseSha: 'dev-1' }])
      expect(fixNoteText(first.skipped.get(KEY) ?? '')).toBe(`${ATTEMPTS}; one more once develop moves past dev-1`)
      const second = fixDecisionsOf(input({ automation: [...attempted(value), exhaustedRecord('dev-1')], why }))
      expect(second.picks).toEqual([])
      expect(second.exhausted).toEqual([])
    })

    it('launches the same extra Fix as a fix-exhausted head once the base moves', () => {
      expect(picked(input({ automation: [...attempted(value), exhaustedRecord('dev-1')], base: 'dev-2', why }))).toEqual([[KEY, 'head-1', 'dev-2']])
    })

    it('waits again after that extra Fix pushed nothing, and picks the head only on a newer base tip', () => {
      const after = [...attempted(value), exhaustedRecord('dev-1'), rec('fix', 'head-1', value, 50), rec('fix-noop-base', 'head-1', 'dev-2', 50)]
      const waiting = fixDecisionsOf(input({ automation: after, base: 'dev-2', why }))
      expect(waiting.picks).toEqual([])
      expect(waiting.exhausted).toEqual([{ key: KEY, headSha: 'head-1', baseSha: 'dev-2' }])
      expect(picked(input({ automation: [...after, exhaustedRecord('dev-2', 60)], base: 'dev-3', why }))).toEqual([[KEY, 'head-1', 'dev-3']])
    })
  })

  it('writes no fix-exhausted while the escalated Fix is still to be sent', () => {
    const decided = fixDecisionsOf(input({ automation: attempted().filter((r) => r.rule !== 'fix-escalated') }))
    expect(decided.exhausted).toEqual([])
    expect(decided.picks).toEqual([])
  })

  it('writes no fix-exhausted while the escalated Fix has not settled with no push', () => {
    const decided = fixDecisionsOf(input({ automation: attempted(), fixNewest: () => 'own', fixEnding: () => 'Fix asked: which schema?' }))
    expect(decided.exhausted).toEqual([])
    expect(decided.picks).toEqual([])
    expect(fixNoteText(decided.skipped.get(KEY) ?? '')).toBe('Fix asked: which schema?')
  })

  it('never picks an extra Fix for a head that has one Fix and no escalated Fix, whatever the base does', () => {
    expect(picked(input({ automation: attempted().filter((r) => r.rule !== 'fix-escalated'), base: 'dev-2' }))).toEqual([])
  })

  it('writes no fix-exhausted when the snapshot holds no tip for the base branch, since no tip means no move to wait on', () => {
    expect(fixDecisionsOf(input({ automation: attempted(), base: null })).exhausted).toEqual([])
  })
})

describe('docketship#4330: a head whose only non-green run was cancelled gets a rerun, not a Fix', () => {
  const PR_KEY = `pr:${REPO}#7`
  const prRow = (why: Array<'checks' | 'conflict'> = ['checks']): Row =>
    ({ key: PR_KEY, kind: 'pr', repo: REPO, title: PR_KEY, url: 'https://github.com/x', state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why } }, presentation: { section: 'needs-you', need: 'fix', label: 'Red: checks failing', actions: [] }, annotations: {}, hidden: false }) as unknown as Row
  const input = (failingChecks: Array<{ name: string; signature: string }>, over: Partial<FixInput> = {}, why: Array<'checks' | 'conflict'> = ['checks']): FixInput => ({
    rows: [prRow(why)],
    issues: [],
    prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: 'sha-7', failingChecks, requestedReviewers: ['kiya-Rah'] })],
    policyOf: () => ({ autostart: { max: 2 } }) as never,
    maxThreads: Number.POSITIVE_INFINITY,
    queued: () => false,
    automation: [],
    launches: [],
    now: NOW,
    ...over,
  })
  const cancelled = (name: string) => ({ name, signature: 'CANCELLED' })
  const rerunRecord = (value: string | null = null): AutomationRecord => ({ threadId: PR_KEY, rule: 'fix-rerun', key: 'sha-7', value, at: '2026-10-24T23:00:00.000Z' })
  // The retry scan with the hub's own no-push step answering null: only the cancelled rerun can pick a row.
  const retries = (i: FixInput) => pickFixRetries(i, () => null).map((p) => ({ key: p.key, headSha: p.headSha, retry: p.retry }))

  it('picks one rerun of a lone cancelled run before any Fix, and no Fix', () => {
    const i = input([cancelled('comment-present')])
    expect(fixDecisionsOf(i).picks).toEqual([])
    expect(fixSkipNotes(i).get(PR_KEY)).toBe('cancelled run awaits a rerun: comment-present')
    expect(retries(i)).toEqual([{ key: PR_KEY, headSha: 'sha-7', retry: { kind: 'rerun' } }])
  })

  it('reads a cancelled check of a code job the same way, whatever its letter case', () => {
    const i = input([{ name: 'test', signature: 'cancelled' }])
    expect(fixDecisionsOf(i).picks).toEqual([])
    expect(retries(i)).toEqual([{ key: PR_KEY, headSha: 'sha-7', retry: { kind: 'rerun' } }])
  })

  it('spends the rerun once per head sha: a recorded rerun hands the head back to the normal Fix scan', () => {
    const i = input([cancelled('test')], { automation: [rerunRecord()] })
    expect(retries(i)).toEqual([])
    expect(fixDecisionsOf(i).picks.map((p) => p.key)).toEqual([PR_KEY])
  })

  it('hands the head back to the Fix scan when the rerun failed to start', () => {
    expect(fixDecisionsOf(input([cancelled('test')], { automation: [rerunRecord('failed')] })).picks.map((p) => p.key)).toEqual([PR_KEY])
  })

  it('keeps the Fix pick for a cancelled run beside a failure run', () => {
    const i = input([cancelled('comment-present'), { name: 'test', signature: 'FAILURE' }])
    expect(fixDecisionsOf(i).picks.map((p) => p.key)).toEqual([PR_KEY])
    expect(retries(i)).toEqual([])
  })

  it('keeps the Fix pick for a cancelled run on a head that also conflicts, since only a rebase clears the conflict', () => {
    const i = input([cancelled('comment-present')], {}, ['checks', 'conflict'])
    expect(fixDecisionsOf(i).picks.map((p) => p.key)).toEqual([PR_KEY])
    expect(retries(i)).toEqual([])
  })

  it('picks no rerun when the snapshot read no failing check', () => {
    expect(retries(input([]))).toEqual([])
  })
})

// docketship#4328: a red `docketship/done-when` whose items are all unrunnable has nothing a Fix thread can repair, since a Fix cannot rewrite the story's Done-when.
describe('docketship#4328: a head whose only failing check is a done-when with unrunnable items and no failed one', () => {
  const PR_KEY = 'pr:o/r#7'
  const redRow = { key: PR_KEY, kind: 'pr', repo: REPO, title: PR_KEY, url: 'https://github.com/x', state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why: ['checks'] } }, presentation: { section: 'needs-you', need: 'fix', label: 'Red: checks failing', actions: [] }, annotations: {}, hidden: false } as unknown as Row
  const failing = (...names: string[]) => names.map((name) => ({ name, signature: 'FAILURE' }))
  const input = (prOver: Record<string, unknown>): FixInput => ({
    rows: [redRow, { ...rowOf(issue(2261)), state: { kind: 'idle', t3: 'ok', facts: { kind: 'in-review' } } } as unknown as Row],
    issues: [issue(2261)],
    prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: 'sha-7', closes: [`${REPO}#2261`], ...prOver })],
    policyOf: () => ({ autostart: { max: 2 } }) as never,
    maxThreads: Number.POSITIVE_INFINITY,
    queued: () => false,
    automation: [],
    launches: [],
    now: NOW,
  })
  const picks = (i: FixInput) => fixDecisionsOf(i).picks.map((p) => p.key)

  it('gets no Fix pick, and its row names the story whose Done-when needs the rewrite', () => {
    const i = input({ failingChecks: failing('docketship/done-when'), doneWhenUnrunnable: true })
    expect(picks(i)).toEqual([])
    expect(fixSkipNotes(i).get(PR_KEY)).toBe("story #2261's Done-when has only unrunnable items: it needs the rewrite")
  })

  it('writes no fix-exhausted record, even with three spent launches on other heads', () => {
    const spent: AutomationRecord[] = ['a', 'b', 'c'].map((sha) => ({ threadId: PR_KEY, rule: 'fix', key: sha, value: null, at: '2026-10-24T00:00:00.000Z' }))
    const decisions = fixDecisionsOf({ ...input({ failingChecks: failing('docketship/done-when'), doneWhenUnrunnable: true }), automation: spent })
    expect(decisions.picks).toEqual([])
    expect(decisions.exhausted).toEqual([])
  })

  it('still gets a Fix when the done-when has a failed item beside the unrunnable one', () => {
    expect(picks(input({ failingChecks: failing('docketship/done-when') }))).toEqual([PR_KEY])
  })

  it('still gets a Fix when another check fails beside the done-when', () => {
    expect(picks(input({ failingChecks: failing('docketship/done-when', 'test'), doneWhenUnrunnable: true }))).toEqual([PR_KEY])
  })

  // docketship#4835: a flux head's unrunnable `journey:` item turns `docketship/journeys` into `error` beside the red done-when.
  const withJourneys = (state: 'ERROR' | 'FAILURE') => [...failing('docketship/done-when'), { name: 'docketship/journeys', signature: state }]

  it('gets no Fix pick when docketship/journeys reads error beside the done-when, and the row names the story (docketship#4835)', () => {
    const i = input({ failingChecks: withJourneys('ERROR'), doneWhenUnrunnable: true })
    expect(picks(i)).toEqual([])
    expect(fixSkipNotes(i).get(PR_KEY)).toBe("story #2261's Done-when has only unrunnable items: it needs the rewrite")
  })

  it('still gets a Fix when docketship/journeys reads failure beside the done-when (docketship#4835)', () => {
    expect(picks(input({ failingChecks: withJourneys('FAILURE'), doneWhenUnrunnable: true }))).toEqual([PR_KEY])
  })

  it('still gets a Fix when docketship/journeys reads error and the done-when is not failing (docketship#4835)', () => {
    expect(picks(input({ failingChecks: [{ name: 'docketship/journeys', signature: 'ERROR' }], doneWhenUnrunnable: true }))).toEqual([PR_KEY])
  })
})

// docketship#5027 (reqts/home-hierarchy.md, D11): the queue favors finishing epics. An epic at 80% or more of its stories closed ranks its ready stories above other ready stories.
describe('pickAutostartOps and an epic close to done', () => {
  /** An epic with `closed` closed children and the open ones in `open`; the children outside `open` and `closed` do not exist. */
  const epicOf = (number: number, closed: number, open: number[], over: Partial<IssueFacts> = {}) =>
    issue(number, {
      key: `epic:o/r#${number}`, kind: 'epic', labels: ['epic'],
      children: [...Array.from({ length: closed }, (_, i) => ({ ref: `o/r#${number * 1000 + i}`, state: 'closed' as const })), ...open.map((n) => ({ ref: `o/r#${n}`, state: 'open' as const }))],
      ...over,
    })
  const member = (number: number, epic: number, createdAt: string, over: Partial<IssueFacts> = {}) => issue(number, { epic: `epic:o/r#${epic}`, createdAt, ...over })
  const select = (stories: IssueFacts[], epics: IssueFacts[], over: Partial<Parameters<typeof pickAutostartOps>[0]> = {}) =>
    pickAutostartOps({ rows: stories.map((s) => rowOf(s)), issues: [...epics, ...stories], maxThreads: 8, queued: () => false, policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 8 } }), now: NOW, ...over }).map((p) => p.key)
  const one = { policyOf: () => ({ autostart: { labels: ['agent-ready'], max: 1 } }) }

  it('starts the story of a 95% epic before an older story of a 40% epic', () => {
    // 19 of 20 closed, and 2 of 5 closed.
    const nearly = member(2, 100, '2026-10-09T00:00:00Z')
    const early = member(3, 200, '2026-10-01T00:00:00Z')
    const epics = [epicOf(100, 19, [2]), epicOf(200, 2, [3, 4, 5])]
    expect(select([early, nearly], epics, one)).toEqual([nearly.key])
    expect(select([early, nearly], epics)).toEqual([nearly.key, early.key])
  })

  it('keeps a drag-ranked story ahead of the 95% epic, and a bug past budget ahead of both', () => {
    const ranked = issue(6, { createdAt: '2026-10-12T00:00:00Z' })
    const bug = issue(7, { createdAt: '2026-10-10T00:00:00Z', labels: ['agent-ready', 'bug'] })
    const nearly = member(2, 100, '2026-10-09T00:00:00Z')
    const plain = issue(8, { createdAt: '2026-10-01T00:00:00Z' })
    const picks = select([plain, nearly, ranked, bug], [epicOf(100, 19, [2])], { storyRank: (_repo, story) => (story === 'o/r#6' ? 1 : null) })
    expect(picks).toEqual([bug.key, ranked.key, nearly.key, plain.key])
  })

  it('counts exactly 80% as close to done, and 79% as not', () => {
    const plain = issue(8, { createdAt: '2026-10-01T00:00:00Z' })
    const nearly = member(2, 100, '2026-10-09T00:00:00Z')
    // 4 of 5 closed.
    expect(select([plain, nearly], [epicOf(100, 4, [2])])).toEqual([nearly.key, plain.key])
    // 79 of 100 closed.
    expect(select([plain, nearly], [epicOf(100, 79, [2, ...Array.from({ length: 20 }, (_, i) => 300 + i)])])).toEqual([plain.key, nearly.key])
  })

  it('leaves a not-planned child out of both counts', () => {
    const plain = issue(8, { createdAt: '2026-10-01T00:00:00Z' })
    const nearly = member(2, 100, '2026-10-09T00:00:00Z')
    // 4 of 5 children read closed, and one of the 4 was dropped: 3 of 4 done.
    const dropped = member(100_000, 100, '2026-10-01T00:00:00Z', { state: 'closed', stateReason: 'not_planned' })
    expect(select([plain, nearly], [epicOf(100, 4, [2]), dropped], { rows: [rowOf(plain), rowOf(nearly)] })).toEqual([plain.key, nearly.key])
  })

  it('counts an open story that names the epic as its parent and is missing from the sub-issue list (GitHub lists 100)', () => {
    const plain = issue(8, { createdAt: '2026-10-01T00:00:00Z' })
    const nearly = member(2, 100, '2026-10-09T00:00:00Z')
    const unlisted = [member(11, 100, '2026-10-20T00:00:00Z', { labels: [] }), member(12, 100, '2026-10-20T00:00:00Z', { labels: [] })]
    // The list reads 4 of 5; with the two unlisted open stories the epic is 4 of 7.
    expect(select([plain, nearly, ...unlisted], [epicOf(100, 4, [2])])).toEqual([plain.key, nearly.key])
  })

  it('gives a closed epic no rank', () => {
    const plain = issue(8, { createdAt: '2026-10-01T00:00:00Z' })
    const nearly = member(2, 100, '2026-10-09T00:00:00Z')
    expect(select([plain, nearly], [epicOf(100, 19, [2], { state: 'closed' })])).toEqual([plain.key, nearly.key])
  })

  it('keeps the repo rank ahead of epic completion', () => {
    const other = issue(1, { repo: 'p/q', key: 'story:p/q#1', createdAt: '2026-10-20T00:00:00Z' })
    const nearly = member(2, 100, '2026-10-01T00:00:00Z')
    const picks = select([nearly], [epicOf(100, 19, [2])], { rows: [rowOf(nearly), { ...rowOf(other), repo: 'p/q' }], issues: [epicOf(100, 19, [2]), nearly, other], rankOf: (repo) => (repo === 'p/q' ? 0 : 1) })
    expect(picks).toEqual([other.key, nearly.key])
  })
})
