// docketship#4317 (reqts/answer-pass.md, "PR threads"): a PR thread's open question reaches the answer pass in a repo whose policy lets a thread comment on its own, and the red PR row's card shows the question.
// A real hub over fake agents on the real link; the model and `gh` are injected, so no test calls a model or GitHub.
import { issueUpdatedAt } from '../../helpers/fakes/concurrent-issue.js'
import { afterEach, describe, expect, it } from 'vitest'
import { stopRigs, rig, threadOf, auth, REPO, type Rig, type AgentThread, type RigOptions } from '../../helpers/hub-rig.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.ts'
import { threadIdFor } from '../../../src/launch/ids.ts'
import type { AnswerContext, AnswerDecision } from '../../../src/core/answer-pass.ts'
import type { MirrorPr } from '../../../src/github-mirror/types.js'

afterEach(stopRigs)

const PR = 40
const KEY = `pr:${REPO}#${PR}`
const ID = threadIdFor(KEY, '00000000-0000-4000-8000-000000000040')
const ASKED_AT = '2026-11-06T11:59:40.000Z'
const NO_ROUTE = 'no rule routes that pair'
const redPr: MirrorPr = { number: PR, title: 'test: the guard reads a cast', state: 'open', draft: false, baseRef: 'develop', headRef: 'thread/40-x', headSha: 'a'.repeat(40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure', ext: { url: `https://github.com/${REPO}/pull/${PR}`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false, author: 'example-owner', authorIsBot: false } }
const LOW = { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true }
const HIGH = { ...DEFAULT_REPO_POLICY, risk: 'high', autoMerge: true }

const quiet = (): AgentThread => threadOf(PR, 'p-beta', { threadId: ID, branch: redPr.headRef })
const asking = (text: string, labels: string[]): AgentThread => ({ ...quiet(), openUserInput: { text, askedAt: ASKED_AT, questions: [{ question: text, header: 'PR reply', multiSelect: false, options: labels.map((label) => ({ label, description: `${label} description` })) }] } })
const REPLY = 'Claude recommends posting this reply on PR #40, because it records why a check skipped. Post it?'
const MARKED = ['Yes, post this reply (Recommended)', 'No, do not post']
const UNMARKED = ['Yes, post this reply', 'No, do not post']

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check: () => boolean | Promise<boolean>): Promise<void> => { for (let i = 0; i < 200 && !(await check()); i += 1) await sleep(20) }
const start = (policy: object = LOW, extra: Partial<RigOptions> = {}): Promise<Rig> => rig({ commandKinds: ['answer'], prs: [redPr], betaThreads: [quiet()], policy: { [REPO]: policy }, ...extra })
const sent = (r: Rig) => r.machines.beta?.inbox.filter((m) => m.kind === 'answer') ?? []
interface Row { state: { facts: { kind: string } }; presentation: { section: string; need?: string; decision?: { question: string; why: string; options: Array<{ op: string }>; questions?: Array<{ question: string }> } } }
const row = async (r: Rig): Promise<Row> => (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(KEY)}`, { headers: auth })).json()) as Row
const cards = async (r: Rig): Promise<Array<{ threadId: string; repo: string }>> => (await (await fetch(`${r.hub.url}/api/asks`, { headers: auth })).json()) as never

/** The red PR row once it asks the owner. */
const askingRow = async (r: Rig): Promise<Row> => {
  await until(async () => (await row(r)).presentation.need === 'answer')
  return row(r)
}

describe('a PR thread opens a question in a repo that lets a thread comment on its own', () => {
  it('sends the recommended option as the answer, and the red PR row leaves needs-you', async () => {
    const r = await start()
    r.machines.beta!.push([asking(REPLY, MARKED)])
    await until(() => sent(r).length === 1)
    expect(sent(r)).toMatchObject([{ threadId: ID, text: expect.stringMatching(/^Yes, post this reply\n/) }])
    expect((await row(r)).state.facts.kind).toBe('red')
    expect(await cards(r)).toEqual([])
  })

  it('answers a PR question already open when the hub starts', async () => {
    const r = await start(LOW, { betaThreads: [asking(REPLY, MARKED)] })
    await until(() => sent(r).length === 1)
    expect(sent(r)).toMatchObject([{ threadId: ID }])
  })

  it('sends an unmarked question to the model, records the answer under ## Guesses in the PR body, and says so in the reply', async () => {
    const calls: string[][] = []
    const gh = {
      async run(args: readonly string[]) {
        calls.push([...args])
        if (args[0] === 'pr') return { stdout: '[]', stderr: '' }
        if (args.includes('PATCH')) return { stdout: '{}', stderr: '' }
        return { stdout: JSON.stringify({ number: PR, state: 'open', body: 'Adds the cast guard.\n', updated_at: issueUpdatedAt('Adds the cast guard.\n') }), stderr: '' }
      },
    }
    const seen: AnswerContext[] = []
    const answerer = async (ctx: AnswerContext): Promise<AnswerDecision> => { seen.push(ctx); return { kind: 'answer', text: 'Post it.', rejected: 'Holding it: the policy allows a first comment.' } }
    const r = await start(LOW, { gh, hubOver: { answerPass: { answerer } } })
    r.machines.beta!.push([asking(REPLY, UNMARKED)])
    await until(() => sent(r).length === 1)
    expect(seen).toMatchObject([{ repo: REPO, story: PR, isPr: true }])
    const patch = calls.find((c) => c.includes('PATCH'))
    expect(patch).toContain(`repos/${REPO}/issues/${PR}`)
    expect(patch?.find((a) => a.startsWith('body='))).toContain('## Guesses')
    expect(sent(r)).toMatchObject([{ text: expect.stringContaining("## Guesses in the PR's body") }])
  })

  // The hub reads a repo's committed policy file after it starts, so a question held before that read must not stay skipped.
  it('reads a held PR question again once the policy that allows it loads', async () => {
    const policy: Record<string, unknown> = { [REPO]: HIGH }
    const r = await rig({ commandKinds: ['answer'], prs: [redPr], betaThreads: [quiet()], policy })
    r.machines.beta!.push([asking(REPLY, MARKED)])
    await askingRow(r)
    expect(sent(r)).toEqual([])
    policy[REPO] = LOW
    r.machines.beta!.push([{ ...asking(REPLY, MARKED), updatedAt: '2026-11-06T11:59:50.000Z' }])
    await until(() => sent(r).length === 1)
    expect(sent(r)).toMatchObject([{ threadId: ID }])
  })

  it('answers an open PR question on POST /api/asks:backfill and counts it', async () => {
    const r = await start()
    // An agent that predates the options sends the question alone; the question stays with the owner.
    r.machines.beta!.push([{ ...quiet(), openUserInput: { text: REPLY, askedAt: ASKED_AT } }])
    await until(async () => (await cards(r)).length === 1)
    r.machines.beta!.push([asking(REPLY, MARKED)])
    await sleep(100)
    const res = await fetch(`${r.hub.url}/api/asks:backfill`, { method: 'POST', headers: auth, body: '{}' })
    expect(await res.json()).toEqual({ answered: 1, remaining: 0 })
    expect(sent(r)).toHaveLength(1)
  })
})

describe('a PR question that stays with the owner', () => {
  it.each([
    ['an owner-only class', 'Owner-only: secret\nWhich value should the token use?'],
    ['a merge hold', 'The PR sits under a merge hold. Merge it now?'],
  ])('keeps a question under %s, lists it under its repo, and the red PR card shows it', async (_name, question) => {
    const r = await start()
    r.machines.beta!.push([asking(question, MARKED)])
    await until(async () => (await cards(r)).length === 1)
    expect(await cards(r)).toMatchObject([{ threadId: ID, repo: REPO }])
    expect(sent(r)).toEqual([])
    const held = await askingRow(r)
    expect(held.state.facts.kind).toBe('red')
    expect(held.presentation.decision?.why).not.toContain(NO_ROUTE)
  })

  it('leaves the question in a repo whose policy asks the owner before a comment, and the card shows the thread\'s question and options', async () => {
    const r = await start(HIGH)
    r.machines.beta!.push([asking(REPLY, MARKED)])
    const held = await askingRow(r)
    await sleep(150)
    expect(sent(r)).toEqual([])
    expect(held.state.facts.kind).toBe('red')
    expect(held.presentation.section).toBe('needs-you')
    expect(held.presentation.decision?.question).toBe(REPLY)
    expect(held.presentation.decision?.why).toBe('The thread asked this and waits until you answer it.')
    expect(held.presentation.decision?.questions).toMatchObject([{ question: REPLY }])
    expect(held.presentation.decision?.options.map((o) => o.op)).toContain('reply')
  })
})

describe('system health counts the PR questions the pass would take (reqts/automation-liveness.md)', () => {
  const faults = async (r: Rig): Promise<string[]> => ((await (await fetch(`${r.hub.url}/api/system/health`, { headers: auth })).json()) as { down: Array<{ id: string; reason: string }> }).down.filter((d) => d.id === 'answer-pass').map((d) => d.reason)

  it('flags a pass that is off while a PR question waits for it', async () => {
    const r = await start(LOW, { allowCommands: false, betaThreads: [asking(REPLY, MARKED)] })
    await until(async () => (await faults(r)).length === 1)
    expect(await faults(r)).toEqual(['answer pass is off while 1 thread question waits for it'])
  })

  it('counts no PR question the policy keeps with the owner', async () => {
    const r = await start(HIGH, { allowCommands: false, betaThreads: [asking(REPLY, MARKED)] })
    await sleep(500)
    expect(await faults(r)).toEqual([])
  })
})
