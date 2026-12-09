// docketship#4855 (reqts/lessons.md § State machine): a lesson past its threshold promotes with no press where its repo auto-merges. Pure: the derivation, the row and the slot pick.
import { describe, expect, it } from 'vitest'
import {
  autoPromoteDue,
  DAY_MS,
  DEFAULT_LESSON_POLICY,
  deriveStored,
  owedRow,
  pickLessonPromotes,
  PROMOTE_THREAD_MS,
  PROMOTING_STALE_MS,
} from '../../../src/core/lesson.ts'
import type { LessonFacts } from '../../../src/ports/lesson-store.ts'

const NOW = Date.parse('2026-11-30T12:00:00.000Z')
const REPO = 'acme/app'
const PR = { repo: REPO, number: 900, url: `https://github.com/${REPO}/pull/900` }
const LAUNCH = { threadId: 'dk.thread', rulePath: '.claude/rules/cap-the-retry.md', branch: 'lesson/cap-the-retry-l-1', since: NOW - 1000, deadline: NOW - 1000 + PROMOTE_THREAD_MS }

function facts(over: Partial<LessonFacts> = {}, lesson: Partial<LessonFacts['lesson']> = {}): LessonFacts {
  return {
    lesson: {
      id: 'L-1', text: 'Cap the retry.', title: 'Cap the retry', repo: REPO, paths: [], source: null, state: 'active', seen: 1, helped: 5, harmed: 0,
      supersedes: null, supersededBy: null, retiredWhy: null, createdAt: NOW - DAY_MS, lastUsedAt: NOW - DAY_MS, deadlineAt: null, seq: 1, ...lesson,
    },
    distinctStories: 3,
    promotion: null,
    launch: null,
    ...over,
  }
}

describe('autoPromoteDue', () => {
  it('is true for an active lesson past the threshold that nothing has promoted yet', () => {
    expect(autoPromoteDue(facts(), DEFAULT_LESSON_POLICY, NOW)).toBe(true)
  })

  it.each([
    ['below the threshold', facts({}, { helped: 4 })],
    ['harmed', facts({}, { harmed: 1 })],
    ['cross-repo', facts({}, { repo: '*' })],
    ['already given its one promote thread', facts({ launch: { ...LAUNCH, deadline: NOW - 1 } })],
    ['already promoted once with a PR that closed', facts({ promotion: { pr: PR, rulePath: LAUNCH.rulePath, since: NOW - DAY_MS, outcome: 'closed' } })],
    ['holding a stale rule PR', facts({ promotion: { pr: PR, rulePath: LAUNCH.rulePath, since: NOW - PROMOTING_STALE_MS, outcome: 'open' } }, { state: 'promoting' })],
  ])('is false for a lesson %s', (_what, one) => {
    expect(autoPromoteDue(one, DEFAULT_LESSON_POLICY, NOW)).toBe(false)
  })
})

describe('a lesson with a promote thread', () => {
  it('reads promoting with no PR until the thread deadline', () => {
    const derived = deriveStored(facts({ launch: LAUNCH }, { state: 'promoting' }), DEFAULT_LESSON_POLICY, NOW)
    expect(derived).toEqual({ state: { kind: 'promoting', pr: null, since: LAUNCH.since, deadline: LAUNCH.deadline }, storedState: 'promoting', deadlineAt: LAUNCH.deadline })
  })

  it('reads promotable again when the thread opened no PR by its deadline', () => {
    const derived = deriveStored(facts({ launch: LAUNCH }, { state: 'promoting' }), DEFAULT_LESSON_POLICY, LAUNCH.deadline)
    expect(derived.state).toEqual({ kind: 'promotable', helped: 5, harmed: 0 })
    expect(derived.storedState).toBe('active')
  })

  it('waits as a running thread, with no needs-you row', () => {
    const row = owedRow(facts({ launch: LAUNCH }, { state: 'promoting' }), DEFAULT_LESSON_POLICY, NOW, true)
    expect(row?.presentation).toEqual({ section: 'waiting', label: 'Promote thread running: Cap the retry', actions: ['retire', 'open-lesson', 'open-evidence'] })
  })

  it('shows the Promote card after the deadline, even in an auto-promoting repo', () => {
    const row = owedRow(facts({ launch: LAUNCH }, { state: 'promoting' }), DEFAULT_LESSON_POLICY, LAUNCH.deadline, true)
    expect(row?.presentation).toMatchObject({ section: 'needs-you', need: 'promote', label: 'Promote to rule: Cap the retry' })
  })
})

describe('the row of a promotable lesson', () => {
  it('waits as queued where the repo auto-promotes', () => {
    expect(owedRow(facts(), DEFAULT_LESSON_POLICY, NOW, true)?.presentation).toEqual({ section: 'waiting', label: 'Promote queued: Cap the retry', actions: ['retire', 'open-lesson', 'open-evidence'] })
  })

  it('keeps the Promote card where the repo does not', () => {
    expect(owedRow(facts(), DEFAULT_LESSON_POLICY, NOW, false)?.presentation).toMatchObject({ section: 'needs-you', need: 'promote' })
  })
})

describe('pickLessonPromotes', () => {
  const due = ['L-1', 'L-2', 'L-3', 'L-4'].map((id) => ({ id, repo: REPO }))
  const pick = (over: Partial<Parameters<typeof pickLessonPromotes<(typeof due)[number]>>[0]> = {}): string[] =>
    pickLessonPromotes<(typeof due)[number]>({ due, slotBudget: null, maxThreads: 10, running: { total: 0, inRepo: () => 0 }, repoMax: () => 3, ...over }).map((one) => one.id)

  it("takes lessons in order up to the repo's autostart max, counting the threads the repo already runs", () => {
    expect(pick()).toEqual(['L-1', 'L-2', 'L-3'])
    expect(pick({ running: { total: 2, inRepo: () => 2 } })).toEqual(['L-1'])
  })

  it('stops at the thread cap and at the hourly budget', () => {
    expect(pick({ maxThreads: 3, running: { total: 2, inRepo: () => 0 } })).toEqual(['L-1'])
    expect(pick({ slotBudget: 2 })).toEqual(['L-1', 'L-2'])
    expect(pick({ slotBudget: 0 })).toEqual([])
  })

  it('takes none from a repo that does not auto-promote, and goes on to the next repo', () => {
    const mixed = [{ id: 'L-1', repo: 'acme/held' }, { id: 'L-2', repo: REPO }]
    expect(pick({ due: mixed, repoMax: (repo) => (repo === REPO ? 3 : null) })).toEqual(['L-2'])
  })
})
