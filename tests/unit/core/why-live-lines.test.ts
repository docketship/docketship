// docketship#3793: a Why-live line offers the button that fits its need, reads as a plain sentence, and shows one line per ending story.
import { describe, expect, it } from 'vitest'
import { whyLive, type WhyEpic, type WhyFacts, type WhyItem } from '../../../src/core/why-live.js'
import { whyLiveInput, type WhyOrder, type WhyRow } from '../../../src/core/why-live-items.js'

const R = 'example/repo'
const ref = (n: number): string => `${R}#${n}`
const epic = (n: number, name: string, stories: number[]): WhyEpic => ({ ref: ref(n), name, stories: stories.map(ref) })
const item = (n: number, title: string, facts: WhyFacts, rest: Partial<WhyItem> = {}): WhyItem => ({ ref: ref(n), title, blockedBy: [], pr: null, facts, ...rest })
const one = (facts: WhyFacts) => whyLive([epic(1, 'Home', [5])], [item(5, 'a story', facts)])[0]!

describe('whyLive buttons by need', () => {

  it('a define row offers Define', () => {
    expect(one({ kind: 'question', text: 'needs a spec', need: 'define' }).button).toEqual({ op: 'define', label: 'Define' })
  })

})

describe('whyLive sentences', () => {
  it('carries Open question only for an answer need', () => {
    expect(one({ kind: 'question', text: 'Which cap?', need: 'answer' }).sentence).toBe('Open question: Which cap?')
    expect(one({ kind: 'question', text: 'marked active, no live thread', need: 'stopped' }).sentence).toBe('Marked active, no live thread.')
  })

  it('whyLiveInput drops the owner label and class tag from a non-answer need', () => {
    const o: WhyOrder = { order: { epics: [{ epic: ref(1), stories: [ref(5)] }] } as WhyOrder['order'], epics: { [ref(1)]: { number: 1, title: 'EPIC: Home' } }, stories: { [ref(5)]: { number: 5, title: 'a story', blockedBy: [], state: 'needs-you' as never } } }
    const rows: WhyRow[] = [{ key: `story:${ref(5)}`, state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'review', detail: 'Owner-only: irreversible. Check the migration.' } } as never }]
    const { epics, items } = whyLiveInput([o], rows)
    expect(whyLive(epics, items)[0]?.sentence).toBe('Check the migration.')
  })
})

describe('whyLive titles and epics', () => {
  it('drops the type(scope) prefix and cuts the epic name at 40 characters', () => {
    const line = whyLive([epic(1, 'Make the whole Host-A hub read from its own index every time', [5])], [item(5, 'perf(hub): the Host-A hub reads from an index', { kind: 'held', by: null, at: null, reason: 'r' })])[0]!
    expect(line.title).toBe('the Host-A hub reads from an index')
    expect(line.epic.name.length).toBeLessThanOrEqual(40)
  })

  it('renders one line for two epics that end at one story', () => {
    const items = [item(1, 'first', { kind: 'idle' }, { blockedBy: [ref(3)] }), item(2, 'second', { kind: 'idle' }, { blockedBy: [ref(3)] }), item(3, 'shared', { kind: 'held', by: null, at: null, reason: 'r' })]
    expect(whyLive([epic(10, 'A', [1]), epic(11, 'B', [2])], items)).toHaveLength(1)
  })
})
