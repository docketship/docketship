// docketship#2700 (reqts/answer-pass.md): a story thread's open question goes to an answer pass before it reaches James's needs-you section.
// The hub runs over fake agents on the real WebSocket link; the model and `gh` are injected, so no test calls a model or GitHub.
import { issueUpdatedAt } from '../../helpers/fakes/concurrent-issue.js'
import { afterEach, describe, expect, it } from 'vitest'
import { stopRigs, rig, threadOf, keyOf, auth, REPO, type Rig, type AgentThread } from '../../helpers/hub-rig.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.ts'
import { threadIdFor } from '../../../src/launch/ids.ts'
import { HUB_ANSWER_MARKS } from '@docketship/contracts'
import type { AnswerContext, AnswerDecision } from '../../../src/core/answer-pass.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

afterEach(stopRigs)

const STORY = 8
const ID = threadIdFor(keyOf(STORY), '00000000-0000-4000-8000-000000000008')
const QUESTION = 'Which backoff should the retry use, 1 s or 2 s?'
const asked = (text: string): Partial<AgentThread> => ({ threadId: ID, openUserInput: { text, askedAt: '2026-11-06T11:59:40.000Z' } })
const quiet = (): AgentThread => threadOf(STORY, 'p-beta', { threadId: ID })

interface Gh { calls: string[][]; body: string; state: 'open' | 'closed'; failPatch: boolean; reads: number; afterRead?: (read: number, gh: Gh) => void; run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> }
const fakeGh = (): Gh => {
  const gh: Gh = {
    calls: [], reads: 0, state: 'open', body: '## Done when\n- test: it works\n\n## Won\'t\n- Anything else.\n', failPatch: false,
    async run(args) {
      gh.calls.push([...args])
      if (args[0] === 'pr') return { stdout: JSON.stringify([{ number: 99, title: 'fix: the retry backoff is 2 s', state: 'OPEN', headRefName: 'story/8-x' }]), stderr: '' }
      if (args.includes('PATCH')) {
        if (gh.failPatch) throw new Error('HTTP 502')
        const field = args.find((a) => a.startsWith('body='))
        if (field !== undefined) gh.body = field.slice('body='.length)
        return { stdout: '{}', stderr: '' }
      }
      gh.reads += 1
      const answer = { stdout: JSON.stringify({ number: STORY, state: gh.state, body: gh.body, labels: [{ name: 'story' }], updated_at: issueUpdatedAt(gh.body, gh.state) }), stderr: '' }
      gh.afterRead?.(gh.reads, gh)
      return answer
    },
  }
  return gh
}
const patches = (gh: Gh): string[][] => gh.calls.filter((c) => c.includes('PATCH'))

interface Probe { seen: AnswerContext[]; release: () => void }
const answerer = (decide: (ctx: AnswerContext) => AnswerDecision | Promise<AnswerDecision>): { fn: (ctx: AnswerContext) => Promise<AnswerDecision>; probe: Probe } => {
  const probe: Probe = { seen: [], release: () => undefined }
  return { probe, fn: async (ctx) => { probe.seen.push(ctx); return decide(ctx) } }
}

const start = async (fn: ((ctx: AnswerContext) => Promise<AnswerDecision>) | undefined, gh: Gh = fakeGh(), policy?: Record<string, unknown>): Promise<Rig> =>
  rig({ commandKinds: ['answer'], gh, betaThreads: [quiet()], ...(policy === undefined ? {} : { policy }), ...(fn === undefined ? {} : { hubOver: { answerPass: { answerer: fn } } }) })
const sentTo = (r: Rig, kind: string) => r.machines.beta?.inbox.filter((m) => m.kind === kind) ?? []
const ask = (r: Rig, text: string): void => r.machines.beta!.push([{ ...quiet(), ...asked(text) }])
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check: () => boolean | Promise<boolean>): Promise<void> => { for (let i = 0; i < 200 && !(await check()); i += 1) await sleep(20) }
const section = async (r: Rig): Promise<string> => ((await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(STORY))}`, { headers: auth })).json()) as { presentation: { section: string } }).presentation.section

describe('a story thread opens a question', () => {
  it('leaves a question on a closed story to question-on-closed-story: no model call and no reply (docketship#2714)', async () => {
    const gh = fakeGh()
    gh.state = 'closed'
    const { fn, probe } = answerer(async () => ({ kind: 'answer', text: 'Use 2 s.', rejected: '1 s' }))
    const r = await start(fn, gh)
    ask(r, QUESTION)
    await sleep(200)
    expect(probe.seen).toEqual([])
    expect(sentTo(r, 'answer')).toEqual([])
    expect(patches(gh)).toEqual([])
  })

  it('without the pass, the row reads needs-you', async () => {
    const r = await start(undefined)
    ask(r, QUESTION)
    await until(async () => (await section(r)) === 'needs-you')
    expect(await section(r)).toBe('needs-you')
  })

  it('starts one pass, sends its answer to the thread, and keeps the row out of needs-you', async () => {
    const gate = { release: () => undefined as void }
    const held = new Promise<void>((resolve) => { gate.release = resolve })
    const { fn, probe } = answerer(async () => { await held; return { kind: 'answer', text: 'Use 2 s.', rejected: '1 s: the retry already waits 1 s before the first try.' } })
    const gh = fakeGh()
    const r = await start(fn, gh)
    ask(r, QUESTION)
    await until(() => probe.seen.length === 1)
    // While the pass runs, the question is masked: the row reads as the running thread it is.
    expect(await section(r)).not.toBe('needs-you')
    gate.release()
    await until(() => sentTo(r, 'answer').length === 1)
    expect(sentTo(r, 'answer')).toMatchObject([{ threadId: ID, text: expect.stringContaining('Use 2 s.') }])
    expect(sentTo(r, 'message')).toEqual([])
    // The same question reported again starts no second pass.
    ask(r, QUESTION)
    await sleep(150)
    expect(probe.seen).toHaveLength(1)
    expect(sentTo(r, 'answer')).toHaveLength(1)
    // The pass read the issue and the story's PRs.
    expect(probe.seen[0]).toMatchObject({ question: QUESTION, repo: REPO, story: STORY, prs: [{ number: 99 }] })
    expect(probe.seen[0]?.issueBody).toContain('## Done when')
  })

  it('writes the answer and the rejected alternative under ## Guesses before it replies', async () => {
    const { fn } = answerer(() => ({ kind: 'answer', text: 'Use 2 s.', rejected: '1 s: the retry already waits 1 s.' }))
    const gh = fakeGh()
    const r = await start(fn, gh)
    ask(r, QUESTION)
    await until(() => sentTo(r, 'answer').length === 1)
    expect(patches(gh)).toHaveLength(1)
    expect(gh.body).toContain('## Guesses')
    expect(gh.body).toContain(QUESTION)
    expect(gh.body).toContain('Use 2 s.')
    expect(gh.body).toContain('1 s: the retry already waits 1 s.')
    // The rest of the issue stays.
    expect(gh.body).toContain('## Done when\n- test: it works')
    // docketship#315: the agent tells this answer from the owner's by the note it carries.
    expect(HUB_ANSWER_MARKS.some((mark) => String((sentTo(r, 'answer')[0] as { text?: string }).text).includes(mark))).toBe(true)
  })

  it('keeps a correction made to the story after the model call, and still writes the ## Guesses entry (docketship#432)', async () => {
    const { fn } = answerer(() => ({ kind: 'answer', text: 'Use 2 s.', rejected: '1 s: the retry already waits 1 s.' }))
    const gh = fakeGh()
    gh.body = '## Done when\n- test: it works\n\nWrong sentence.\n\n## Won\'t\n- Anything else.\n'
    // Read 1 is the pass's own read before the model call; read 2 is the read the write starts from. The correction lands right after it.
    gh.afterRead = (read, held) => { if (read === 2) held.body = held.body.replace('Wrong sentence.', 'Right sentence.') }
    const r = await start(fn, gh)
    ask(r, QUESTION)
    await until(() => sentTo(r, 'answer').length === 1)
    expect(gh.body).toContain('Right sentence.')
    expect(gh.body).not.toContain('Wrong sentence.')
    expect(gh.body).toContain('## Guesses')
    expect(gh.body).toContain('Use 2 s.')
  })

  it('keeps an owner-only question in needs-you and never starts the pass', async () => {
    const { fn, probe } = answerer(() => ({ kind: 'answer', text: 'Yes.', rejected: 'No' }))
    const gh = fakeGh()
    const r = await start(fn, gh)
    ask(r, 'Should Claude rotate the GITHUB_TOKEN secret on beta now?')
    await until(async () => (await section(r)) === 'needs-you')
    await sleep(150)
    expect(await section(r)).toBe('needs-you')
    expect(probe.seen).toEqual([])
    expect(sentTo(r, 'answer')).toEqual([])
    expect(patches(gh)).toEqual([])
  })

  // reqts/answer-pass-reads-tag.md: prediction#764. The thread tagged the question `architecture`; the text alone matches no pattern.
  it.each([
    ['a leading class tag', 'Architecture. Create a key pair, a firewall rule and an IAM role in the dev AWS account. Yes, create them?'],
    ['an Owner-only line below the ask', 'Create a key pair, a firewall rule and an IAM role in the dev AWS account. Yes, create them?\nOwner-only: architecture'],
  ])('keeps a question the thread tagged with an owner-only class in needs-you, with %s', async (_shape, text) => {
    const { fn, probe } = answerer(() => ({ kind: 'answer', text: 'Yes, create them.', rejected: 'No' }))
    const gh = fakeGh()
    const r = await start(fn, gh)
    ask(r, text)
    await until(async () => (await section(r)) === 'needs-you')
    await sleep(150)
    expect(await section(r)).toBe('needs-you')
    expect(probe.seen).toEqual([])
    expect(sentTo(r, 'answer')).toEqual([])
    expect(patches(gh)).toEqual([])
  })

  it('reads the owner-only list from the repo policy', async () => {
    const { fn, probe } = answerer(() => ({ kind: 'answer', text: 'Yes.', rejected: 'No' }))
    const r = await start(fn, fakeGh(), { [REPO]: { ...DEFAULT_REPO_POLICY, answerOwnerOnly: ['retry'] } })
    ask(r, QUESTION)
    await until(async () => (await section(r)) === 'needs-you')
    await sleep(150)
    expect(probe.seen).toEqual([])
    expect(sentTo(r, 'answer')).toEqual([])
  })

  it('asks again about a question it left with the owner when the repo owner-only list changes, and answers it once (reqts/owner-only-rule-version.md)', async () => {
    const { fn, probe } = answerer(() => ({ kind: 'answer', text: 'Use 2 s.', rejected: '1 s' }))
    const gh = fakeGh()
    const policy: Record<string, unknown> = { [REPO]: { ...DEFAULT_REPO_POLICY, answerOwnerOnly: ['retry'] } }
    const r = await start(fn, gh, policy)
    ask(r, QUESTION)
    await until(async () => (await section(r)) === 'needs-you')
    await sleep(150)
    expect(probe.seen).toEqual([])
    // The owner-only list changes; the next report from the thread makes the pass read the held question under the new rules.
    policy[REPO] = { ...DEFAULT_REPO_POLICY, answerOwnerOnly: ['spend'] }
    ask(r, QUESTION)
    await until(() => sentTo(r, 'answer').length === 1)
    expect(probe.seen).toHaveLength(1)
    // The question is answered, so a further report of it starts no second pass.
    ask(r, QUESTION)
    await sleep(150)
    expect(probe.seen).toHaveLength(1)
    expect(patches(gh)).toHaveLength(1)
    expect(sentTo(r, 'answer')).toHaveLength(1)
  })

  it('keeps a question the model marks owner-only, and writes no guess', async () => {
    const { fn } = answerer(() => ({ kind: 'owner-only', category: 'spend' }))
    const gh = fakeGh()
    const r = await start(fn, gh)
    ask(r, QUESTION)
    await until(async () => (await section(r)) === 'needs-you')
    await sleep(150)
    expect(await section(r)).toBe('needs-you')
    expect(sentTo(r, 'answer')).toEqual([])
    expect(patches(gh)).toEqual([])
  })

  it('hands the question to James unchanged when the pass declines', async () => {
    const { fn, probe } = answerer(() => ({ kind: 'decline', reason: 'needs product input' }))
    const gh = fakeGh()
    const r = await start(fn, gh)
    ask(r, QUESTION)
    await until(() => probe.seen.length === 1)
    await until(async () => (await section(r)) === 'needs-you')
    expect(await section(r)).toBe('needs-you')
    expect(sentTo(r, 'answer')).toEqual([])
    expect(sentTo(r, 'message')).toEqual([])
    expect(patches(gh)).toEqual([])
  })

  it('hands the question to James unchanged when the model call throws', async () => {
    const { fn, probe } = answerer(() => { throw new Error('model unavailable') })
    const gh = fakeGh()
    const r = await start(fn, gh)
    ask(r, QUESTION)
    await until(() => probe.seen.length === 1)
    await until(async () => (await section(r)) === 'needs-you')
    expect(await section(r)).toBe('needs-you')
    expect(sentTo(r, 'answer')).toEqual([])
    expect(patches(gh)).toEqual([])
  })

  it('sends no reply when the ## Guesses write fails, and hands the question to James', async () => {
    const { fn, probe } = answerer(() => ({ kind: 'answer', text: 'Use 2 s.', rejected: '1 s' }))
    const gh = fakeGh()
    gh.failPatch = true
    const r = await start(fn, gh)
    ask(r, QUESTION)
    await until(() => probe.seen.length === 1)
    await until(async () => (await section(r)) === 'needs-you')
    expect(await section(r)).toBe('needs-you')
    expect(sentTo(r, 'answer')).toEqual([])
  })

  it('starts no pass on a thread that is not a story thread', async () => {
    const { fn, probe } = answerer(() => ({ kind: 'answer', text: 'Yes.', rejected: 'No' }))
    const r = await start(fn)
    r.machines.beta!.push([{ ...threadOf(STORY, 'p-beta'), openUserInput: { text: QUESTION, askedAt: '2026-11-06T11:59:40.000Z' } }])
    await sleep(200)
    expect(probe.seen).toEqual([])
    expect(sentTo(r, 'answer')).toEqual([])
  })
})

// docketship#2730: a question open when the hub starts reaches the pass too. A snapshot and a resumed connection are not changes, so the thread change feed never reports them.
describe('a question already open when the hub starts', () => {
  const open = (): AgentThread => ({ ...quiet(), ...asked(QUESTION) })
  // `hub.stop()` closes the store, and a memory store forgets everything on close; this one survives the stop, as Redis does.
  const durable = (): StateStore => ({ ...createMemoryStateStore(), close: async () => undefined })

  it('starts one pass for a question the agent reports in its connect snapshot', async () => {
    const { fn, probe } = answerer(() => ({ kind: 'answer', text: 'Use 2 s.', rejected: '1 s: the retry already waits 1 s.' }))
    const gh = fakeGh()
    const r = await rig({ commandKinds: ['answer'], gh, betaThreads: [open()], hubOver: { answerPass: { answerer: fn } } })
    await until(() => sentTo(r, 'answer').length === 1)
    expect(sentTo(r, 'answer')).toMatchObject([{ threadId: ID, text: expect.stringContaining('Use 2 s.') }])
    expect(probe.seen).toHaveLength(1)
    expect(probe.seen[0]).toMatchObject({ question: QUESTION, repo: REPO, story: STORY })
    expect(patches(gh)).toHaveLength(1)
    expect(gh.body).toContain('## Guesses')
    await sleep(150)
    expect(probe.seen).toHaveLength(1)
  })

  it('starts one pass for a question the hub held before it restarted, when the agent resumes with no snapshot', async () => {
    const before = await rig({ store: durable(), commandKinds: ['answer'], betaThreads: [open()] })
    await until(async () => (await section(before)) === 'needs-you')
    await before.hub.stop()
    const { fn, probe } = answerer(() => ({ kind: 'answer', text: 'Use 2 s.', rejected: '1 s: the retry already waits 1 s.' }))
    const gh = fakeGh()
    const r = await rig({ store: before.raw, commandKinds: ['answer'], gh, betaResume: true, betaThreads: [open()], hubOver: { answerPass: { answerer: fn } } })
    await until(() => sentTo(r, 'answer').length === 1)
    expect(sentTo(r, 'answer')).toMatchObject([{ threadId: ID }])
    expect(probe.seen).toHaveLength(1)
    expect(patches(gh)).toHaveLength(1)
    await sleep(150)
    expect(probe.seen).toHaveLength(1)
  })

  it('does not answer a question again after a restart when the story already records the answer', async () => {
    const { fn, probe } = answerer(() => ({ kind: 'answer', text: 'Use 2 s.', rejected: '1 s: the retry already waits 1 s.' }))
    const gh = fakeGh()
    const first = await rig({ store: durable(), commandKinds: ['answer'], gh, betaThreads: [open()], hubOver: { answerPass: { answerer: fn } } })
    await until(() => sentTo(first, 'answer').length === 1)
    expect(probe.seen).toHaveLength(1)
    await first.hub.stop()
    // Both ways the restarted hub learns of the same open question: a connect snapshot, then a resume with no snapshot.
    const snapshot = await rig({ store: first.raw, commandKinds: ['answer'], gh, betaThreads: [open()], hubOver: { answerPass: { answerer: fn } } })
    await sleep(300)
    await snapshot.hub.stop()
    const resumed = await rig({ store: first.raw, commandKinds: ['answer'], gh, betaResume: true, betaThreads: [open()], hubOver: { answerPass: { answerer: fn } } })
    await sleep(300)
    expect(probe.seen).toHaveLength(1)
    expect(sentTo(snapshot, 'answer')).toEqual([])
    expect(sentTo(resumed, 'answer')).toEqual([])
    expect(patches(gh)).toHaveLength(1)
    // The question stays as the thread holds it, so James still sees it.
    expect(await section(resumed)).toBe('needs-you')
  })

  it('sends no reply and writes no guess when the agent\'s replay after the resume closes the question while the pass runs', async () => {
    const before = await rig({ store: durable(), commandKinds: ['answer'], betaThreads: [open()] })
    await until(async () => (await section(before)) === 'needs-you')
    await before.hub.stop()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { fn, probe } = answerer(async () => { await gate; return { kind: 'answer', text: 'Use 2 s.', rejected: '1 s: the retry already waits 1 s.' } })
    const gh = fakeGh()
    const r = await rig({ store: before.raw, commandKinds: ['answer'], gh, betaResume: true, betaThreads: [open()], hubOver: { answerPass: { answerer: fn } } })
    await until(() => probe.seen.length === 1)
    // James answered in T3 while the hub was down: the agent's replay arrives after the scan and clears the question the hub held.
    r.machines.beta!.push([quiet()])
    const closed = async (): Promise<boolean> => {
      const page = (await (await fetch(`${r.hub.url}/api/threads?$limit=100`, { headers: auth })).json()) as { data?: Array<{ threadId: string; openUserInput?: unknown }> }
      return (page.data ?? []).find((t) => t.threadId === ID)?.openUserInput == null
    }
    await until(closed)
    expect(await closed()).toBe(true)
    release()
    await sleep(250)
    // The link sends a reply to a thread with no open question as a plain `message`.
    expect(sentTo(r, 'answer')).toEqual([])
    expect(sentTo(r, 'message')).toEqual([])
    expect(patches(gh)).toEqual([])
    expect(gh.body).not.toContain('## Guesses')
  })

  it('starts no pass for an owner-only question open at start', async () => {
    const { fn, probe } = answerer(() => ({ kind: 'answer', text: 'Yes.', rejected: 'No' }))
    const gh = fakeGh()
    const r = await rig({ commandKinds: ['answer'], gh, betaThreads: [{ ...quiet(), ...asked('Should Claude rotate the GITHUB_TOKEN secret on beta now?') }], hubOver: { answerPass: { answerer: fn } } })
    await until(async () => (await section(r)) === 'needs-you')
    await sleep(150)
    expect(probe.seen).toEqual([])
    expect(patches(gh)).toEqual([])
  })

  it('starts no pass for a question open at start on a thread that is not a story thread', async () => {
    const { fn, probe } = answerer(() => ({ kind: 'answer', text: 'Yes.', rejected: 'No' }))
    await rig({ commandKinds: ['answer'], gh: fakeGh(), betaThreads: [{ ...threadOf(STORY, 'p-beta'), openUserInput: { text: QUESTION, askedAt: '2026-11-06T11:59:40.000Z' } }], hubOver: { answerPass: { answerer: fn } } })
    await sleep(250)
    expect(probe.seen).toEqual([])
  })
})
