import { describe, expect, it } from 'vitest'
import { deriveRows, hasGoalLine, prNumbersMentioned } from '../../../src/core/derive.js'
import { due } from '../../../src/core/automation.js'
import { handActions } from '../../../src/core/hand-actions.js'
import { internStrings } from '../../../src/core/intern-strings.js'
import { reduceMessageText } from '../../../src/core/message-text.js'
import { DEFAULT_BUDGETS, type IssueFacts, type LedgerSnapshot, type MessageFacts, type RunFacts, type ThreadFacts } from '../../../src/core/model.js'
import { quietEnoughToArchive } from '../../../src/core/quiet-archive.js'
import { classifyEnding, settledClaimsDone } from '../../../src/core/work.js'
import { openSnapshotStore } from '../../../src/producer/runtime/storage.js'
import { readLedger } from '../../../packages/agent/src/source/ledger.js'
import { issueFacts } from '../../helpers/core-row-source.js'

// docketship#2745: the agent reports each thread's messages with the text no rule reads cut away. Every reader of message text must decide the same on the cut thread.
// docketship#3995: the hub pools every decoded string of 4 characters or more (`internStrings`), message texts included. Every reader must decide the same on the pooled thread as well.
// docketship#4653: the status comment of a story with no blocked write.
const NO_MARKER = { marker: null, markerBy: undefined } as const
const NOW = new Date('2026-11-09T12:00:00.000Z')
const MIN = 60_000
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString()
let seq = 0
const msg = (over: Partial<MessageFacts> = {}): MessageFacts => ({ id: `m${++seq}`, role: 'assistant', createdAt: ago(MIN), text: 'working', streaming: false, createdBy: null, ...over })
const run = (ordinal: number, status: RunFacts['status'] = 'completed'): RunFacts => ({ status, ordinal, requestedAt: ago((100 - ordinal) * MIN), runId: null })
const thread = (over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  threadId: `t${++seq}`, createdAt: ago(300 * MIN), updatedAt: ago(MIN), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null,
  relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [run(1)], messages: [msg()], openUserInput: null, subagents: [], ...over,
})

/** Texts that exercise every pattern a reader looks for, each on its own or buried in prose and fences. */
const TEXTS: Record<string, string> = {
  plain: 'Done with the refactor. Tests pass.',
  question: 'The two options differ in cost.\n\nShould Claude merge now?',
  fencedQuestion: 'Output:\n```\nwhy is this red?\n```\nNothing else.',
  openFenceQuestion: 'Output:\n```\nwhy is this red?',
  inlineQuestion: 'Run `what?` first. Then wait.',
  whetherTo: 'Decide whether to merge it.',
  waitingJames: 'All pushed.\n\nWAITING ON JAMES: approve the merge (Claude cannot press it)',
  waitingChecks: 'Opened the PR.\nWAITING ON CHECKS: the suite (t3_background_wait)\nmore text after',
  waitingChildren: 'Filed the stories.\nWAITING ON #children',
  waitingUnknown: 'WAITING ON SOMETHING ELSE: nothing typed',
  waitingTwice: 'WAITING ON JAMES: first\nsome words\nWAITING ON PERSON @kiya-rah: the answers',
  waitingInFence: 'Example:\n```\nWAITING ON JAMES: approve\n```\nthe end',
  settle: 'Everything is merged.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________',
  settleAndQuestion: 'YOU CAN SETTLE THIS ISSUE NOW.\nWhat next?',
  exitDone: 'EXIT: done',
  goal: 'Plan written.\n\nGOAL: This goal is satisfied when every item holds.',
  goalBold: '**GOAL:** build it\nthen test it',
  prs: 'Opened #123 and https://github.com/o/r/pull/456, also #7890123456789012345.',
  prsAndQuestion: 'Is #42 ready?\nSee /pull/99',
  empty: '',
  longProse: `${'This sentence repeats to make the message long. '.repeat(400)}\nWAITING ON JAMES: approve`,
}

const names = Object.keys(TEXTS)

/** A window of six messages: James, then Claude's older messages (`older`), then the newest finished assistant message (`newest`), as the agent reads one. */
function windowOf(older: string, newest: string, extra: Partial<MessageFacts>[] = []): MessageFacts[] {
  return [
    msg({ id: 'u1', role: 'user', createdAt: ago(60 * MIN), text: 'Work story #1', createdBy: 'docketship' }),
    msg({ id: 'a1', createdAt: ago(50 * MIN), text: older }),
    msg({ id: 'a2', createdAt: ago(40 * MIN), text: older }),
    msg({ id: 'u2', role: 'user', createdAt: ago(30 * MIN), text: 'ok', createdBy: 'docketship' }),
    msg({ id: 'a3', createdAt: ago(20 * MIN), text: newest }),
    ...extra.map((e) => msg(e)),
  ]
}

const cut = (t: ThreadFacts): ThreadFacts => ({ ...t, messages: reduceMessageText(t.messages) })
/** The thread as the hub holds it: messages decoded into fresh strings, then pooled. */
const pooled = (t: ThreadFacts): ThreadFacts => ({ ...t, messages: internStrings(structuredClone(t.messages)) })
const emptyLedger = (): LedgerSnapshot => readLedger(openSnapshotStore(':memory:'))

describe('reduceMessageText', () => {
  it('keeps the newest finished assistant message and the newest assistant message of any state whole', () => {
    const messages = windowOf(TEXTS.longProse!, TEXTS.waitingJames!, [{ id: 'a4', createdAt: ago(5 * MIN), text: TEXTS.goal!, streaming: true }])
    const reduced = reduceMessageText(messages)
    expect(reduced.find((m) => m.id === 'a3')!.text).toBe(TEXTS.waitingJames)
    expect(reduced.find((m) => m.id === 'a4')!.text).toBe(TEXTS.goal)
  })

  it('empties a user message and shortens an older assistant message to the lines a reader matches', () => {
    const reduced = reduceMessageText(windowOf(TEXTS.longProse!, 'final'))
    expect(reduced.find((m) => m.id === 'u1')!.text).toBe('')
    const older = reduced.find((m) => m.id === 'a1')!.text
    expect(older).toBe('WAITING ON JAMES: approve')
    expect(older.length).toBeLessThan(TEXTS.longProse!.length / 100)
  })

  it('leaves every field but text unchanged, in the same order, and does not touch its input', () => {
    const messages = windowOf(TEXTS.question!, TEXTS.plain!)
    const copy = structuredClone(messages)
    const reduced = reduceMessageText(messages)
    expect(messages).toEqual(copy)
    expect(reduced.map(({ text: _text, ...rest }) => rest)).toEqual(copy.map(({ text: _text, ...rest }) => rest))
  })
})

describe('every reader of message text decides the same on the cut messages', () => {
  const shapes = names.flatMap((older) => names.map((newest) => ({ older, newest })))

  it('classifyEnding and settledClaimsDone (work.ts), on a thread ended or settled', () => {
    for (const { older, newest } of shapes) {
      for (const settledAt of [null, ago(10 * MIN)]) {
        const t = thread({ settledAt, messages: windowOf(TEXTS[older]!, TEXTS[newest]!) })
        const c = cut(t)
        expect(classifyEnding(c, null, { nudgeCapReached: false }), `${older}/${newest}`).toEqual(classifyEnding(t, null, { nudgeCapReached: false }))
        expect(classifyEnding(c, null, { nudgeCapReached: true })).toEqual(classifyEnding(t, null, { nudgeCapReached: true }))
        expect(settledClaimsDone(c, NO_MARKER)).toBe(settledClaimsDone(t, NO_MARKER))
        const p = pooled(t)
        expect(classifyEnding(p, null, { nudgeCapReached: false }), `${older}/${newest} pooled`).toEqual(classifyEnding(t, null, { nudgeCapReached: false }))
        expect(classifyEnding(p, null, { nudgeCapReached: true })).toEqual(classifyEnding(t, null, { nudgeCapReached: true }))
        expect(settledClaimsDone(p, NO_MARKER)).toBe(settledClaimsDone(t, NO_MARKER))
      }
    }
  })

  it('quietEnoughToArchive (quiet-archive.ts), which scans every assistant message since James last wrote', () => {
    for (const { older, newest } of shapes) {
      const t = thread({ settledAt: ago(10 * MIN), messages: windowOf(TEXTS[older]!, TEXTS[newest]!, [{ id: 'u3', role: 'user', createdAt: ago(MIN), text: 'hi', createdBy: 'example-owner' }]) })
      for (const w of [t, thread({ ...t, messages: t.messages.slice(0, 4) })]) {
        const input = (x: ThreadFacts) => ({ rule: 'settle-on-done', thread: x, parked: false, launchedByDocketship: true })
        expect(quietEnoughToArchive(input(cut(w))), `${older}/${newest}`).toBe(quietEnoughToArchive(input(w)))
        expect(quietEnoughToArchive(input(pooled(w))), `${older}/${newest} pooled`).toBe(quietEnoughToArchive(input(w)))
      }
    }
  })

  const story = (): IssueFacts[] => [issueFacts('o/r', 1)]
  const dueFor = (t: ThreadFacts) => due({
    rows: [], bound: new Map([['story:o/r#1', [t]]]), allThreads: new Map([[t.threadId, t]]), launches: [], automation: [], prs: [], issues: story(), budgets: DEFAULT_BUDGETS, storyTurns: new Map(), now: NOW,
  } as unknown as Parameters<typeof due>[0])

  it('automation (automation.ts goal and nudge rules, provider-guard.ts ask gate)', () => {
    for (const { older, newest } of shapes) {
      for (const open of [null, 'Merge it?']) {
        const t = thread({ openUserInput: open, messages: windowOf(TEXTS[older]!, TEXTS[newest]!, [{ id: 'a4', createdAt: ago(5 * MIN), text: TEXTS[newest]!, streaming: true }]) })
        expect(dueFor(cut(t)), `${older}/${newest}`).toEqual(dueFor(t))
        expect(dueFor(pooled(t)), `${older}/${newest} pooled`).toEqual(dueFor(t))
      }
    }
  })

  it('handActions (hand-actions.ts), for an idle hand-started thread', () => {
    for (const { older, newest } of shapes) {
      const t = thread({ createdAt: ago(600 * MIN), updatedAt: ago(500 * MIN), runs: [{ ...run(1), requestedAt: ago(500 * MIN) }], messages: windowOf(TEXTS[older]!, TEXTS[newest]!).map((m) => ({ ...m, createdAt: new Date(Date.parse(m.createdAt) - 300 * MIN).toISOString() })) })
      const read = (x: ThreadFacts) => handActions({ threads: [x], problem: null }, emptyLedger(), new Map(), NOW, { prs: [], problem: null })
      expect(read(cut(t)), `${older}/${newest}`).toEqual(read(t))
      expect(read(pooled(t)), `${older}/${newest} pooled`).toEqual(read(t))
    }
  })

  it('derive (derive.ts:78 hasGoalLine, derive.ts:227 prNumbersMentioned), on the older messages alone', () => {
    for (const { older, newest } of shapes) {
      const t = thread({ messages: windowOf(TEXTS[older]!, TEXTS[newest]!) })
      expect(hasGoalLine(cut(t)), `${older}/${newest}`).toBe(hasGoalLine(t))
      expect(hasGoalLine(pooled(t)), `${older}/${newest} pooled`).toBe(hasGoalLine(t))
      expect([...prNumbersMentioned(pooled(t))].sort(), `${older}/${newest} pooled`).toEqual([...prNumbersMentioned(t)].sort())
      expect([...prNumbersMentioned(cut(t))].sort(), `${older}/${newest}`).toEqual([...prNumbersMentioned(t)].sort())
    }
  })

  it('derive (derive.ts), through the rows it builds', () => {
    for (const { older, newest } of shapes) {
      const t = thread({ goalLineSeen: undefined, messages: windowOf(TEXTS[older]!, TEXTS[newest]!) })
      const prs = [123, 456, 42, 99, 7, 7890123456].map((number) => ({
        key: `pr:o/r#${number}`, repo: 'o/r', number, title: 'x', url: '', state: 'open', draft: false, headRef: `story/${number}`, baseRef: 'develop', createdAt: '2026-11-09T00:00:00Z', updatedAt: '2026-11-09T00:00:00Z', closes: [], checks: { state: 'pending', failing: [], pending: [], total: 0 }, mergeable: 'mergeable', reviews: [], labels: [],
      }))
      const rowsOf = (x: ThreadFacts) => deriveRows(
        { github: { issues: story(), prs: prs as never, envs: [], problem: null }, t3: { threads: [x], problem: null }, ledger: emptyLedger(), policy: { repos: {} } },
        NOW,
      ).rows
      expect(rowsOf(cut(t)), `${older}/${newest}`).toEqual(rowsOf(t))
      expect(rowsOf(pooled(t)), `${older}/${newest} pooled`).toEqual(rowsOf(t))
    }
  })
})
