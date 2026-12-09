import { describe, expect, it } from 'vitest'
import { runProgram } from '../../../src/adapters/process.ts'
import { RunError } from '../../../src/ports/types.ts'

// docketship#4039: a program that prints megabytes keeps only its last `tailLines` lines per stream, plus a count of the lines it dropped.

const LINES = 100_000
const BIG = 256 * 1024 * 1024
const printLines = `i=1; while [ $i -le ${LINES} ]; do echo "line $i"; i=$((i+1)); done`
const lastOf = (count: number, total: number): string => Array.from({ length: count }, (_, i) => `line ${total - count + 1 + i}`).join('\n') + '\n'

describe('runProgram with tailLines (#4039)', () => {
  it('keeps the last 40 lines of stdout and counts the rest', async () => {
    const done = await runProgram('/bin/sh', ['-c', printLines], { tailLines: 40, maxBuffer: BIG })
    expect(done.stdout).toBe(lastOf(40, LINES))
    expect(done.cutLines).toBe(LINES - 40)
  })

  it('keeps the same tail on the abortable path', async () => {
    const done = await runProgram('/bin/sh', ['-c', printLines], { tailLines: 40, maxBuffer: BIG, signal: new AbortController().signal })
    expect(done.stdout).toBe(lastOf(40, LINES))
    expect(done.cutLines).toBe(LINES - 40)
  })

  it('keeps an unterminated last line as a line', async () => {
    const done = await runProgram('/bin/sh', ['-c', 'printf "a\\nb\\nc\\nd"'], { tailLines: 2 })
    expect(done.stdout).toBe('c\nd')
    expect(done.cutLines).toBe(2)
  })

  it('cuts nothing when the output has at most tailLines lines', async () => {
    const done = await runProgram('/bin/sh', ['-c', 'printf "a\\nb\\n"'], { tailLines: 2 })
    expect(done.stdout).toBe('a\nb\n')
    expect(done.cutLines ?? 0).toBe(0)
  })

  it('keeps the tail of stderr, and the output of a failing program, on the RunError', async () => {
    const error = await runProgram('/bin/sh', ['-c', `${printLines} >&2; echo out; exit 3`], { tailLines: 40, maxBuffer: BIG }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(RunError)
    const failed = error as RunError
    expect(failed.code).toBe(3)
    expect(failed.stdout).toBe('out\n')
    expect(failed.stderr).toBe(lastOf(40, LINES))
    expect(failed.cutLines).toBe(LINES - 40)
  })

  // docketship#4373: done-check reads every line for the text an item says its command prints, the dropped ones too.
  it('passes every line of both streams to onLine, the dropped ones and an unterminated last line too', async () => {
    const seen: string[] = []
    const done = await runProgram('/bin/sh', ['-c', `${printLines}; printf 'last' >&2`], { tailLines: 2, maxBuffer: BIG, onLine: (line) => seen.push(line) })
    expect(done.stdout).toBe(lastOf(2, LINES))
    expect(seen).toHaveLength(LINES + 1)
    expect(seen.filter((line) => line !== 'last')).toEqual(lastOf(LINES, LINES).trimEnd().split('\n'))
    expect(seen).toContain('last')
  })

  it('still kills a stream that passes maxBuffer', async () => {
    const error = await runProgram('/bin/sh', ['-c', printLines], { tailLines: 40, maxBuffer: 64 * 1024 }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(RunError)
    expect((error as RunError).killed).toBe(true)
  })
})
