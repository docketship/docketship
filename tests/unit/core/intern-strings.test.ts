// docketship#3013: the hub's decoded records hold the same short strings (thread ids, command ids, subject keys) in many records and in several sets, each its own heap string.
// `internStrings` gives every equal string one copy. The test reads the retained heap of 6,000 decoded records with and without it.
import { describe, expect, it } from 'vitest'
import { internStrings } from '../../../src/core/intern-strings.ts'
import { heapAfterGc } from '../../helpers/link-threads.js'

/** JSON text of one record: the ids repeat across records, as a thread id repeats in a launch, a thread and an automation record. */
const recordText = (i: number): string => {
  const threadId = `thread-${String(i % 1500).padStart(6, '0')}-aaaaaaaaaaaaaaaaaaaaaaaaaaaa`
  return JSON.stringify({ threadId, commandId: `cmd-${String(i % 1500).padStart(6, '0')}-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`, key: `story:acme/app#${i % 1500}`, kind: 'start', n: i, nested: { threadId, tags: ['alpha-alpha-alpha', 'beta-beta-beta-beta'] } })
}

describe('internStrings (#3013)', () => {
  it('keeps every value: strings of 4 characters and more, short and long strings, numbers, null, nested objects and arrays', () => {
    const long = 'x'.repeat(300)
    const input = { id: 'abcdefghijklmnop', short: 'abc', long, n: 4, nothing: null, list: [1, 'abcdefgh', { deep: 'zzzzzzzz' }], '123': '456789' }
    expect(internStrings(structuredClone(input))).toEqual(input)
  })

  it('edits the value it is given in place and returns it', () => {
    const value = JSON.parse(recordText(3)) as object
    expect(internStrings(value)).toBe(value)
  })

  it('leaves a frozen object as it is', () => {
    const value = Object.freeze({ id: 'abcdefghijklmnop' })
    expect(internStrings(value)).toBe(value)
  })

  it('keeps the text of a 20,000-character message equal and gives 300 decoded copies of it one heap string (#3995)', async () => {
    const text = `${'Claude checked the diff and the tests passed. '.repeat(450)}done`
    const json = JSON.stringify({ messages: [{ role: 'assistant', text }] })
    const measure = async (interned: boolean): Promise<number> => {
      for (let settle = 0; settle < 3; settle += 1) {
        heapAfterGc()
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      const before = heapAfterGc()
      const held = Array.from({ length: 300 }, () => {
        const record = JSON.parse(json) as { messages: Array<{ text: string }> }
        return interned ? internStrings(record) : record
      })
      await new Promise((resolve) => setTimeout(resolve, 5))
      const retained = heapAfterGc() - before
      for (const record of held) expect(record.messages[0]?.text).toBe(text)
      return retained
    }
    await measure(false) // warm-up: the first run in a process allocates compiled-code state that no later one does
    const plain = await measure(false)
    const interned = await measure(true)
    expect(plain - interned).toBeGreaterThan(5_000_000)
  })

  it('retains at least 40% less heap for 6,000 decoded records than decoding them without it', async () => {
    const texts = Array.from({ length: 6000 }, (_, i) => recordText(i))
    const measure = async (interned: boolean): Promise<number> => {
      for (let settle = 0; settle < 3; settle += 1) {
        heapAfterGc()
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      const before = heapAfterGc()
      const held = texts.map((text) => (interned ? internStrings(JSON.parse(text) as Record<string, unknown>) : (JSON.parse(text) as Record<string, unknown>)))
      await new Promise((resolve) => setTimeout(resolve, 5))
      const retained = heapAfterGc() - before
      expect(held).toHaveLength(6000)
      return retained
    }
    const plain = await measure(false)
    const interned = await measure(true)
    expect(interned).toBeLessThan(plain * 0.6)
  })
})
