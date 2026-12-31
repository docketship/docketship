// docketship#2958 (reqts/picker-home-redesign.md, piece 3): a thread asks James through a typed `docketship_ask` block, and James answers it from the picker.
// The hub runs over a fake agent on the real WebSocket link; the answerer and `gh` are injected, so no test calls a model, GitHub or T3.
import { issueUpdatedAt } from '../../helpers/fakes/concurrent-issue.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { stopRigs, rig, threadOf, keyOf, auth, type Rig, type AgentThread } from '../../helpers/hub-rig.js'
import { threadIdFor } from '../../../src/launch/ids.ts'
import type { AnswerContext, AnswerDecision } from '../../../src/core/answer-pass.ts'
import { GLOBAL_STREAM } from '../../../packages/hub/src/journal.ts'
import { LOG_FROM_START } from '../../../src/state/state-store.js'

const dirs: string[] = []
afterEach(async () => {
  await stopRigs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const STORY = 8
const ID = threadIdFor(keyOf(STORY), '00000000-0000-4000-8000-000000000008')
const ASKED_AT = '2026-11-06T11:59:40.000Z'

const payload = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  class: 'architecture',
  question: 'Which store holds the order?',
  why: 'Stories 3 and 4 both write it.',
  blocks: ['acme/app#3', 'acme/app#4'],
  options: [
    { label: 'SQLite', pros: 'one file', cons: 'one writer', evidence: ['https://example.com/sqlite'] },
    { label: 'Redis', pros: 'shared', cons: 'a second service', evidence: [] },
  ],
  pick: 'SQLite',
  ...over,
})
/** The thread as the agent reports it when it holds an `openAsk` and the pending T3 request the ask came with. */
const asking = (over: Record<string, unknown> = {}, extra: Partial<AgentThread> = {}): AgentThread => ({
  ...threadOf(STORY, 'p-beta', { threadId: ID }),
  openUserInput: { text: 'Which store holds the order?', askedAt: ASKED_AT },
  openAsk: payload(over),
  ...extra,
} as AgentThread)

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check: () => boolean | Promise<boolean>): Promise<void> => { for (let i = 0; i < 200 && !(await check()); i += 1) await sleep(20) }
const sentTo = (r: Rig, kind: string) => r.machines.beta?.inbox.filter((m) => m.kind === kind) ?? []
const asks = async (r: Rig): Promise<Array<{ threadId: string; repo: string; frees: number; askedAt: string; ask: { pick: string; options: Array<{ label: string }> } }>> =>
  (await fetch(`${r.hub.url}/api/asks`, { headers: auth })).json() as never

const fakeGh = { async run(): Promise<{ stdout: string; stderr: string }> { return { stdout: JSON.stringify({ number: STORY, state: 'open', body: '## Done when\n- test: x\n', labels: [], updated_at: issueUpdatedAt('## Done when\n- test: x\n', 'open') }), stderr: '' } } }

const start = async (hubOver: Record<string, unknown> = {}, betaThreads: AgentThread[] = [threadOf(STORY, 'p-beta', { threadId: ID })]): Promise<Rig> => {
  const journalDir = mkdtempSync(join(tmpdir(), 'ask-journal-'))
  dirs.push(journalDir)
  return rig({ commandKinds: ['answer'], gh: fakeGh, betaThreads, hubOver: { journalDir, ...hubOver } })
}
const journal = async (r: Rig): Promise<Array<{ kind: string; outcome: string; threadId: string }>> =>
  (await r.raw.readAfter(`hub:${GLOBAL_STREAM}`, LOG_FROM_START)).map((e) => e.entry as { kind: string; outcome: string; threadId: string })
const report = (r: Rig, thread: AgentThread): void => r.machines.beta!.push([thread])

describe('a thread asks James with a typed docketship_ask block', () => {
  it('answers an openAsk missing pick with `Restate: pick is missing`, and lists no ask', async () => {
    const r = await start()
    const { pick: _pick, ...noPick } = payload()
    report(r, asking({}, { openAsk: noPick } as Partial<AgentThread>))
    await until(() => sentTo(r, 'answer').length === 1)
    expect(sentTo(r, 'answer')).toMatchObject([{ threadId: ID, text: 'Restate: pick is missing' }])
    expect(await asks(r)).toEqual([])
    // The same report again sends no second restate.
    report(r, asking({}, { openAsk: noPick } as Partial<AgentThread>))
    await sleep(150)
    expect(sentTo(r, 'answer')).toHaveLength(1)
  })

  // docketship#5541: the agent's reply to a Restate waits behind the message that led to it, so a hook that awaited the reply held the socket until the 10 s command timeout.
  it('restates every malformed ask of a snapshot, and records each reply, before the command timeout', async () => {
    const other = threadIdFor(keyOf(9), '00000000-0000-4000-8000-000000000009')
    const { pick: _pick, ...noPick } = payload()
    const malformed = asking({}, { openAsk: noPick } as Partial<AgentThread>)
    const r = await start({}, [malformed, { ...malformed, threadId: other }])
    const restated = async (): Promise<string[]> => (await journal(r)).filter((e) => e.kind === 'ask.restate').map((e) => e.threadId).sort()
    await until(async () => (await restated()).length === 2)
    expect(await restated()).toEqual([ID, other].sort())
    expect(sentTo(r, 'answer')).toHaveLength(2)
  })

  it('records the reply to a Restate that a thread change led to before the command timeout', async () => {
    const r = await start()
    const { pick: _pick, ...noPick } = payload()
    report(r, asking({}, { openAsk: noPick } as Partial<AgentThread>))
    const restated = async (): Promise<number> => (await journal(r)).filter((e) => e.kind === 'ask.restate').length
    await until(async () => (await restated()) === 1)
    expect(await restated()).toBe(1)
  })

  it('lists a valid ask ranked by stories freed, and starts no answer pass', async () => {
    const seen: AnswerContext[] = []
    const answerer = async (ctx: AnswerContext): Promise<AnswerDecision> => { seen.push(ctx); return { kind: 'decline', reason: 'test' } }
    const r = await start({ answerPass: { answerer } })
    const other = threadIdFor(keyOf(9), '00000000-0000-4000-8000-000000000009')
    report(r, asking({ blocks: ['acme/app#3'] }))
    r.machines.beta!.push([{ ...asking({ blocks: ['acme/app#3', 'acme/app#4', 'acme/app#5'], question: 'Which queue?' }), threadId: other, openUserInput: { text: 'Which queue?', askedAt: ASKED_AT } } as AgentThread])
    await until(async () => (await asks(r)).length === 2)
    const listed = await asks(r)
    expect(listed.map((a) => [a.threadId, a.frees])).toEqual([[other, 3], [ID, 1]])
    expect(listed[1]).toMatchObject({ repo: 'acme/app', askedAt: ASKED_AT, ask: { pick: 'SQLite' } })
    await sleep(200)
    expect(seen).toEqual([])
    expect(sentTo(r, 'answer')).toEqual([])
  })

  it('answers with the option label when James taps an option', async () => {
    const r = await start()
    report(r, asking())
    await until(async () => (await asks(r)).length === 1)
    const res = await fetch(`${r.hub.url}/api/asks/${encodeURIComponent(ID)}:answer`, { method: 'POST', headers: auth, body: JSON.stringify({ label: 'SQLite' }) })
    expect(res.status).toBe(200)
    await until(() => sentTo(r, 'answer').length === 1)
    expect(sentTo(r, 'answer')).toMatchObject([{ threadId: ID, text: 'SQLite' }])
  })

  it('refuses a label that names no option of the ask', async () => {
    const r = await start()
    report(r, asking())
    await until(async () => (await asks(r)).length === 1)
    const res = await fetch(`${r.hub.url}/api/asks/${encodeURIComponent(ID)}:answer`, { method: 'POST', headers: auth, body: JSON.stringify({ label: 'Postgres' }) })
    expect(res.status).toBe(400)
    await sleep(100)
    expect(sentTo(r, 'answer')).toEqual([])
  })

  it('sends `James asks: <text>. Answer, then ask again with docketship_ask.` for Ask more', async () => {
    const r = await start()
    report(r, asking())
    await until(async () => (await asks(r)).length === 1)
    const res = await fetch(`${r.hub.url}/api/asks/${encodeURIComponent(ID)}:answer`, { method: 'POST', headers: auth, body: JSON.stringify({ more: 'What does Redis cost?' }) })
    expect(res.status).toBe(200)
    await until(() => sentTo(r, 'answer').length === 1)
    expect(sentTo(r, 'answer')).toMatchObject([{ threadId: ID, text: 'James asks: What does Redis cost?. Answer, then ask again with docketship_ask.' }])
  })

  // docketship#3453: a held, unsettled thread with no open request takes the press as a message (`asks-answer-closed.test.ts`); a thread no machine holds still answers 404.
  it('answers 404 for a thread no machine holds', async () => {
    const r = await start()
    const unknown = threadIdFor(keyOf(STORY), '00000000-0000-4000-8000-0000000000ff')
    const res = await fetch(`${r.hub.url}/api/asks/${encodeURIComponent(unknown)}:answer`, { method: 'POST', headers: auth, body: JSON.stringify({ label: 'SQLite' }) })
    expect(res.status).toBe(404)
    expect(sentTo(r, 'message')).toEqual([])
  })

  it('shows no card for an openAsk with no pending T3 request, and journals `ask without request`', async () => {
    const r = await start()
    report(r, asking({}, { openUserInput: null }))
    await until(async () => (await journal(r)).some((e) => e.outcome === 'ask without request'))
    expect(await journal(r)).toMatchObject([{ kind: 'ask.dropped', outcome: 'ask without request', threadId: ID }])
    expect(await asks(r)).toEqual([])
    expect(sentTo(r, 'answer')).toEqual([])
  })

  it('drops a card once its question closes', async () => {
    const r = await start()
    report(r, asking())
    await until(async () => (await asks(r)).length === 1)
    report(r, asking({}, { openUserInput: null }))
    await until(async () => (await asks(r)).length === 0)
    expect(await asks(r)).toEqual([])
  })
})

// docketship#2997 (reqts/picker-home-redesign.md, piece 3): a question with no `openAsk` that the answer pass leaves to James is an `untyped` card.
describe('an untyped question the answer pass leaves to James becomes an untyped card', () => {
  const QUESTION = 'Which backoff should the retry use, 1 s or 2 s?'
  /** The thread as the agent reports it with a pending T3 request and no `openAsk`. */
  const untyped = (text = QUESTION): AgentThread => ({ ...threadOf(STORY, 'p-beta', { threadId: ID }), openUserInput: { text, askedAt: ASKED_AT } } as AgentThread)
  const passWith = (decide: (ctx: AnswerContext) => AnswerDecision): { answerPass: { answerer: (ctx: AnswerContext) => Promise<AnswerDecision> } } => ({ answerPass: { answerer: async (ctx) => decide(ctx) } })
  const listedUntyped = async (r: Rig): Promise<Array<Record<string, unknown>>> => (await fetch(`${r.hub.url}/api/asks`, { headers: auth }).then((res) => res.json())) as Array<Record<string, unknown>>

  it('lists the question with `untyped: true` and no options once the pass declines it', async () => {
    const r = await start(passWith(() => ({ kind: 'decline', reason: 'the issue does not settle it' })))
    report(r, untyped())
    await until(async () => (await listedUntyped(r)).length === 1)
    expect(await listedUntyped(r)).toMatchObject([{ threadId: ID, repo: 'acme/app', untyped: true, frees: 0, askedAt: ASKED_AT, ask: { question: QUESTION, options: [] } }])
    expect(sentTo(r, 'answer')).toEqual([])
  })

  it('lists a question the model put on James\'s list, and one tagged `Owner-only: <class>`', async () => {
    const r = await start(passWith(() => ({ kind: 'owner-only', category: 'spend' })))
    report(r, untyped())
    await until(async () => (await listedUntyped(r)).length === 1)
    expect(await listedUntyped(r)).toMatchObject([{ threadId: ID, untyped: true }])
    const tagged = await start(passWith(() => ({ kind: 'answer', text: 'never reached', rejected: 'never reached' })))
    report(tagged, untyped('Owner-only: spend\nMay Claude buy the plan?'))
    await until(async () => (await listedUntyped(tagged)).length === 1)
    expect(await listedUntyped(tagged)).toMatchObject([{ threadId: ID, untyped: true, ask: { question: 'Owner-only: spend\nMay Claude buy the plan?' } }])
  })

  it('lists no card for a question the pass answers', async () => {
    const r = await start(passWith(() => ({ kind: 'answer', text: 'Use 2 s.', rejected: '1 s: too short' })))
    report(r, untyped())
    await until(() => sentTo(r, 'message').length + sentTo(r, 'answer').length >= 1)
    await sleep(100)
    expect(await listedUntyped(r)).toEqual([])
  })

  it('lists no card while the pass is still answering, and none when the hub runs no pass', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const r = await start({ answerPass: { answerer: async () => { await gate; return { kind: 'decline', reason: 'late' } } } })
    report(r, untyped())
    await sleep(150)
    expect(await listedUntyped(r)).toEqual([])
    release()
    await until(async () => (await listedUntyped(r)).length === 1)
    // docketship#3834: a hub with no model still runs the recommended-option rule; this question has no marked option, so the card stays (as a broken brief).
    const bare = await start()
    report(bare, untyped())
    await until(async () => (await listedUntyped(bare)).length === 1)
  })

  it('drops the card once its question closes, and answers 404 to an answer for it', async () => {
    const r = await start(passWith(() => ({ kind: 'decline', reason: 'unsure' })))
    report(r, untyped())
    await until(async () => (await listedUntyped(r)).length === 1)
    const res = await fetch(`${r.hub.url}/api/asks/${encodeURIComponent(ID)}:answer`, { method: 'POST', headers: auth, body: JSON.stringify({ label: 'Redis' }) })
    expect(res.status).toBe(404)
    report(r, { ...untyped(), openUserInput: null } as AgentThread)
    await until(async () => (await listedUntyped(r)).length === 0)
  })

  it('leaves a typed ask as it was: no `untyped` field', async () => {
    const r = await start(passWith(() => ({ kind: 'decline', reason: 'unused' })))
    report(r, asking())
    await until(async () => (await asks(r)).length === 1)
    expect((await listedUntyped(r))[0]).not.toHaveProperty('untyped')
  })
})

// docketship#2956 (reqts/picker-home-redesign.md, piece 6): a ready project becomes a `Release` ask; a held one is a line in the environment panel.
// The release source is injected, so no test reads GitHub; its `open` is the only write the hub can make for a release.
describe('a project ready to release becomes a question in the queue', () => {
  const DAY = 86_400_000
  // The rig's hub clock stands at this instant.
  const HUB_NOW = Date.parse('2026-11-06T12:00:00.000Z')
  const RELEASE_ID = 'release:acme/app'
  const facts = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    repo: 'acme/app',
    ciGreen: true,
    smokePassedAfterLastMerge: true,
    mergesAhead: 14,
    lastReleaseAt: new Date(HUB_NOW - 6 * DAY).toISOString(),
    changelog: ['feat: add order export (#12)', 'fix: stale cursor (#13)'],
    compareUrl: 'https://github.com/acme/app/compare/main...develop',
    headSha: 'abc1234',
    bugs: [],
    ...over,
  })
  /** A release source over a mutable fact list, and the calls its `open` and a recording `gh` received. */
  const source = (initial: Array<Record<string, unknown>>) => {
    const state = { facts: initial, opened: [] as string[], gh: [] as string[][] }
    const gh = { async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> { state.gh.push([...args]); return fakeGh.run() } }
    return { state, gh, release: { facts: async () => state.facts, open: async (repo: string) => void state.opened.push(repo) } }
  }
  const env = async (r: Rig): Promise<{ releases: Array<{ repo: string; blocker: string }> }> => (await fetch(`${r.hub.url}/api/env`, { headers: auth })).json() as never
  const answer = (r: Rig, body: Record<string, unknown>, id = RELEASE_ID): Promise<Response> =>
    fetch(`${r.hub.url}/api/asks/${encodeURIComponent(id)}:answer`, { method: 'POST', headers: auth, body: JSON.stringify(body) })

  it('lists a Release ask with options Release and Not yet for a ready repo', async () => {
    const s = source([facts()])
    const r = await start({ release: s.release })
    const listed = await asks(r)
    expect(listed).toMatchObject([{ threadId: RELEASE_ID, repo: 'acme/app', ask: { class: 'production-merge', pick: 'Release', options: [{ label: 'Release' }, { label: 'Not yet' }] } }])
    expect(listed[0]?.ask).toMatchObject({ why: expect.stringContaining('14 merges waiting, 6 days since the last release') })
  })

  it('opens the promotion PR and merges nothing when James answers Release', async () => {
    const s = source([facts()])
    const r = await start({ release: s.release, gh: s.gh })
    const res = await answer(r, { label: 'Release' })
    expect(res.status).toBe(200)
    expect(s.state.opened).toEqual(['acme/app'])
    expect(s.state.gh.filter((args) => args.includes('merge'))).toEqual([])
    expect(sentTo(r, 'answer')).toEqual([])
    expect(await journal(r)).toMatchObject([{ kind: 'release.open', outcome: 'promotion PR requested', threadId: RELEASE_ID }])
  })

  it('hides the card after Not yet and shows it again once develop has a new head', async () => {
    const s = source([facts()])
    const r = await start({ release: s.release })
    expect((await answer(r, { label: 'Not yet' })).status).toBe(200)
    expect(s.state.opened).toEqual([])
    expect(await asks(r)).toEqual([])
    s.state.facts = [facts({ headSha: 'def5678', mergesAhead: 15 })]
    expect(await asks(r)).toMatchObject([{ threadId: RELEASE_ID }])
  })

  it('shows no card for a repo with a bug past budget, and one held line naming `bug past budget` in the environment', async () => {
    const s = source([facts({ bugs: [{ tier: 'broken', createdAt: new Date(HUB_NOW - 8 * DAY).toISOString() }] })])
    const r = await start({ release: s.release })
    expect(await asks(r)).toEqual([])
    expect((await env(r)).releases).toEqual([{ repo: 'acme/app', blocker: 'bug past budget' }])
  })

  it('shows nothing for a repo with 0 merges ahead: no card and no held line', async () => {
    const s = source([facts({ mergesAhead: 0, ciGreen: false })])
    const r = await start({ release: s.release })
    expect(await asks(r)).toEqual([])
    expect((await env(r)).releases).toEqual([])
  })

  it('lists no held line for a ready repo', async () => {
    const s = source([facts()])
    const r = await start({ release: s.release })
    expect((await env(r)).releases).toEqual([])
  })

  it('answers 404 for a repo that is no longer ready, 400 for an unknown label, and 400 for Ask more', async () => {
    const s = source([facts()])
    const r = await start({ release: s.release })
    expect((await answer(r, { label: 'Ship it' })).status).toBe(400)
    expect((await answer(r, { more: 'what changed?' })).status).toBe(400)
    s.state.facts = [facts({ ciGreen: false })]
    expect((await answer(r, { label: 'Release' })).status).toBe(404)
    expect(s.state.opened).toEqual([])
  })

  // docketship#3027: a hub started with a `gh` and no injected source reads each watched repo's develop itself and opens the promotion through the same `gh`.
  it('lists a Release ask from the hub\'s own gh reads, and Release runs the pipeline workflow on develop with no merge call', async () => {
    const calls: string[][] = []
    const check = (name: string) => JSON.stringify({ name, status: 'completed', conclusion: 'success', startedAt: '2026-11-06T11:00:00Z' })
    const gh = {
      async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
        calls.push([...args])
        const endpoint = args[1] ?? ''
        if (args[0] === 'api' && endpoint === 'repos/acme/app/contents/.pipecraftrc') return { stdout: Buffer.from('finalBranch: main\n').toString('base64'), stderr: '' }
        if (args[0] === 'api' && endpoint === 'repos/acme/app/compare/main...develop') return { stdout: JSON.stringify({ aheadBy: 2, titles: ['fix: stale cursor (#13)', 'feat: add order export (#12)'], lastMergeAt: '2026-11-06T10:00:00Z' }), stderr: '' }
        if (args[0] === 'api' && endpoint === 'repos/acme/app/branches/develop') return { stdout: 'abc1234\n', stderr: '' }
        if (args[0] === 'api' && endpoint === 'repos/acme/app/commits/abc1234/check-runs') return { stdout: [check('ci'), check('staging smoke test')].join('\n'), stderr: '' }
        if (args[0] === 'api' && endpoint === 'repos/acme/app/commits/main') return { stdout: '2026-10-31T12:00:00Z\n', stderr: '' }
        return fakeGh.run()
      },
    }
    const r = await start({ gh })
    const listed = await asks(r)
    expect(listed).toMatchObject([{ threadId: RELEASE_ID, repo: 'acme/app', ask: { class: 'production-merge', pick: 'Release' } }])
    expect(listed[0]?.ask).toMatchObject({ why: expect.stringContaining('2 merges waiting') })
    expect((await answer(r, { label: 'Release' })).status).toBe(200)
    expect(calls.filter((args) => args[0] === 'workflow')).toEqual([['workflow', 'run', 'pipeline.yml', '--repo', 'acme/app', '--ref', 'develop']])
    expect(calls.flat().some((arg) => arg === 'merge')).toBe(false)
  })

  it('keeps listing the other asks when the release source throws', async () => {
    const r = await start({ release: { facts: async () => { throw new Error('gh is down') }, open: async () => undefined } })
    report(r, asking())
    await until(async () => (await asks(r)).length === 1)
    expect((await asks(r)).map((a) => a.threadId)).toEqual([ID])
    expect((await env(r)).releases).toEqual([])
  })
})
