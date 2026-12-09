// docketship#2337 (reqts/thread-replay.md, story 3): the writers that fill the hub's event journal. Each test drives a real hub module (the delivery loop, the row action log, the story budget,
// the automation record writer) with a journal over a memory store, and reads the events back. No test reaches `gh`, T3 or a bridge.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentLinkThread } from '@docketship/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { createJournal, createNodeJournalFiles, type Journal } from '../../../packages/hub/src/journal.ts'
import { createJournalWriters, ruleInputsOf, type JournalWriters } from '../../../packages/hub/src/journal-writers.ts'
import { resendDelivery, startDelivery, type DeliveryDeps, type RecordBase } from '../../../packages/hub/src/automation-delivery.ts'
import { withActionLog } from '../../../packages/hub/src/row-action-log.ts'
import type { AutomationWriter } from '../../../packages/hub/src/row-thread-verbs.ts'
import { createStoryBudget } from '../../../src/budget/story-budget.ts'
import { MAX_SEND_ATTEMPTS } from '../../../src/core/automation.js'
import { RULE_NAMES, type AutomationAction, type AutomationRecord, type LedgerSnapshot, type SubjectKey, type ThreadFacts } from '../../../src/core/model.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { auth as rigAuth, keyOf as rigKeyOf, rig as hubRig, stopRigs, threadOf, verb } from '../../helpers/hub-rig.js'

const STORY: SubjectKey = 'story:o/r#1'
const THREAD = 'thread-1'
const T0 = Date.parse('2026-11-07T12:00:00.000Z')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function rig(over: { ledger?: LedgerSnapshot; threads?: ThreadFacts[]; ruleOfMessage?: (threadId: string, messageId: string) => string | undefined } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'journal-writers-'))
  dirs.push(dir)
  const clock = { at: T0 }
  const now = (): Date => new Date(clock.at)
  let n = 0
  const journal: Journal = createJournal({ store: createMemoryStateStore(), files: createNodeJournalFiles(dir), now, newId: () => `ev-${++n}` })
  const warnings: string[] = []
  const writers: JournalWriters = createJournalWriters({
    journal,
    now,
    warn: (m) => void warnings.push(m),
    subjectOf: (threadId) => (threadId === THREAD ? STORY : undefined),
    inputsOf: (threadId) => ruleInputsOf({ threads: over.threads ?? [], ledger: over.ledger ?? { launches: [], adopted: {}, snoozes: [], automation: [] } }, threadId),
    threadOfSubject: (subject) => (subject === STORY ? THREAD : undefined),
    ...(over.ruleOfMessage === undefined ? {} : { ruleOfMessage: over.ruleOfMessage }),
  })
  return { journal, writers, warnings, clock, now }
}

const recordOf = (rule: string, over: Partial<AutomationRecord> = {}): AutomationRecord => ({ threadId: THREAD, rule: rule as AutomationRecord['rule'], key: 'k1', value: null, at: '2026-11-07T12:00:00.000Z', ...over })

function innerWriter() {
  const written: Array<[string, AutomationRecord]> = []
  const marks: Array<[string, string]> = []
  const inner: AutomationWriter = { record: async (id, record) => void written.push([id, record]), mark: async (id, status) => void marks.push([id, status]) }
  return { inner, written, marks }
}

describe('automation decisions write a journal event (docketship#2337)', () => {
  it('writes one event with the facts the rule saw, its outcome and the record id as cause, and still writes the record', async () => {
    const thread = { threadId: THREAD, messages: [{ id: 'm1', role: 'assistant', createdAt: '2026-11-07T11:00:00.000Z', text: 'SECRET BODY', streaming: false, createdBy: null }], runs: [], pullRequests: [] } as unknown as ThreadFacts
    const { journal, writers } = rig({ threads: [thread] })
    const { inner, written } = innerWriter()
    await writers.automation(inner).record('cmd-1', recordOf('nudge', { status: 'pending', attempts: 1 }))
    expect(written.map(([id]) => id)).toEqual(['cmd-1'])
    const [event] = await journal.readThread(THREAD)
    expect(event).toMatchObject({ kind: 'rule.nudge', source: 'automation', threadId: THREAD, subject: STORY, causeId: 'cmd-1', outcome: 'pending' })
    expect(event?.inputs).toMatchObject({ digest: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(event?.output).toMatchObject({ key: 'k1' })
    expect(JSON.stringify(event)).not.toContain('SECRET BODY')
  })

  it('writes no second decision for the sent mark, a resend count or a drop of the same record', async () => {
    const { journal, writers } = rig()
    const { inner, marks } = innerWriter()
    const wrapped = writers.automation(inner)
    await wrapped.record('cmd-1', recordOf('nudge', { status: 'pending', attempts: 1 }))
    await wrapped.record('cmd-1', recordOf('nudge', { status: 'pending', attempts: 2 }))
    await wrapped.record('cmd-1', recordOf('nudge', { status: 'sent', attempts: 2 }))
    await wrapped.mark('cmd-1', 'sent')
    expect(marks).toEqual([['cmd-1', 'sent']])
    expect((await journal.readThread(THREAD)).map((e) => e.kind)).toEqual(['rule.nudge'])
  })

  it('a record written complete (a settle-row press) is one decision with outcome sent', async () => {
    const { journal, writers } = rig()
    await writers.automation(innerWriter().inner).record('cmd-2', recordOf('settle-row', { status: 'sent', key: null }))
    expect(await journal.readThread(THREAD)).toMatchObject([{ kind: 'rule.settle-row', outcome: 'sent' }])
  })

  it('a journal that rejects the event warns and the record is still written', async () => {
    const { writers, warnings } = rig()
    const { inner, written } = innerWriter()
    await writers.automation(inner).record('cmd-3', recordOf('nudge', { threadId: '' }))
    expect(written).toHaveLength(1)
    expect(warnings.join('\n')).toMatch(/journal/)
  })

  // The coverage list: a rule added to RULE_NAMES with no writer behind it fails here.
  it.each([...RULE_NAMES, 'heal:orphan-branch'])('rule %s writes a journal event named rule.<rule>', async (rule) => {
    const { journal, writers } = rig()
    await writers.automation(innerWriter().inner).record(`cmd-${rule}`, recordOf(rule, { status: 'pending', attempts: 1 }))
    const events = await journal.readThread(THREAD)
    expect(events.map((e) => e.kind)).toEqual([`rule.${rule}`])
    expect(events[0]?.subject).toBe(STORY)
  })

  it('serve.ts builds every automation record writer through the journaling helper', () => {
    const source = readFileSync(join(import.meta.dirname, '../../../packages/hub/src/serve.ts'), 'utf8')
    const uses = source.split('\n').filter((line) => line.includes('createAutomationWriter('))
    expect(uses).toHaveLength(1)
    expect(uses[0]).toMatch(/journaled|writers\.automation/)
  })
})

describe('ruleInputsOf (docketship#2337)', () => {
  const ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [{ threadId: THREAD, rule: 'nudge', key: 'm1', value: null, at: '2026-11-07T11:30:00.000Z', status: 'sent', attempts: 1 }] }
  const thread = (text: string): ThreadFacts => ({ threadId: THREAD, messages: [{ id: 'm1', role: 'assistant', createdAt: '2026-11-07T11:00:00.000Z', text, streaming: false, createdBy: null }], runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-11-07T10:00:00.000Z', runId: 'r1' }], pullRequests: [] }) as unknown as ThreadFacts

  it('gives the same digest for the same facts and holds no message text', () => {
    const a = ruleInputsOf({ threads: [thread('a')], ledger }, THREAD)
    const b = ruleInputsOf({ threads: [thread('b')], ledger }, THREAD)
    expect(a).toEqual(b)
    expect(JSON.stringify(a)).not.toMatch(/"text"/)
    expect(a.automation).toEqual([{ rule: 'nudge', key: 'm1', status: 'sent', attempts: 1 }])
  })

  it('changes the digest when a rule would see a new message', () => {
    const before = ruleInputsOf({ threads: [thread('a')], ledger }, THREAD)
    const moved = thread('a')
    moved.messages = [{ ...moved.messages[0]!, id: 'm2' }]
    expect(ruleInputsOf({ threads: [moved], ledger }, THREAD).digest).not.toBe(before.digest)
  })

  it('reports a thread the hub does not hold as unknown instead of throwing', () => {
    expect(ruleInputsOf({ threads: [], ledger }, 'ghost')).toMatchObject({ thread: null })
  })
})

describe('delivery attempts write a journal event (docketship#2337)', () => {
  const BASE: RecordBase = { threadId: THREAD, rule: 'settle-on-done', key: null, value: null }
  const ACTION: AutomationAction = { rule: 'settle-on-done', threadId: THREAD, subject: STORY }

  function delivery(r: ReturnType<typeof rig>) {
    const store = new Map<string, AutomationRecord>()
    const deps: DeliveryDeps = {
      holds: async () => true,
      now: r.now,
      put: async (id, record) => void store.set(id, record),
      mark: async (id, status, record) => void store.set(id, { ...record, status }),
      warn: () => undefined,
      journal: r.writers.delivery,
    }
    return { deps, store }
  }

  it('a first send that succeeds writes attempt 1, outcome sent, with the send duration', async () => {
    const r = rig()
    const { deps } = delivery(r)
    await startDelivery(deps, { effect: null, create: () => ({ id: 'cmd-1', record: BASE, payload: { action: ACTION } }), send: async () => (r.clock.at += 250, 'out') })
    expect(await r.journal.readThread(THREAD)).toMatchObject([{ kind: 'delivery.settle-on-done', source: 'delivery', causeId: 'cmd-1', subject: STORY, durationMs: 250, outcome: 'sent', inputs: { attempt: 1 } }])
  })

  it('a send that throws writes outcome failed with the error text, and a resend writes attempt 2', async () => {
    const r = rig()
    const { deps, store } = delivery(r)
    await startDelivery(deps, { effect: null, create: () => ({ id: 'cmd-1', record: BASE, payload: { action: ACTION } }), send: async () => { throw new Error('t3 down') } })
    r.clock.at += 60 * 60_000
    const record = { ...store.get('cmd-1')!, commandId: 'cmd-1' }
    await resendDelivery(deps, record, 'cmd-1', { send: async () => 'out', payload: () => ({ action: ACTION }) })
    const events = await r.journal.readThread(THREAD)
    expect(events.map((e) => [e.outcome, e.inputs.attempt, e.causeId])).toEqual([['failed', 1, 'cmd-1'], ['sent', 2, 'cmd-1']])
    expect(events[0]?.output).toMatchObject({ error: 't3 down' })
  })

  it('a record spent after the attempt limit writes outcome dropped', async () => {
    const r = rig()
    const { deps } = delivery(r)
    const spent: AutomationRecord = { ...BASE, at: '2026-11-07T10:00:00.000Z', status: 'pending', attempts: MAX_SEND_ATTEMPTS, commandId: 'cmd-9', payload: { action: ACTION } }
    await resendDelivery(deps, spent, 'cmd-9', { send: async () => 'out' })
    expect(await r.journal.readThread(THREAD)).toMatchObject([{ kind: 'delivery.settle-on-done', causeId: 'cmd-9', outcome: 'dropped' }])
  })

  it('a drop writes its reason into output.reason, and a send writes none (docketship#4254)', async () => {
    const r = rig()
    const { deps } = delivery(r)
    const spent: AutomationRecord = { ...BASE, at: '2026-11-07T10:00:00.000Z', status: 'pending', attempts: MAX_SEND_ATTEMPTS, commandId: 'cmd-9', payload: { action: ACTION } }
    await resendDelivery(deps, spent, 'cmd-9', { send: async () => 'out' })
    await startDelivery(deps, { effect: null, create: () => ({ id: 'cmd-1', record: BASE, payload: { action: ACTION } }), send: async () => 'out' })
    const events = await r.journal.readThread(THREAD)
    expect(events.map((e) => [e.outcome, e.output.reason])).toEqual([['dropped', 'spent'], ['sent', undefined]])
    expect(events[0]?.output).toEqual({ reason: 'spent', messageId: null })
  })

  it('a journal that throws does not fail the delivery', async () => {
    const r = rig()
    const { deps } = delivery(r)
    deps.journal = async () => { throw new Error('journal down') }
    const out = await startDelivery(deps, { effect: null, create: () => ({ id: 'cmd-1', record: BASE, payload: { action: ACTION } }), send: async () => 'out' })
    expect(out.outcome).toBe('sent')
  })
})

describe('row verbs and launches write a journal event (docketship#2337)', () => {
  const ROW = encodeURIComponent(STORY)
  const row = { presentation: { section: 'ready', label: 'Ready', actions: [{ op: 'start' }] } } as never

  function pressed(r: ReturnType<typeof rig>, op: string, verb: (d: unknown, p: unknown) => Promise<unknown>, data: Record<string, unknown> = {}) {
    const logged = withActionLog({ writes: { recordAttempt: async () => undefined } as never, get: async () => row, newId: () => 'req-1', journal: r.writers.verb }, op, verb as never)
    return logged(data, { recordId: ROW } as never)
  }

  it('an accepted launch writes launch.<op> on the thread it started, with its arguments and duration', async () => {
    const r = rig()
    await pressed(r, 'start', async () => (await new Promise((resolve) => setTimeout(resolve, 25)), { launch: { threadId: 'new-thread' } } as never), { model: 'm', autostart: true })
    const events = await r.journal.readThread('new-thread')
    expect(events[0]?.durationMs).toBeGreaterThanOrEqual(20)
    expect(events).toMatchObject([{ kind: 'launch.start', source: 'launch', subject: STORY, outcome: 'accepted', inputs: { requestId: 'req-1', actor: 'autostart', args: { model: 'm', autostart: true } }, output: { httpStatus: 202, resultThreadId: 'new-thread' } }])
  })

  it('a row verb writes verb.<op> on the row\'s thread; a refusal is outcome refused with its reason', async () => {
    const r = rig()
    await pressed(r, 'settle', async () => { throw Object.assign(new Error('not settleable'), { code: 409 }) }).catch(() => undefined)
    expect(await r.journal.readThread(THREAD)).toMatchObject([{ kind: 'verb.settle', source: 'verb', outcome: 'refused', output: { httpStatus: 409, reason: 'not settleable' } }])
  })

  it('a failed verb is outcome failed with its error, and the error still reaches the caller', async () => {
    const r = rig()
    await expect(pressed(r, 'close', async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(await r.journal.readThread(THREAD)).toMatchObject([{ kind: 'verb.close', outcome: 'failed', output: { httpStatus: 500, error: 'boom' } }])
  })

  it('a row with no thread writes under the subject key', async () => {
    const r = rig()
    const logged = withActionLog({ writes: { recordAttempt: async () => undefined } as never, get: async () => row, journal: r.writers.verb }, 'snooze', (async () => row) as never)
    await logged({}, { recordId: encodeURIComponent('story:o/r#77') } as never)
    expect(await r.journal.readThread('story:o/r#77')).toMatchObject([{ kind: 'verb.snooze', subject: 'story:o/r#77' }])
  })
})

describe('inbound T3 events write a journal event (docketship#2337)', () => {
  const thread = (over: Partial<AgentLinkThread> = {}): AgentLinkThread => ({
    threadId: THREAD, title: 't', projectId: null, createdAt: '2026-11-07T09:00:00.000Z', updatedAt: '2026-11-07T09:00:00.000Z', settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null,
    runs: [], messages: [], openUserInput: null, subagents: [], modelSelection: null, ...over,
  }) as AgentLinkThread
  const message = (id: string, role: 'user' | 'assistant', createdBy: string | null = null) => ({ id, role, createdAt: '2026-11-07T11:00:00.000Z', text: 'BODY TEXT', streaming: false, createdBy })
  const run = (ordinal: number, status: AgentLinkThread['runs'][number]['status']) => ({ status, ordinal, requestedAt: '2026-11-07T11:00:00.000Z', runId: `run-${ordinal}` })

  it('a message the held copy lacks writes t3.message with its id and role, never its text', async () => {
    const r = rig()
    await r.writers.inbound('beta', thread({ messages: [message('m1', 'user')] }), thread({ messages: [message('m1', 'user'), message('m2', 'assistant')] }))
    const events = await r.journal.readThread(THREAD)
    expect(events).toMatchObject([{ kind: 't3.message', source: 't3', subject: STORY, outcome: 'received', inputs: { machineId: 'beta' }, output: { messageId: 'm2', role: 'assistant' } }])
    expect(JSON.stringify(events)).not.toContain('BODY TEXT')
  })

  it('a run that starts writes t3.run.start and a run that finishes writes t3.run.end with its status', async () => {
    const r = rig()
    await r.writers.inbound('beta', thread({ runs: [run(1, 'completed')] }), thread({ runs: [run(1, 'completed'), run(2, 'running')] }))
    await r.writers.inbound('beta', thread({ runs: [run(1, 'completed'), run(2, 'running')] }), thread({ runs: [run(1, 'completed'), run(2, 'failed')] }))
    expect((await r.journal.readThread(THREAD)).map((e) => [e.kind, e.output.status, e.output.ordinal])).toEqual([['t3.run.start', 'running', 2], ['t3.run.end', 'failed', 2]])
  })

  it('a message docketship sent for a wake rule is t3.wake, with the rule that sent it', async () => {
    const r = rig({ ruleOfMessage: (_t, id) => (id === 'm9' ? 'wake' : undefined) })
    await r.writers.inbound('beta', thread(), thread({ messages: [message('m9', 'user', 'docketship')] }))
    expect(await r.journal.readThread(THREAD)).toMatchObject([{ kind: 't3.wake', output: { messageId: 'm9', rule: 'wake' } }])
  })

  it('a thread with no held copy and an identical report write nothing; a new thread from changes writes its messages', async () => {
    const r = rig()
    await r.writers.inbound('beta', thread({ messages: [message('m1', 'user')] }), thread({ messages: [message('m1', 'user')] }))
    expect(await r.journal.readThread(THREAD)).toEqual([])
    await r.writers.inbound('beta', undefined, thread({ messages: [message('m1', 'user')] }), { announce: true })
    expect((await r.journal.readThread(THREAD)).map((e) => e.kind)).toEqual(['t3.message'])
  })

  it('a thread whose subject is unknown is journaled under the thread id', async () => {
    const r = rig()
    await r.writers.inbound('beta', thread({ threadId: 'orphan' }), thread({ threadId: 'orphan', messages: [message('m1', 'user')] }))
    expect(await r.journal.readThread('orphan')).toMatchObject([{ subject: 'orphan' }])
  })
})

describe('budget events write a journal event (docketship#2337)', () => {
  it('launch, turn, grant and park each write one event through the story budget', async () => {
    const r = rig()
    const parked: string[] = []
    const budget = createStoryBudget({
      store: createMemoryStateStore(),
      limits: { launches: 1, turns: 1, hours: 100 },
      now: r.now,
      park: async (story) => void parked.push(story),
      holder: 'hub',
      warn: () => undefined,
      onEntry: r.writers.budget,
    })
    await budget.recordLaunch(STORY, THREAD)
    await budget.recordTurn(STORY)
    await budget.recordTurn(STORY)
    await budget.grant(STORY)
    expect(parked).toEqual([STORY])
    const events = await r.journal.readThread(THREAD)
    expect(events.map((e) => e.kind)).toEqual(['budget.launch', 'budget.turn', 'budget.park', 'budget.turn', 'budget.grant'])
    expect(events.find((e) => e.kind === 'budget.launch')).toMatchObject({ subject: STORY, source: 'budget', outcome: 'recorded', output: { threadId: THREAD } })
    expect(events.find((e) => e.kind === 'budget.park')).toMatchObject({ subject: STORY, threadId: THREAD, source: 'budget', outcome: 'parked', output: { limit: 'turns' } })
  })

  it('a story budget without the hook writes no event and a hook that throws does not fail the budget', async () => {
    const r = rig()
    const budget = createStoryBudget({ store: createMemoryStateStore(), now: r.now, park: async () => undefined, holder: 'hub', warn: () => undefined, onEntry: async () => { throw new Error('journal down') } })
    await expect(budget.recordLaunch(STORY, THREAD)).resolves.toBeUndefined()
  })
})

// STL-6: `docketship metrics paths` reads the hours of a story's runs from the journal's `budget.run-start` and `budget.run-end` events. The budget class is the hub's only writer of those entries (the bridge's automation runtime has no
// production caller), so this test runs a whole hub: its budget runner records a running story thread, and the entry reaches the journal through the `onEntry` hook `serve.ts` gives the runner's story budget.
describe('the hub\'s budget class journals a run it records (STL-6)', () => {
  afterEach(stopRigs)
  // The budget runner's loop period is 60 s, jittered to 48 s with `random: () => 0`; every other delay keeps its length, so only the passes of the loops with that period run quickly.
  const timers = { random: () => 0, schedule: (run: () => void, delayMs: number) => { const timer = setTimeout(run, delayMs === 48_000 ? 40 : delayMs); timer.unref(); return () => clearTimeout(timer) } }

  it('writes a budget.run-start event, subject the story and output the run\'s thread and ordinal, for a story thread the hub sees running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-budget-journal-'))
    dirs.push(dir)
    const r = await hubRig({ gh: { run: async () => ({ stdout: '', stderr: '' }) }, hubOver: { journalDir: join(dir, 'hub-journal'), automationOwner: { holds: async () => true }, hubStore: openHubStore({ path: ':memory:' }), incrementalDerive: true, timers } })
    const eventsOf = async (): Promise<Array<{ kind: string; subject: string; source: string; output: Record<string, unknown> }>> => ((await (await fetch(`${r.hub.url}/api/journal`, { headers: rigAuth })).json()) as { events: Array<{ kind: string; subject: string; source: string; output: Record<string, unknown> }> }).events
    let starts = (await eventsOf()).filter((event) => event.kind === 'budget.run-start')
    for (let attempt = 0; attempt < 150 && starts.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 40))
      starts = (await eventsOf()).filter((event) => event.kind === 'budget.run-start')
    }
    expect(starts).toEqual([expect.objectContaining({ subject: rigKeyOf(8), source: 'budget', output: { threadId: expect.stringMatching(/^dk\./), ordinal: 1 } })])
  })

  it('writes a budget.run-end event for the same run once the hub sees the thread stop running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-budget-journal-'))
    dirs.push(dir)
    const r = await hubRig({ gh: { run: async () => ({ stdout: '', stderr: '' }) }, hubOver: { journalDir: join(dir, 'hub-journal'), automationOwner: { holds: async () => true }, hubStore: openHubStore({ path: ':memory:' }), incrementalDerive: true, timers } })
    const eventsOf = async (kind: string): Promise<Array<{ kind: string; subject: string; output: Record<string, unknown> }>> => ((await (await fetch(`${r.hub.url}/api/journal`, { headers: rigAuth })).json()) as { events: Array<{ kind: string; subject: string; output: Record<string, unknown> }> }).events.filter((event) => event.kind === kind)
    const wait = async (kind: string): Promise<Array<{ kind: string; subject: string; output: Record<string, unknown> }>> => {
      let found = await eventsOf(kind)
      for (let attempt = 0; attempt < 150 && found.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 40))
        found = await eventsOf(kind)
      }
      return found
    }
    const [start] = await wait('budget.run-start')
    const running = threadOf(8, 'p-beta')
    const beta = r.machines.beta
    if (beta === undefined) throw new Error('the rig has no beta agent')
    beta.push([{ ...running, settledAt: '2026-11-06T11:59:45.000Z', runs: running.runs.map((run) => ({ ...run, status: 'completed' as const })) }])
    const ends = await wait('budget.run-end')
    expect(ends).toEqual([expect.objectContaining({ subject: rigKeyOf(8), output: start?.output })])
  })

  // STL-13: the message runner has its own story budget (serve.ts). The first send to a story whose budget is spent parks the story through that budget, and with no `onEntry` hook the park was never journaled.
  // Story 7 is launched through the hub's Start verb, so the ledger holds the launch the message runner needs before it sends; the thread the fake agent then reports ends its newest message with a `GOAL:` line,
  // so a `goal` send is due, and the 60 turns seeded after the press exceed the default limit of 50.
  it('writes a budget.park event when the message runner is the one that parks the story', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-message-budget-journal-'))
    dirs.push(dir)
    const store = createMemoryStateStore()
    const r = await hubRig({ store, commandKinds: ['launch'], gh: { run: async () => ({ stdout: '{"body":""}', stderr: '' }) }, hubOver: { journalDir: join(dir, 'hub-journal'), automationOwner: { holds: async () => true }, hubStore: openHubStore({ path: ':memory:' }), incrementalDerive: true, messageInputs: { wakeText: async () => 'wake', endingNudges: false } } })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    const beta = r.machines.beta
    const threadId = beta?.launches[0]?.threadId
    if (beta === undefined || threadId === undefined) throw new Error('the Start verb sent no launch')
    // The Start press opens a new budget window; the turns that spend it go in after the press and before the thread appears.
    for (let i = 0; i < 60; i += 1) await store.append(`story-budget:${rigKeyOf(7).toLowerCase()}`, { kind: 'turn', at: '2026-11-06T11:59:00.000Z' })
    beta.push([threadOf(8, 'p-beta'), threadOf(7, 'p-beta', { threadId, runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-11-06T11:58:30.000Z', runId: 'run-7' }] })])
    const eventsOf = async (): Promise<Array<{ kind: string; subject: string; source: string; outcome: string; output: Record<string, unknown> }>> => ((await (await fetch(`${r.hub.url}/api/journal`, { headers: rigAuth })).json()) as { events: Array<{ kind: string; subject: string; source: string; outcome: string; output: Record<string, unknown> }> }).events
    let parks = (await eventsOf()).filter((event) => event.kind === 'budget.park')
    for (let attempt = 0; attempt < 200 && parks.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 40))
      parks = (await eventsOf()).filter((event) => event.kind === 'budget.park')
    }
    expect(parks).toEqual([expect.objectContaining({ subject: rigKeyOf(7), source: 'budget', outcome: 'parked', output: expect.objectContaining({ limit: 'turns' }) })])
  })
})
