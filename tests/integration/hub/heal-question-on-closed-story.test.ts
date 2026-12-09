// docketship#2685 (reqts/self-healing.md) invariant `question-on-closed-story`: a story closed while its thread held a pending question (#2454, #2436). T3 queues any message behind an open question, so
// the hub dismisses the question first, then sends one message naming the close, then settles the thread. The 24 h cap counts per thread (docketship#4466). No test reaches `gh`, git or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { createQuestionOnClosedStory } from '../../../packages/hub/src/question-on-closed-story.ts'
import { healRig } from '../../helpers/hub-heal-rig.ts'
import { REPO, STORY, THREAD } from '../../helpers/runtime-fixtures.ts'
import { threadOf, type AgentThread } from '../../helpers/hub-rig.js'
import { rig as hubRig, stopRigs, threadOf as hubThreadOf, REPO as HUB_REPO } from '../../helpers/hub-rig.js'
import { threadIdFor } from '../../../src/launch/ids.ts'

afterEach(stopRigs)

type Verb = string

async function rig(over: { storyOf?: (threadId: string) => { repo: string; number: number } | undefined; state?: 'OPEN' | 'CLOSED'; stateReason?: string; asking?: Array<{ threadId: string }>; holds?: boolean; serves?: boolean; failVerb?: Verb } = {}) {
  const heal = await healRig()
  const calls: string[] = []
  const texts: string[] = []
  const gh = {
    run: async (args: string[]) => {
      calls.push(`gh ${args.slice(0, 3).join(' ')}`)
      return { stdout: JSON.stringify({ state: over.state ?? 'CLOSED', stateReason: over.stateReason ?? 'COMPLETED', closedAt: '2026-11-08T23:38:00Z' }), stderr: '' }
    },
  }
  const threads = {
    command: async (threadId: string, verb: Verb, text?: string) => {
      if (verb === over.failVerb) throw new Error(`${verb} failed`)
      calls.push(`${verb}:${threadId}`)
      if (text !== undefined) texts.push(text)
      return {}
    },
  }
  const closed = createQuestionOnClosedStory({
    heal: heal.heal,
    gh,
    threads,
    asking: async () => over.asking ?? [{ threadId: THREAD }],
    askingPr: async () => [],
    prOf: () => undefined,
    storyOf: over.storyOf ?? ((threadId) => (threadId === THREAD ? { repo: REPO, number: 5 } : undefined)),
    ...(over.holds === undefined ? {} : { holds: async () => over.holds as boolean }),
    ...(over.serves === undefined ? {} : { serves: async () => over.serves as boolean }),
    warn: (m) => void heal.warns.push(m),
  })
  return { heal, calls, texts, closed }
}

describe('question-on-closed-story (docketship#2685)', () => {
  it('dismisses the question, sends one message naming the close, then settles the thread, and records one heal', async () => {
    const r = await rig()
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.calls.filter((c) => !c.startsWith('gh '))).toEqual([`dismiss-question:${THREAD}`, `message:${THREAD}`, `settle:${THREAD}`])
    expect(r.texts).toHaveLength(1)
    expect(r.texts[0]).toContain(`${REPO}#5`)
    expect(r.texts[0]).toContain('closed')
    expect(r.texts[0]).toContain('completed')
    const heals = await r.heal.heals('question-on-closed-story')
    expect(heals).toHaveLength(1)
    expect(heals[0]).toMatchObject({ threadId: STORY, key: THREAD })
    expect(heals[0]?.value).toEqual(expect.any(String))
  })

  it('names a duplicate close as not planned', async () => {
    const r = await rig({ stateReason: 'NOT_PLANNED' })
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.texts[0]).toContain('not planned')
  })

  it('settles a thread once per 24 h, whichever event reports the close', async () => {
    const r = await rig()
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.calls.filter((c) => c.startsWith('settle:'))).toHaveLength(1)
    expect(await r.heal.heals('question-on-closed-story')).toHaveLength(1)
  })

  it('files no self-heal story for two threads on one closed story, also beside the repair of one other story (docketship#4466)', async () => {
    const r = await rig({ asking: [{ threadId: THREAD }, { threadId: 'second' }] })
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    await r.closed.onStoryClosed({ repo: REPO, number: 6 })
    expect(r.calls.filter((c) => c.startsWith('settle:'))).toEqual([`settle:${THREAD}`, 'settle:second', `settle:${THREAD}`, 'settle:second'])
    expect(r.heal.gh.issues).toEqual([])
  })

  it.each([
    ['a thread with no pending question', () => ({ asking: [] })],
    ['a story that is open again', () => ({ state: 'OPEN' as const })],
    ['a hub that does not hold the class', () => ({ holds: false })],
    ['an agent that cannot dismiss', () => ({ serves: false })],
  ])('does nothing for %s', async (_name, over) => {
    const r = await rig(over())
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.calls.filter((c) => !c.startsWith('gh '))).toEqual([])
    expect(await r.heal.heals('question-on-closed-story')).toHaveLength(0)
  })

  it('never sends the message or settles when the dismiss fails, and logs it', async () => {
    const r = await rig({ failVerb: 'dismiss-question' })
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.calls.filter((c) => c.startsWith('message:') || c.startsWith('settle:'))).toEqual([])
    expect(r.heal.warns.join('\n')).toContain('dismiss-question failed')
  })
})

// docketship#2714: the heal also runs when a thread changes, so a question asked after the story closed, or open before the heal shipped, is dismissed without waiting for a story-close event.
const asked = (extra: Partial<AgentThread> = {}): AgentThread => ({ ...threadOf(5, 'p1', { openUserInput: { text: 'Which branch?', askedAt: '2026-11-09T10:00:00Z' as never }, ...extra }), threadId: THREAD })

describe('question-on-closed-story on a thread change (docketship#2714)', () => {
  it('dismisses, messages and settles a thread that adds a question while its story is closed, reading the story once and nothing else', async () => {
    const r = await rig()
    await r.closed.onThread(undefined, asked())
    await r.closed.idle()
    expect(r.calls).toEqual([`gh issue view 5`, `dismiss-question:${THREAD}`, `message:${THREAD}`, `settle:${THREAD}`])
    expect(await r.heal.heals('question-on-closed-story')).toHaveLength(1)
  })

  it('returns before the repair finishes, so the link can read the agent replies the repair waits on', async () => {
    const r = await rig()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const slow = createQuestionOnClosedStory({ heal: r.heal.heal, gh: { run: async () => { await gate; return { stdout: JSON.stringify({ state: 'CLOSED' }), stderr: '' } } }, threads: { command: async () => ({}) }, asking: async () => [], askingPr: async () => [], prOf: () => undefined, storyOf: () => ({ repo: REPO, number: 5 }) })
    await slow.onThread(undefined, asked())
    release()
    await slow.idle()
    expect((await r.heal.heals('question-on-closed-story')).length).toBe(1)
  })

  it('does nothing when the held copy already carries the same question', async () => {
    const r = await rig()
    await r.closed.onThread(asked(), asked())
    await r.closed.idle()
    expect(r.calls).toEqual([])
  })

  it.each([
    ['a change with no question', () => asked({ openUserInput: null })],
    ['a settled thread', () => asked({ settledAt: '2026-11-09T10:05:00Z' as never })],
    ['an archived thread', () => asked({ archivedAt: '2026-11-09T10:05:00Z' as never })],
    ['a deleted thread', () => asked({ deletedAt: '2026-11-09T10:05:00Z' as never })],
    ['a thread bound to no story', () => ({ ...asked(), threadId: 'dk.not-a-story.1' })],
  ])('reads no story for %s', async (_name, next) => {
    const r = await rig()
    await r.closed.onThread(undefined, next())
    await r.closed.idle()
    expect(r.calls).toEqual([])
  })

  it('leaves a question open while its story is open', async () => {
    const r = await rig({ state: 'OPEN' })
    await r.closed.onThread(undefined, asked())
    await r.closed.idle()
    expect(r.calls.filter((c) => !c.startsWith('gh '))).toEqual([])
  })

  it('does nothing in a hub that does not hold the class, before it reads the story', async () => {
    const r = await rig({ holds: false })
    await r.closed.onThread(undefined, asked())
    await r.closed.idle()
    expect(r.calls).toEqual([])
  })

  it('never sends the message or settles when the dismiss fails, and logs it', async () => {
    const r = await rig({ failVerb: 'dismiss-question' })
    await r.closed.onThread(undefined, asked())
    await r.closed.idle()
    expect(r.calls.filter((c) => c.startsWith('message:') || c.startsWith('settle:'))).toEqual([])
    expect(r.heal.warns.join('\n')).toContain('dismiss-question failed')
  })

  it('a machine snapshot heals each thread that holds a question and reads no story for the rest', async () => {
    const r = await rig()
    await r.closed.onMachineThreads([asked(), { ...asked({ openUserInput: null }), threadId: 'dk.other.2' }])
    await r.closed.idle()
    expect(r.calls.filter((c) => c.startsWith('gh '))).toEqual(['gh issue view 5'])
    expect(r.calls.filter((c) => c.startsWith('settle:'))).toEqual([`settle:${THREAD}`])
  })
})

// docketship#4466: two story threads each held a question on one closed story; both were dismissed and the cap, one per story, settled only the first. A real hub over fake agents on the real link.
describe('two story threads hold questions on one closed story (docketship#4466)', () => {
  const STORY_NUMBER = 8
  const idOf = (n: number): string => threadIdFor(`story:${HUB_REPO}#${STORY_NUMBER}`, `00000000-0000-4000-8000-0000000000${n}`)
  const ids = [idOf(81), idOf(82)]
  const askingThread = (threadId: string): AgentThread => hubThreadOf(STORY_NUMBER, 'p-beta', { threadId, openUserInput: { text: 'Which branch?', askedAt: '2026-11-06T11:59:40.000Z' } })
  const until = async (check: () => boolean): Promise<void> => { for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20)) }

  it('dismisses both questions and settles both threads', async () => {
    const gh = {
      run: async (args: readonly string[]) => {
        if (args[0] === 'issue' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-11-06T11:59:50Z' }), stderr: '' }
        return { stdout: args[0] === 'pr' ? '[]' : '{}', stderr: '' }
      },
    }
    const r = await hubRig({ commandKinds: ['dismiss-question', 'message', 'settle', 'answer'], gh, betaThreads: ids.map(askingThread), hubOver: { automationOwner: { holds: async () => true }, automationTickMs: 3_600_000 } })
    const sent = (kind: string): string[] => (r.machines.beta?.inbox.filter((m) => m.kind === kind).map((m) => m.threadId ?? '') ?? []).sort()
    await until(() => sent('settle').length === 2)
    expect(sent('dismiss-question')).toEqual([...ids].sort())
    expect(sent('settle')).toEqual([...ids].sort())
  })
})
