import { describe, expect, it } from 'vitest'
import { mergeStreamTails } from '../../../src/core/stream-tails.js'

// docketship#4239: stdout and stderr tails merge into one block of at most `limit` lines, neither stream emptying the other.
const nums = (prefix: string, from: number, to: number): string => Array.from({ length: to - from + 1 }, (_, i) => `${prefix} ${from + i}\n`).join('')

describe('mergeStreamTails', () => {
  it('returns both streams unchanged when they fit', () => {
    expect(mergeStreamTails('a\nb\n', 'c\n', 40)).toEqual({ text: 'a\nb\nc\n', droppedLines: 0 })
  })

  it('puts a stdout line that has no trailing newline on its own line before stderr', () => {
    expect(mergeStreamTails('count', 'err\n', 40).text).toBe('count\nerr\n')
  })

  it('keeps all 9 stdout lines and the last 31 stderr lines when stderr alone overflows', () => {
    const merged = mergeStreamTails(nums('out', 1, 9), nums('err', 1, 72), 40)
    const lines = merged.text.trimEnd().split('\n')
    expect(lines).toHaveLength(40)
    expect(lines.slice(0, 9)).toEqual(Array.from({ length: 9 }, (_, i) => `out ${i + 1}`))
    expect(lines.at(-1)).toBe('err 72')
    expect(merged.droppedLines).toBe(41)
  })

  it('keeps all 40 stdout lines of a command with an empty stderr', () => {
    expect(mergeStreamTails(nums('line', 1, 40), '', 40)).toEqual({ text: nums('line', 1, 40), droppedLines: 0 })
  })

  it('splits 20 and 20 when both streams overflow the half', () => {
    const merged = mergeStreamTails(nums('out', 1, 40), nums('err', 1, 40), 40)
    const lines = merged.text.trimEnd().split('\n')
    expect(lines.filter((l) => l.startsWith('out'))).toHaveLength(20)
    expect(lines.filter((l) => l.startsWith('err'))).toHaveLength(20)
    expect(lines).toContain('out 40')
    expect(lines).toContain('err 40')
    expect(merged.droppedLines).toBe(40)
  })

  it('keeps all of a small stderr and the last lines of a large stdout', () => {
    const lines = mergeStreamTails(nums('out', 1, 60), 'warn\n', 40).text.trimEnd().split('\n')
    expect(lines).toHaveLength(40)
    expect(lines.at(-1)).toBe('warn')
    expect(lines.at(-2)).toBe('out 60')
  })
})
