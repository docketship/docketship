import { describe, expect, it } from 'vitest'
import { due } from '../../../src/core/automation.js'
import { DEFAULT_BUDGETS, type AutomationRecord, type IssueFacts, type MessageFacts, type RunFacts, type SubjectKey, type ThreadFacts } from '../../../src/core/model.js'
import { FULL_PROFILE, BARE_PROFILE, type ProviderProfile } from '../../../src/core/provider-profile.js'
import { issueFacts } from '../../helpers/core-row-source.js'

// docketship#1076: the budget, the ask gate and the stop cap run in the bridge for a thread whose provider has no hooks.
const NOW = new Date('2026-10-29T12:00:00.000Z')
const MIN = 60_000
const STORY: SubjectKey = 'story:o/r#1'
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString()

let seq = 0
const msg = (over: Partial<MessageFacts> = {}): MessageFacts => ({ id: `m${++seq}`, role: 'assistant', createdAt: ago(MIN), text: 'working', streaming: false, createdBy: null, ...over })
const run = (ordinal: number, status: RunFacts['status'] = 'completed'): RunFacts => ({ status, ordinal, requestedAt: ago((100 - ordinal) * MIN), runId: null })
const thread = (over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  threadId: `t${++seq}`, createdAt: ago(300 * MIN), updatedAt: ago(MIN), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null,
  relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [run(1)], messages: [msg()], openUserInput: null, subagents: [], ...over,
})
const sent = (threadId: string, rule: AutomationRecord['rule'], at = ago(5 * MIN)): AutomationRecord => ({ threadId, rule, key: null, value: null, at, status: 'sent', messageId: `bridge-${++seq}` })
const parked = (status: 'blocked' | 'needs-input'): IssueFacts => issueFacts('o/r', 1, { marker: { status, rawStatus: status, reason: 'x', until: null, confirmedAt: null } })

function guard(t: ThreadFacts, profile: ProviderProfile, over: { issues?: IssueFacts[]; automation?: AutomationRecord[]; storyTurns?: { turns: number; budget: number } | null } = {}) {
  return due({
    rows: [],
    bound: new Map([[STORY, [t]]]),
    allThreads: new Map([[t.threadId, t]]),
    launches: [],
    automation: over.automation ?? [],
    prs: [],
    issues: over.issues ?? [issueFacts('o/r', 1)],
    budgets: DEFAULT_BUDGETS,
    storyTurns: new Map(over.storyTurns == null ? [] : [[STORY, over.storyTurns]]),
    providers: new Map([[t.threadId, profile]]),
    now: NOW,
  }).filter((a) => a.rule === 'settle-guard' || a.rule === 'guard-ask')
}

describe('turn budget for a thread whose provider has no hooks', () => {
  it("settles a thread once the story's shared-store turn count reaches the story's turn budget, and names both", () => {
    const t = thread()
    expect(guard(t, BARE_PROFILE, { storyTurns: { turns: 5, budget: 5 } })).toEqual([
      { rule: 'settle-guard', threadId: t.threadId, subject: STORY, guard: 'budget', reason: 'turn budget 5 reached after 5 turns' },
    ])
  })
  it("counts the story's turns in the shared store, not this thread's own runs", () => {
    const many = Array.from({ length: 60 }, (_, i) => run(i + 1))
    expect(guard(thread({ runs: many }), BARE_PROFILE, { storyTurns: { turns: 3, budget: 50 } })).toEqual([])
  })
  it('does nothing below the budget, with no count read for the story, once a settle is recorded, or on a settled thread', () => {
    expect(guard(thread(), BARE_PROFILE, { storyTurns: { turns: 4, budget: 5 } })).toEqual([])
    expect(guard(thread(), BARE_PROFILE, { storyTurns: null })).toEqual([])
    const over = thread()
    expect(guard(over, BARE_PROFILE, { storyTurns: { turns: 6, budget: 5 }, automation: [sent(over.threadId, 'settle-guard')] })).toEqual([])
    expect(guard(thread({ settledAt: ago(MIN) }), BARE_PROFILE, { storyTurns: { turns: 6, budget: 5 } })).toEqual([])
  })
  it('leaves a thread whose provider has hooks to its own Stop hook', () => {
    expect(guard(thread(), FULL_PROFILE, { storyTurns: { turns: 6, budget: 5 } })).toEqual([])
  })
  it('a thread with no provider on record is left alone', () => {
    const t = thread()
    const actions = due({ rows: [], bound: new Map([[STORY, [t]]]), allThreads: new Map([[t.threadId, t]]), launches: [], automation: [], prs: [], issues: [issueFacts('o/r', 1)], budgets: DEFAULT_BUDGETS, storyTurns: new Map([[STORY, { turns: 6, budget: 5 }]]), now: NOW })
    expect(actions.filter((a) => a.rule === 'settle-guard')).toEqual([])
  })
})

describe('stop cap for a thread whose provider has no hooks', () => {
  it('settles an idle thread on a parked story once the bridge has re-prompted it twice', () => {
    for (const status of ['blocked', 'needs-input'] as const) {
      const t = thread({ messages: [msg({ role: 'user', createdAt: ago(60 * MIN) }), msg()] })
      const automation = [sent(t.threadId, 'nudge', ago(20 * MIN)), sent(t.threadId, 'wake', ago(10 * MIN))]
      expect(guard(t, BARE_PROFILE, { issues: [parked(status)], automation })).toEqual([
        { rule: 'settle-guard', threadId: t.threadId, subject: STORY, guard: 'stop-cap', reason: `story is ${status} and the bridge re-prompted the thread 2 times` },
      ])
    }
  })
  it('does nothing below the cap, for an active story, or while a run is live', () => {
    const t = thread()
    expect(guard(t, BARE_PROFILE, { issues: [parked('blocked')], automation: [sent(t.threadId, 'nudge')] })).toEqual([])
    const active = thread()
    expect(guard(active, BARE_PROFILE, { automation: [sent(active.threadId, 'nudge'), sent(active.threadId, 'wake')] })).toEqual([])
    const live = thread({ runs: [run(1, 'running')] })
    expect(guard(live, BARE_PROFILE, { issues: [parked('blocked')], automation: [sent(live.threadId, 'nudge'), sent(live.threadId, 'wake')] })).toEqual([])
  })
  it('a human reply resets the count', () => {
    const t = thread({ messages: [msg({ role: 'user', createdAt: ago(2 * MIN) }), msg({ createdAt: ago(MIN) })] })
    const automation = [sent(t.threadId, 'nudge', ago(20 * MIN)), sent(t.threadId, 'wake', ago(10 * MIN))]
    expect(guard(t, BARE_PROFILE, { issues: [parked('blocked')], automation })).toEqual([])
  })
})

describe('ask gate for a thread whose provider has no PreToolUse hook', () => {
  const asking = (text: string): ThreadFacts => thread({ openUserInput: text })
  const SHORT = 'Should Claude proceed?'
  const ENOUGH = `Which of the two parsers should the template loader use, given that the spec at claude-conductor (retired) template-loader.md names both and the tests at tests/unit/loader.test.ts pass with either? Claude recommends the streaming parser because it reads one file at a time and the repo has no large templates today. ${'More context. '.repeat(10)}`

  it('denies a question the gate would deny and sends the rule and reason as the thread next turn', () => {
    const t = asking(SHORT)
    const [action] = guard(t, { ...BARE_PROFILE, askTool: true })
    expect(action).toMatchObject({ rule: 'guard-ask', threadId: t.threadId, subject: STORY })
    expect(action && 'text' in action ? action.text : '').toContain('ask-gate rule a')
  })
  it('allows a question that passes the gate', () => {
    expect(guard(asking(ENOUGH), { ...BARE_PROFILE, askTool: true })).toEqual([])
  })
  it('allows the same question after the gate denied it twice, as the hook does', () => {
    const t = asking(SHORT)
    const automation = [sent(t.threadId, 'guard-ask'), sent(t.threadId, 'guard-ask')]
    expect(guard(t, { ...BARE_PROFILE, askTool: true }, { automation })).toEqual([])
  })
  it('leaves a thread with a Claude profile to its own hook', () => {
    expect(guard(asking(SHORT), FULL_PROFILE)).toEqual([])
  })
})
