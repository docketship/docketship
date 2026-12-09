// docketship#2958 (reqts/picker-home-redesign.md, piece 3): the typed `docketship_ask` block a thread leaves in a message, and the check the hub runs on it.
import { describe, expect, it } from 'vitest'
import { checkAsk, parseAsk, type Ask } from '../../../src/core/ask.ts'
import { OWNER_ONLY_DEFAULT } from '../../../src/core/answer-pass.ts'

const ask = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  class: 'architecture',
  question: 'Which store holds the order?',
  why: 'Story 3 and story 4 both write it.',
  blocks: ['acme/app#3', 'acme/app#4'],
  options: [
    { label: 'SQLite', pros: 'one file', cons: 'one writer', evidence: ['https://example.com/a'] },
    { label: 'Redis', pros: 'shared', cons: 'a second service', evidence: [] },
  ],
  pick: 'SQLite',
  ...over,
})
const block = (payload: Record<string, unknown>): string => `Here is the question.\n\n\`\`\`docketship_ask\n${JSON.stringify(payload)}\n\`\`\`\n`
const parsed = (payload: Record<string, unknown>): Ask => {
  const found = parseAsk([block(payload)])
  if (found === null) throw new Error('no ask parsed')
  return found
}

describe('parseAsk', () => {
  it('returns the newest of two docketship_ask blocks', () => {
    const older = block(ask({ question: 'Old question?' }))
    const newer = block(ask({ question: 'New question?' }))
    expect(parseAsk([older, newer])?.question).toBe('New question?')
  })

  it('returns the newest block of one message that holds two', () => {
    const both = `${block(ask({ question: 'First?' }))}\nThen I changed my mind.\n${block(ask({ question: 'Second?' }))}`
    expect(parseAsk([both])?.question).toBe('Second?')
  })

  it('returns null when no message carries a block', () => {
    expect(parseAsk(['no block here', 'GOAL: build it'])).toBeNull()
    expect(parseAsk([])).toBeNull()
  })

  it('returns null when the newest block is not JSON, and does not fall back to an older block', () => {
    expect(parseAsk([block(ask()), '```docketship_ask\n{not json\n```'])).toBeNull()
  })

  it('keeps a block with a missing field so the hub can say which field to restate', () => {
    const { pick: _pick, ...noPick } = ask()
    expect(parsed(noPick).pick).toBe('')
  })
})

describe('checkAsk', () => {
  it('accepts a complete ask whose class is on the owner-only list', () => {
    expect(checkAsk(parsed(ask()), OWNER_ONLY_DEFAULT)).toEqual({ ok: true })
  })

  it('reports pick missing', () => {
    const { pick: _pick, ...noPick } = ask()
    expect(checkAsk(parsed(noPick), OWNER_ONLY_DEFAULT)).toEqual({ ok: false, missing: 'pick' })
  })

  it('reports a pick that names no option', () => {
    expect(checkAsk(parsed(ask({ pick: 'Postgres' })), OWNER_ONLY_DEFAULT)).toEqual({ ok: false, missing: 'pick names no option' })
  })

  it('reports a class off the owner-only list', () => {
    expect(checkAsk(parsed(ask({ class: 'chores' })), OWNER_ONLY_DEFAULT)).toEqual({ ok: false, missing: 'class' })
  })

  it('reads the repo list it is given, not the default', () => {
    expect(checkAsk(parsed(ask({ class: 'architecture' })), ['secret'])).toEqual({ ok: false, missing: 'class' })
    expect(checkAsk(parsed(ask({ class: 'secret' })), ['secret'])).toEqual({ ok: true })
  })

  it('reports an empty question, an empty why, no options, and an option with no pros or cons', () => {
    expect(checkAsk(parsed(ask({ question: '' })), OWNER_ONLY_DEFAULT)).toEqual({ ok: false, missing: 'question' })
    expect(checkAsk(parsed(ask({ why: '' })), OWNER_ONLY_DEFAULT)).toEqual({ ok: false, missing: 'why' })
    expect(checkAsk(parsed(ask({ options: [] })), OWNER_ONLY_DEFAULT)).toEqual({ ok: false, missing: 'options' })
    expect(checkAsk(parsed(ask({ options: [{ label: 'SQLite', pros: 'one file', cons: '', evidence: [] }], pick: 'SQLite' })), OWNER_ONLY_DEFAULT)).toEqual({ ok: false, missing: 'options[0].cons' })
  })
})
