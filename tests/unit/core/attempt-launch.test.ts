// reqts/parallel-attempts.md (docketship#4101): an attempt thread binds to its own subject, `attempt:<owner>/<repo>#<N>/a<i>`. These tests cover what reads that subject back to
// its story: the row derive, the thread rules (`due`) and the story budget.
import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { actionRowOf, due } from '../../../src/core/automation.js'
import { isAutostartEligible } from '../../../src/launch/autostart.js'
import { attemptGeneration, attemptHoldOf, attemptNames, attemptOf, attemptSubject, storyOfSubject } from '../../../src/core/attempt-launch.js'
import { storyNumberOfBranch } from '../../../src/core/story-branch.js'
import { bind, subjectOf, threadIdFor } from '../../../src/core/work.js'
import { DEFAULT_BUDGETS, DEFAULT_REPO_POLICY, type LaunchRecord, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { budgetStoriesOf, createStoryBudget } from '../../../src/budget/story-budget.js'
import { recordRunHours } from '../../../packages/hub/src/automation/perform.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { issueFacts } from '../../helpers/core-row-source.js'
import { prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const STORY = `story:${REPO}#7`
const NOW = new Date('2026-11-25T12:00:00.000Z')
const at = (minutes: number): string => new Date(NOW.getTime() + minutes * 60_000).toISOString()

const idOf = (index: number): string => threadIdFor(attemptSubject(STORY, index), `u${index}`)

const launchOf = (index: number, over: Partial<LaunchRecord> = {}): LaunchRecord => ({
  commandId: null, threadId: idOf(index), subjectKey: attemptSubject(STORY, index), kind: 'start', branch: null,
  args: { attempt: { group: 'g1', story: STORY, index, count: 3, startedAt: at(-30), model: `model-${index}`, branch: `story/7-story-7-a${index}` } },
  createdAt: at(-30), sentAt: null, attempts: 1, attemptedAt: at(-30), step: 'thread', errorCode: null, errorText: null, dismissedAt: null, ...over,
})

const threadOf = (index: number, text: string, status: 'running' | 'completed' = 'completed'): ThreadFacts => ({
  threadId: idOf(index), title: `Work story 7`, projectId: 'p', createdAt: at(-29), updatedAt: at(-1), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null,
  branch: `story/7-story-7-a${index}`, worktreePath: `/tmp/a${index}`, parentThreadId: null, relationshipToParent: null,
  runs: [{ runId: `r${index}`, ordinal: 1, status, requestedAt: at(-29), completedAt: status === 'completed' ? at(-2) : null }],
  messages: [{ id: `m${index}`, role: 'assistant', createdAt: at(-2), text, streaming: false, createdBy: null }],
  openUserInput: null, subagents: [], scheduledTasks: [], pullRequests: [], modelSelection: null,
} as unknown as ThreadFacts)

const sources = (threads: ThreadFacts[], launches: LaunchRecord[] = [1, 2, 3].map((i) => launchOf(i))): Sources => ({
  github: { issues: [issueFacts(REPO, 7)], prs: [], envs: [], problem: null },
  t3: { threads, problem: null },
  ledger: { launches, adopted: {}, snoozes: [], automation: [] },
  policy: { repos: { [REPO]: DEFAULT_REPO_POLICY } },
})

const storyRow = (s: Sources) => deriveRows(s, NOW).rows.find((r) => r.key === STORY)!

describe('docketship#4101: attempt subjects', () => {
  it('reads an attempt thread id back to its attempt subject, and that subject back to the story', () => {
    expect(subjectOf(idOf(2))).toBe(`attempt:${REPO}#7/a2`)
    expect(storyOfSubject(`attempt:${REPO}#7/a2`)).toBe(STORY)
    expect(storyOfSubject(STORY)).toBe(STORY)
    expect(storyOfSubject(`pr:${REPO}#9`)).toBe(`pr:${REPO}#9`)
  })

  it('reads the story working while any attempt thread works, with one sub-row per attempt', () => {
    const row = storyRow(sources([threadOf(1, 'GOAL: a'), threadOf(2, 'working on it', 'running'), threadOf(3, 'GOAL: c')]))

    expect(row.state.kind === 'busy' ? row.state.work.kind : row.state.kind).toBe('working')
    expect(row.presentation.label).toBe('3 attempts running')
    expect(row.attempts?.map((a) => [a.index, a.threadId, a.model])).toEqual([[1, idOf(1), 'model-1'], [2, idOf(2), 'model-2'], [3, idOf(3), 'model-3']])
  })

  it('reads attempts abandoned when every launch failed, and offers Start again', () => {
    const failed = [1, 2, 3].map((i) => launchOf(i, { errorCode: 'internal', errorText: 'boom' }))
    const row = storyRow(sources([], failed))

    expect(row.presentation.label).toBe('Attempts abandoned')
    expect(row.presentation.actions.map((a) => a.op)).toContain('start')
  })

  it('lets a later plain Start replace the group on the story row', () => {
    const later: LaunchRecord = { ...launchOf(1), threadId: threadIdFor(STORY, 'later'), subjectKey: STORY, args: null, createdAt: at(-1), attemptedAt: at(-1) }
    const row = storyRow(sources([], [...[1, 2, 3].map((i) => launchOf(i, { errorCode: 'internal', errorText: 'boom' })), later]))

    expect(row.attempts).toBeUndefined()
    expect(row.presentation.label).not.toBe('Attempts abandoned')
  })

  it('sends /goal to every attempt thread, not only the one the story row carries', () => {
    const threads = [1, 2, 3].map((i) => threadOf(i, `GOAL: attempt ${i} done`))
    const s = sources(threads)
    const rows = deriveRows(s, NOW).rows
    const actions = due({
      rows, bound: bind(threads, s.ledger), allThreads: new Map(threads.map((t) => [t.threadId, t])), launches: s.ledger.launches,
      automation: [], prs: [], issues: s.github.issues, budgets: DEFAULT_BUDGETS, now: NOW,
    })

    expect(actions.filter((a) => a.rule === 'goal').map((a) => ('threadId' in a ? a.threadId : '')).sort()).toEqual([1, 2, 3].map(idOf).sort())
  })

  it('reads the row of an attempt subject from its story row, with that attempt\'s own Work', () => {
    const s = sources([threadOf(1, 'GOAL: a'), threadOf(2, 'working on it', 'running'), threadOf(3, 'GOAL: c')])
    const rows = new Map(deriveRows(s, NOW).rows.map((r) => [r.key, r]))
    const rowOf = (key: string) => rows.get(key)

    const second = actionRowOf(rowOf, attemptSubject(STORY, 2))
    const first = actionRowOf(rowOf, attemptSubject(STORY, 1))
    expect(second?.state.kind === 'busy' ? second.state.work.kind : second?.state.kind).toBe('working')
    expect(first?.state.kind === 'busy' ? first.state.work.kind : first?.state.kind).toBe('ended')
    expect(actionRowOf(rowOf, STORY)).toBe(rows.get(STORY))
    expect(actionRowOf(rowOf, attemptSubject(STORY, 4))).toBeUndefined()
  })

  it('lets autostart press nothing on a comparing group, whose idle story still reads ready', () => {
    const s = sources([1, 2, 3].map((i) => threadOf(i, 'done')))
    const pr = { key: `pr:${REPO}#41`, repo: REPO, number: 41, title: 'feat', url: `https://github.com/${REPO}/pull/41`, isDraft: false, checks: 'success' as const, mergeable: 'MERGEABLE' as const, reviewDecision: null, headRef: 'story/7-story-7-a1', baseRef: 'develop', headSha: 'a'.repeat(40), labels: [], createdAt: at(-5), body: 'Refs #7', files: [], filesTruncated: false, closes: [], reviewedSha: null }
    const compared: Sources = { ...s, github: { ...s.github, prs: [pr] } }
    const row = storyRow(compared)
    const eligible = (candidate: typeof row): boolean => isAutostartEligible(candidate, compared.github.issues[0], { max: 3, labels: [] }, { queued: false })

    expect(row.presentation.label).toBe('Compare 3 attempts')
    expect([row.state.kind, row.state.facts.kind]).toEqual(['idle', 'ready'])
    expect(eligible(row)).toBe(false)
    // The same row without its group is one autostart starts.
    const { attempts: _, ...single } = row
    expect(eligible(single)).toBe(true)
  })

  it('counts an attempt subject against its story budget', () => {
    expect(budgetStoriesOf(`attempt:${REPO}#7/a2`, [])).toEqual([STORY])
  })
})

// docketship#4212: a quota relaunch of an attempt writes a second launch record under the same attempt subject, group and index. The group keeps the newest record of each index.
describe('docketship#4212: a relaunched attempt', () => {
  const relaunchId = threadIdFor(attemptSubject(STORY, 2), 'u2-relaunch')
  const relaunch = launchOf(2, { threadId: relaunchId, createdAt: at(-5), attemptedAt: at(-5) })
  const relaunched = (): Sources => sources([threadOf(1, 'GOAL: a', 'running'), threadOf(2, 'out of quota'), { ...threadOf(2, 'working', 'running'), threadId: relaunchId }, threadOf(3, 'GOAL: c', 'running')], [1, 2, 3].map((i) => launchOf(i)).concat(relaunch))

  it('keeps one sub-row per attempt, and the relaunched thread stands in the second', () => {
    const row = storyRow(relaunched())
    expect(row.attempts?.map((a) => [a.index, a.subject, a.threadId])).toEqual([[1, attemptSubject(STORY, 1), idOf(1)], [2, attemptSubject(STORY, 2), relaunchId], [3, attemptSubject(STORY, 3), idOf(3)]])
    expect(row.presentation.label).toBe('3 attempts running')
  })
})

describe('docketship#4101: run hours of overlapping attempts', () => {
  const rig = () => {
    const clock = { at: NOW.getTime() }
    const budget = createStoryBudget({ limits: () => ({ launches: 8, turns: 50, hours: 72 }), store: createMemoryStateStore(), now: () => new Date(clock.at), park: async () => undefined, holder: 'test', warn: () => undefined })
    /** One refresh: the attempt threads with a run going, each since the minute it names. */
    const refresh = async (minute: number, running: Array<{ index: number; since: number }>): Promise<void> => {
      clock.at = NOW.getTime() + minute * 60_000
      const bound = new Map([1, 2].map((i) => {
        const run = running.find((r) => r.index === i)
        const thread = threadOf(i, 'x', run === undefined ? 'completed' : 'running')
        return [attemptSubject(STORY, i), [run === undefined ? thread : { ...thread, runs: [{ ...thread.runs[0]!, requestedAt: at(run.since) }] }]] as const
      }))
      await recordRunHours(budget, () => undefined, bound)
    }
    return { budget, refresh }
  }

  it('adds 1 hour for two 1-hour runs over the same hour', async () => {
    const { budget, refresh } = rig()
    await refresh(0, [{ index: 1, since: 0 }, { index: 2, since: 0 }])
    await refresh(60, [])

    expect((await budget.spend(STORY)).hours).toBe(1)
  })

  it('adds 1.5 hours for two 1-hour runs that overlap by 30 minutes', async () => {
    const { budget, refresh } = rig()
    await refresh(0, [{ index: 1, since: 0 }])
    await refresh(30, [{ index: 1, since: 0 }, { index: 2, since: 30 }])
    await refresh(60, [{ index: 2, since: 30 }])
    await refresh(90, [])

    expect((await budget.spend(STORY)).hours).toBe(1.5)
  })
})

describe('docketship#4211: attempt branch generations', () => {
  const names = { branch: 'story/E1-7-story-7', dirName: 'e1-7-story-7' }

  it('names generation 1 as before and a later generation with -g<n> before -a<index>, and the story still reads from it', () => {
    expect(attemptNames(names, 2)).toEqual({ branch: 'story/E1-7-story-7-a2', dirName: 'e1-7-story-7-a2' })
    expect(attemptNames(names, 1, 3)).toEqual({ branch: 'story/E1-7-story-7-g3-a1', dirName: 'e1-7-story-7-g3-a1' })
    expect(attemptNames(names, 4, 3).branch).toMatch(/-a4$/)
    expect(storyNumberOfBranch(attemptNames(names, 1, 3).branch)).toBe(7)
  })

  it('takes generation 1 for a story with no attempt, and the next free one when an earlier group used a branch', () => {
    const launches = (generations: number[], count = 3): LaunchRecord[] => generations.flatMap((g) => Array.from({ length: count }, (_, i) => launchOf(i + 1, { args: { attempt: { group: `g${g}`, story: STORY, index: i + 1, count, startedAt: at(-30), model: 'm', branch: attemptNames(names, i + 1, g).branch } } })))
    expect(attemptGeneration(STORY, names, 3, [])).toBe(1)
    expect(attemptGeneration(STORY, names, 3, launches([1]))).toBe(2)
    expect(attemptGeneration(STORY, names, 3, launches([1, 2]))).toBe(3)
    // A group of 2 used only -a1 and -a2, and a group of 4 would still collide on them.
    expect(attemptGeneration(STORY, names, 4, launches([1], 2))).toBe(2)
  })

  it('reads the generation a launch record names back, so a quota relaunch (docketship#4212) starts on that group\'s branch', () => {
    const record = launchOf(2, { args: { attempt: { group: 'g2', story: STORY, index: 2, count: 3, startedAt: at(-30), model: 'm', branch: attemptNames(names, 2, 2).branch, generation: 2 } } })
    expect(attemptOf(record)?.generation).toBe(2)
    expect(attemptOf(launchOf(2))?.generation).toBeUndefined()
  })

  it('reads the instance a launch record names back, and reads a record written before docketship#4673 that names none', () => {
    const record = launchOf(2, { args: { attempt: { group: 'g1', story: STORY, index: 2, count: 3, startedAt: at(-30), model: 'm', branch: 'story/7-story-7-a2', instanceId: 'opencode' } } })
    expect(attemptOf(record)?.instanceId).toBe('opencode')
    expect(attemptOf(launchOf(2))).not.toBeNull()
    expect(attemptOf(launchOf(2))?.instanceId).toBeUndefined()
  })

  it('ignores the attempts of another story and launches that are no attempt', () => {
    const other = launchOf(1, { args: { attempt: { group: 'x', story: `story:${REPO}#8`, index: 1, count: 2, startedAt: at(-30), model: 'm', branch: attemptNames(names, 1).branch } } })
    const plain = launchOf(1, { subjectKey: STORY, args: {} })
    expect(attemptGeneration(STORY, names, 3, [other, plain])).toBe(1)
  })
})

describe('docketship#4102: the story row carries what the compare table shows', () => {
  it('gives each attempt its PR diff size, checks and runs, and none of them to an attempt with no PR', () => {
    const stats = [{ path: 'a.ts', additions: 30, deletions: 4 }, { path: 'b.ts', additions: 12, deletions: 0 }]
    const pr = prSnapshot(REPO, 71, { headRef: 'story/7-story-7-a1', checks: 'failure', fileStats: stats })
    const s = sources([threadOf(1, 'GOAL: a'), threadOf(2, 'GOAL: b')], [launchOf(1), launchOf(2), launchOf(3, { errorCode: 'internal', errorText: 'boom' })])
    const row = storyRow({ ...s, github: { ...s.github, prs: [pr] } })

    expect(row.attempts?.map((a) => [a.index, a.pr, a.diff, a.checks, a.turns])).toEqual([
      [1, `${REPO}#71`, { additions: 42, deletions: 4, files: 2 }, 'failure', 1],
      [2, null, null, null, 1],
      [3, null, null, null, 0],
    ])
  })
})

describe('docketship#4103: Keep this one lifts the merge hold of the kept attempt', () => {
  const pr = (index: number) => ({ repo: REPO, headRef: `story/7-story-7-a${index}` })
  const kept = (index: number): LaunchRecord => {
    const launch = launchOf(index)
    const { attempt } = launch.args as { attempt: object }
    return { ...launch, args: { attempt: { ...attempt, keptAt: at(0) } } }
  }

  it('holds every attempt PR while no attempt is kept', () => {
    const launches = [1, 2, 3].map((i) => launchOf(i))
    expect([1, 2, 3].map((i) => attemptHoldOf(pr(i), launches))).toEqual(['attempt 1 of story #7, not kept', 'attempt 2 of story #7, not kept', 'attempt 3 of story #7, not kept'])
  })

  it('holds no PR of the kept attempt, and still holds the others', () => {
    const launches = [launchOf(1), kept(2), launchOf(3)]
    expect(attemptHoldOf(pr(2), launches)).toBeNull()
    expect(attemptHoldOf(pr(1), launches)).toBe('attempt 1 of story #7, not kept')
    expect(attemptHoldOf(pr(3), launches)).toBe('attempt 3 of story #7, not kept')
  })

  it('reads the kept group from the kept attempt\'s record: the story row shows kept, flags the kept attempt and the attempts whose thread is settled', () => {
    const settledThread = { ...threadOf(1, 'done'), settledAt: at(0) }
    const row = storyRow(sources([settledThread, threadOf(2, 'done'), threadOf(3, 'done')], [launchOf(1), kept(2), launchOf(3)]))
    expect(row.attempts?.map((a) => [a.index, a.kept === true, a.settled === true])).toEqual([[1, false, true], [2, true, false], [3, false, false]])
    expect(row.presentation.label).toBe('settling attempt 3')
  })
})

describe('docketship#4698: only a comparing group marks its attempts with an open PR keepable', () => {
  const prOf = (index: number, checks: 'success' | 'pending' = 'success') => prSnapshot(REPO, 70 + index, { headRef: `story/7-story-7-a${index}`, checks })
  const withPrs = (s: Sources, prs: ReturnType<typeof prOf>[]): Sources => ({ ...s, github: { ...s.github, prs } })
  const keepable = (row: ReturnType<typeof storyRow>): [number, boolean][] | undefined => row.attempts?.map((a) => [a.index, a.keepable === true])

  it('marks the attempts that have an open PR once every attempt is done, and not the attempt with none', () => {
    const s = sources([1, 2, 3].map((i) => threadOf(i, 'done')))
    const row = storyRow(withPrs(s, [prOf(1), prOf(3)]))
    expect(row.presentation.label).toBe('Compare 3 attempts')
    expect(keepable(row)).toEqual([[1, true], [2, false], [3, true]])
  })

  it('marks none while an attempt thread is still running', () => {
    const s = sources([threadOf(1, 'done'), threadOf(2, 'working', 'running'), threadOf(3, 'done')])
    const row = storyRow(withPrs(s, [prOf(1), prOf(3)]))
    expect(row.presentation.label).toBe('3 attempts running')
    expect(keepable(row)).toEqual([[1, false], [2, false], [3, false]])
  })

  it('marks none once an attempt is kept', () => {
    const s = sources([1, 2, 3].map((i) => threadOf(i, 'done')), [launchOf(1), { ...launchOf(2), args: { attempt: { ...(launchOf(2).args as { attempt: object }).attempt, keptAt: at(0) } } }, launchOf(3)])
    const row = storyRow(withPrs(s, [prOf(1), prOf(2)]))
    expect(keepable(row)).toEqual([[1, false], [2, false], [3, false]])
  })
})
