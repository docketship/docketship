// docketship#4067: a card whose question is the thread's own words carries them as `threadAsk`, so the hub can ask TypeSafe for a plainer question. A question the hub framed carries none.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import type { Presentation, RowState } from '../../../src/core/model.js'

const pres = (ops: string[] = ['answer', 'close']): Presentation => ({ section: 'needs-you', need: 'answer', label: 'x', actions: ops.map((op) => ({ op })) }) as unknown as Presentation
const owner = (detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail }, t3: 'ok' }) as unknown as RowState
const SWAP = 'run `scripts/swap-worktree-venvs.sh --apply` on a real machine, confirm `df -k` free space rose, and decide whether the swap becomes the default for new worktrees.'

describe('threadAsk', () => {
  it('is the thread\'s ask when the card question is its words', () => {
    expect(decisionFor(owner(SWAP), pres()).threadAsk).toBe(SWAP[0]!.toUpperCase() + SWAP.slice(1))
  })
  it('is the thread\'s ask for a thread that ended on a question', () => {
    const ended = { kind: 'busy', work: { kind: 'ended', thread: { threadId: 't' }, draining: false, ending: { kind: 'question', text: 'Which area basis should the story use?' } }, facts: { kind: 'needs-owner', need: 'answer', detail: 'x' } } as unknown as RowState
    expect(decisionFor(ended, pres()).threadAsk).toBe('Which area basis should the story use?')
  })
  it('is absent when the hub framed the question', () => {
    expect(decisionFor(owner('Owner-only: spend'), pres(), { title: 'A story' }).threadAsk).toBeUndefined()
    expect(decisionFor(owner('needs-decision'), pres(), { title: 'A story' }).threadAsk).toBeUndefined()
    expect(decisionFor(owner('approve'), pres(['approve']), { title: 'A story' }).threadAsk).toBeUndefined()
  })
})

describe('threadAsk leads', () => {
  it('drops a class tag and the owner\'s name the thread put before its ask, as the question does', () => {
    expect(decisionFor(owner('Irreversible. James: copy the projects to the new bucket.'), pres()).threadAsk).toBe('Copy the projects to the new bucket.')
  })
})
