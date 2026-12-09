import { auth, issue, keyOf, OPUS, REPO, rig, type Rig, rig as hubRig, stopRigs, threadOf, verb } from '../../helpers/hub-rig.js'
import { afterEach, describe, expect, it } from 'vitest'

afterEach(stopRigs)

// ===== row-thread-text.test.ts =====
{
// James, 2026-11-12: a card whose row offers "thread on this" takes typed text, so James can tell a new thread what to do (for example "rebase, fix the checks, then merge").
// `POST /api/rows/{id}:thread-on-this` with `text` starts the thread with the text in its first message; without text it starts as before.

describe('rows/{id}:thread-on-this with text', () => {
  it('starts one thread whose first message holds the typed text', async () => {
    const r = await rig({ issues: [issue(7)] })
    const res = await verb(r, 7, 'thread-on-this', { text: 'Rebase on develop, fix the failing checks, then take it to merge.' })
    expect(res.status).toBe(200)
    const launches = r.machines.beta?.launches ?? []
    expect(launches).toHaveLength(1)
    expect(launches[0]?.brief).toContain('Rebase on develop, fix the failing checks, then take it to merge.')
  })

  it('starts the thread without text as before, and answers 400 for blank text', async () => {
    const r = await rig({ issues: [issue(7), issue(8)] })
    expect((await verb(r, 7, 'thread-on-this', {})).status).toBe(200)
    expect(r.machines.beta?.launches).toHaveLength(1)
    expect((await verb(r, 8, 'thread-on-this', { text: '   ' })).status).toBe(400)
    expect(r.machines.beta?.launches).toHaveLength(1)
  })
})
}

// ===== row-thread-holder-machine.test.ts =====
{
// Ported from synced-bridges.test.ts (docketship#1343, #2273): a Stop and a Reply reach the machine that holds the row's thread, whichever machine the press came through.
// On the hub the agent link replaces the bridge's T3 environments: the thread store names the holding machine, and a machine whose agent is gone answers 503 naming it.

const THREAD = threadOf(8, 'p-alpha')
const commandsOf = (inbox: Array<{ kind: string }>): string[] => inbox.filter((m) => ['message', 'interrupt'].includes(m.kind)).map((m) => m.kind)
const rig = () => hubRig({
  issues: [issue(8, { createdAt: '2026-11-05T08:00:00Z' })], epic: false,
  machines: [{ id: 'beta', environmentId: 'env-beta', threads: [] }, { id: 'alpha', environmentId: 'env-alpha', threads: [THREAD] }],
})

describe('thread verbs on a row whose thread runs on another machine (#2273)', () => {
  it('sends a Stop and a Reply only to the machine that holds the thread, in press order', async () => {
    const r = await rig()
    expect((await verb(r, 8, 'stop')).status).toBe(200)
    expect((await verb(r, 8, 'reply', { text: 'go on' })).status).toBe(200)
    expect(commandsOf(r.machines.alpha?.inbox ?? [])).toEqual(['interrupt', 'message'])
    expect(r.machines.alpha?.inbox.find((m) => m.kind === 'message')).toMatchObject({ threadId: THREAD.threadId, text: 'go on' })
    expect(commandsOf(r.machines.beta?.inbox ?? [])).toEqual([])
  })

  it('refuses a Stop with an error status and sends nothing to the other machine when the holder is not connected', async () => {
    const r = await rig()
    r.machines.alpha?.disconnect()
    await new Promise((resolve) => setTimeout(resolve, 150))
    const res = await verb(r, 8, 'stop')
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.status).not.toBe(404)
    expect(commandsOf(r.machines.beta?.inbox ?? [])).toEqual([])
  })
})
}

// ===== row-thread-two-agents.test.ts =====
{
// #764, #713, #968, ported from the bridge's remote-thread tests: a thread verb on `rows/{id}` reaches the agent of the machine that holds the row's thread, and no other agent.
// The rig is tests/helpers/hub-rig.ts: story 8 runs on beta, story 12 on venus.

const BETA_THREAD = threadOf(8, 'p-beta')
const VENUS_THREAD = threadOf(12, 'p-venus')
const start = (): Promise<Rig> => rig({ issues: [issue(8), issue(12)], betaThreads: [BETA_THREAD], venusThreads: [VENUS_THREAD] })
/** The commands each agent received, as `<machine> <kind> <threadId>`. */
const commandsOf = (r: Rig): string[] =>
  Object.values(r.machines).flatMap((m) => m.inbox.filter((c) => ['message', 'settle', 'interrupt'].includes(c.kind)).map((c) => `${m.id} ${c.kind} ${c.threadId}`))

describe('thread verbs on a hub with two agents', () => {
  it('sends Reply and Settle on a thread to the machine that holds it, and the same on the other machine\'s thread to that machine', async () => {
    const r = await start()
    expect((await verb(r, 8, 'reply', { text: 'go on' })).status).toBe(200)
    expect((await verb(r, 8, 'settle')).status).toBe(200)
    expect((await verb(r, 12, 'reply', { text: 'go on' })).status).toBe(200)
    expect((await verb(r, 12, 'settle')).status).toBe(200)
    expect(commandsOf(r)).toEqual([
      `beta message ${BETA_THREAD.threadId}`,
      `beta settle ${BETA_THREAD.threadId}`,
      `venus message ${VENUS_THREAD.threadId}`,
      `venus settle ${VENUS_THREAD.threadId}`,
    ])
  })

  it('sends Stop on a running thread to its own machine only', async () => {
    const r = await start()
    expect((await verb(r, 8, 'stop')).status).toBe(200)
    expect(commandsOf(r)).toEqual([`beta interrupt ${BETA_THREAD.threadId}`])
    expect((await verb(r, 12, 'stop')).status).toBe(200)
    expect(commandsOf(r)).toEqual([`beta interrupt ${BETA_THREAD.threadId}`, `venus interrupt ${VENUS_THREAD.threadId}`])
  })

  it('lists reply and stop on a running row, names its machine on it, and sends each press to that machine', async () => {
    const r = await start()
    const row = (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(12))}`, { headers: auth })).json()) as { threadMachine: string | null; presentation: { actions: Array<{ op: string }> } }
    expect(row.threadMachine).toBe('venus')
    expect(row.presentation.actions.map((a) => a.op)).toEqual(expect.arrayContaining(['reply', 'stop']))
    expect((await verb(r, 12, 'reply', { text: 'ping' })).status).toBe(200)
    expect((await verb(r, 12, 'stop')).status).toBe(200)
    expect(commandsOf(r)).toEqual([`venus message ${VENUS_THREAD.threadId}`, `venus interrupt ${VENUS_THREAD.threadId}`])
  })
})
}

// ===== row-answer-pending.test.ts =====
{
// docketship#2685: a reply (and an answer-with-text, which sends through the same `link.command`) to a thread that holds an open question goes to the agent as `answer` (T3 responds to the question). A `message` would
// queue behind the question and the thread would never see it. An agent that does not name `answer` in its hello gets today's `message`.

const ASKED = { text: 'Which backoff?', askedAt: '2026-11-06T11:59:00.000Z' }
const start = (commandKinds: string[] | undefined, openUserInput: typeof ASKED | null): Promise<Rig> =>
  rig({ betaThreads: [threadOf(8, 'p-beta', { openUserInput })], ...(commandKinds === undefined ? {} : { commandKinds }) })
const sent = (r: Rig, kind: string) => r.machines.beta?.inbox.filter((m) => m.kind === kind) ?? []

describe('a reply to a thread with an open question', () => {
  it('sends `answer` with the text when the agent serves it, and no message', async () => {
    const r = await start(['answer'], ASKED)
    const res = await verb(r, 8, 'reply', { text: 'Use jitter.' })
    expect(res.status).toBe(200)
    expect(sent(r, 'answer')).toMatchObject([{ kind: 'answer', threadId: threadOf(8, 'p-beta').threadId, text: 'Use jitter.' }])
    expect(sent(r, 'message')).toEqual([])
  })

  it('sends `message` when the agent does not serve `answer`', async () => {
    const r = await start(undefined, ASKED)
    expect((await verb(r, 8, 'reply', { text: 'Use jitter.' })).status).toBe(200)
    expect(sent(r, 'answer')).toEqual([])
    expect(sent(r, 'message')).toMatchObject([{ text: 'Use jitter.' }])
  })

  it('sends `message` when the thread holds no open question', async () => {
    const r = await start(['answer'], null)
    expect((await verb(r, 8, 'reply', { text: 'Use jitter.' })).status).toBe(200)
    expect(sent(r, 'answer')).toEqual([])
    expect(sent(r, 'message')).toMatchObject([{ text: 'Use jitter.' }])
  })
})
}

// ===== row-answer-text.test.ts =====
{
// PICKER-34, ported from the bridge's `answer-with-text` action tests: `POST /api/rows/{id}:answer-with-text` sends James's typed answer to the story's live thread as its next
// message, or starts an Answer thread whose first message holds the text when no live thread is bound. The rig is tests/helpers/hub-launch-rig.ts (a hub plus two fake agents).

const withQuestion = (number: number) => {
  const base = issue(number)
  return { ...base, body: `${base.body}\n## Questions for James\n- Which backoff?\n` }
}
// Story 7 asks and has no thread; story 8 asks and its thread is running; story 9 asks and its thread is settled; story 10 asks nothing.
const SETTLED_9 = threadOf(9, 'p-beta', { settledAt: '2026-11-06T11:59:00.000Z', runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-11-06T11:58:30.000Z', runId: 'run-9' }] })
const start = (options: Parameters<typeof rig>[0] = {}): Promise<Rig> => rig({ issues: [withQuestion(7), withQuestion(8), withQuestion(9), issue(10)], betaThreads: [threadOf(8, 'p-beta'), SETTLED_9], ...options })
const messages = (r: Rig) => r.machines.beta?.inbox.filter((m) => m.kind === 'message') ?? []

describe('rows/{id}:answer-with-text', () => {
  it.each([
    ['no thread is bound', 7],
    ['the bound thread is settled', 9],
  ])('launches one Answer thread whose first message holds the typed text and sends no message when %s', async (_name, story) => {
    const r = await start()
    const res = await verb(r, story, 'answer-with-text', { text: 'Use jittered backoff.' })
    expect(res.status).toBe(200)
    expect(messages(r)).toEqual([])
    const launches = r.machines.beta?.launches ?? []
    expect(launches).toHaveLength(1)
    expect(launches[0]?.brief).toContain('Use jittered backoff.')
    expect(launches[0]?.worktree?.branch).toMatch(/^answer\//)
    expect(launches[0]?.launch).toEqual({ subjectKey: keyOf(story), kind: 'answer' })
  })

  it('launches the Answer thread with the modelSelection and runtimeMode in the body', async () => {
    const r = await start()
    const res = await verb(r, 7, 'answer-with-text', { text: 'Use jittered backoff.', modelSelection: OPUS, runtimeMode: 'approval-required' })
    expect(res.status).toBe(200)
    const [sent] = r.machines.beta?.launches ?? []
    expect(sent?.modelSelection).toMatchObject({ instanceId: OPUS.instanceId, model: OPUS.model })
    expect(sent).toMatchObject({ runtimeMode: 'approval-required' })
  })

  it('launches the configured default model when the body carries no model', async () => {
    const r = await start()
    expect((await verb(r, 7, 'answer-with-text', { text: 'Use jittered backoff.' })).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
  })

  it('answers 400 and launches nothing for a model the provider catalog lacks', async () => {
    const r = await start()
    const res = await verb(r, 7, 'answer-with-text', { text: 'hello', modelSelection: { instanceId: 'claudeAgent', model: 'claude-nope-1' } })
    expect(res.status).toBe(400)
    expect(r.machines.beta?.launches).toEqual([])
    expect(messages(r)).toEqual([])
  })

  it('answers 400 for an unknown runtimeMode and launches nothing', async () => {
    const r = await start()
    expect((await verb(r, 7, 'answer-with-text', { text: 'hello', runtimeMode: 'yolo' })).status).toBe(400)
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('answers 409 and sends nothing for a row that is not an answer row, even with a live thread', async () => {
    const r = await start({ betaThreads: [threadOf(8, 'p-beta'), threadOf(10, 'p-beta')] })
    expect((await verb(r, 10, 'answer-with-text', { text: 'hello' })).status).toBe(409)
    expect(messages(r)).toEqual([])
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('answers 400 for blank text and 404 for an unknown row, sending nothing', async () => {
    const r = await start()
    expect((await verb(r, 8, 'answer-with-text', { text: '   ' })).status).toBe(400)
    const unknown = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(`story:${REPO}#404`)}:answer-with-text`, { method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hello' }) })
    expect(unknown.status).toBe(404)
    expect(messages(r)).toEqual([])
    expect(r.machines.beta?.launches).toEqual([])
  })
})
}
