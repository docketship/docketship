import { describe, expect, it } from 'vitest'
import type { AutomationRecord } from '../../../src/core/model.js'
import { formatVerifyValue, parseVerifyValue, verifyFeedbackText, verifyStepOf, VERIFY_TAIL_LINES, type VerifyPolicy } from '../../../src/core/verify-gate.js'

// docketship#4089 (reqts/policy-guards.md, "Verify gate on a settle"): the gate folds from `verify-gate` records of one thread; the step it names is pure.

const NOW = new Date('2026-11-25T12:00:00.000Z')
const MIN = 60_000
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString()
const POLICY: VerifyPolicy = { cmd: 'pnpm typecheck', timeoutMs: 10 * MIN }
const T = 'thread-1'

const gate = (claim: string, value: string, over: Partial<AutomationRecord> = {}): AutomationRecord => ({ threadId: T, rule: 'verify-gate', key: claim, value, at: ago(5 * MIN), ...over })
const feedback = (claim: string): AutomationRecord => ({ threadId: T, rule: 'verify-feedback', key: claim, value: null, at: ago(4 * MIN) })
const step = (claim: string, records: AutomationRecord[], verify: VerifyPolicy | null = POLICY) => verifyStepOf({ verify: verify ?? undefined, threadId: T, claim, records, now: NOW })

describe('record values', () => {
  it('round-trips each gate state', () => {
    const states = [
      { kind: 'running', attempt: 1, by: '2026-11-25T12:10:00.000Z' },
      { kind: 'running', attempt: 2, by: '2026-11-25T12:10:00.000Z' },
      { kind: 'passed', headSha: 'abc' },
      { kind: 'sent-back', headSha: 'abc', code: 1, cutLines: 0, tail: 'line 1\nline 2' },
      { kind: 'sent-back', headSha: 'abc', code: null, cutLines: 12, tail: 'x' },
      { kind: 'failed', headSha: 'abc', tail: 'boom' },
      { kind: 'failed', headSha: null, tail: '' },
      { kind: 'not-run', why: 'agent-offline' },
      { kind: 'not-run', why: 'no-worktree' },
      { kind: 'not-run', why: 'timeout' },
    ] as const
    for (const state of states) expect(parseVerifyValue(formatVerifyValue(state))).toEqual(state)
  })

  it('reads a sent-back value written before the exit code and cut count existed', () => {
    expect(parseVerifyValue('sent-back:abc\nerror TS2345')).toEqual({ kind: 'sent-back', headSha: 'abc', code: null, cutLines: 0, tail: 'error TS2345' })
  })

  it('reads an unknown value as no state', () => {
    expect(parseVerifyValue('passed')).toBeNull()
    expect(parseVerifyValue('nonsense:1')).toBeNull()
    expect(parseVerifyValue(null)).toBeNull()
  })
})

describe('verifyStepOf', () => {
  it('names none for a repo with no verify key, whatever the records hold', () => {
    expect(step('m1', [], null)).toEqual({ kind: 'none' })
    expect(step('m1', [gate('m1', 'failed:abc\nboom')], null)).toEqual({ kind: 'none' })
  })

  it('runs attempt 1 for a first done claim', () => {
    expect(step('m1', [])).toEqual({ kind: 'run', attempt: 1, previousSha: null })
  })

  it('settles on a pass recorded for this claim', () => {
    expect(step('m1', [gate('m1', 'passed:abc')])).toEqual({ kind: 'passed' })
  })

  it('waits while the run is inside its deadline and expires it after', () => {
    const by = (ms: number): string => new Date(NOW.getTime() + ms).toISOString()
    expect(step('m1', [gate('m1', `running:1:${by(MIN)}`)])).toEqual({ kind: 'wait' })
    expect(step('m1', [gate('m1', `running:1:${by(-MIN)}`)])).toEqual({ kind: 'expire', attempt: 1 })
  })

  it('sends the tail back once for a first failure, then waits for the thread', () => {
    const sent = gate('m1', formatVerifyValue({ kind: 'sent-back', headSha: 'abc', code: 3, cutLines: 7, tail: 'a\nb' }))
    expect(step('m1', [sent])).toEqual({ kind: 'feedback', text: verifyFeedbackText({ cmd: POLICY.cmd, tail: 'a\nb', code: 3, cutLines: 7 }), headSha: 'abc' })
    expect(step('m1', [sent, feedback('m1')])).toEqual({ kind: 'wait' })
  })

  it('runs attempt 2 for a new claim after a send-back, carrying the first head sha', () => {
    const sent = gate('m1', formatVerifyValue({ kind: 'sent-back', headSha: 'abc', code: 1, cutLines: 0, tail: 'a' }))
    expect(step('m2', [sent, feedback('m1')])).toEqual({ kind: 'run', attempt: 2, previousSha: 'abc' })
  })

  it('stops on a second failure and on a run that never happened', () => {
    expect(step('m2', [gate('m2', 'failed:def\nboom')])).toEqual({ kind: 'stop' })
    expect(step('m1', [gate('m1', 'not-run:agent-offline')])).toEqual({ kind: 'stop' })
  })

  it('stays stopped when the thread claims done again after a final failure', () => {
    expect(step('m3', [gate('m2', 'failed:def\nboom')])).toEqual({ kind: 'stop' })
  })

  it('retries from attempt 1 for a new claim after a run that never happened', () => {
    expect(step('m2', [gate('m1', 'not-run:agent-offline')])).toEqual({ kind: 'run', attempt: 1, previousSha: null })
  })
})

describe('verifyFeedbackText', () => {
  it('names the command and quotes the tail', () => {
    const text = verifyFeedbackText({ cmd: 'pnpm typecheck', tail: 'error TS2345', code: 1, cutLines: 0 })
    expect(text).toContain('pnpm typecheck')
    expect(text).toContain('error TS2345')
  })

  it('keeps the last 40 lines of a longer tail', () => {
    const tail = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n')
    const text = verifyFeedbackText({ cmd: 'x', tail, code: 1, cutLines: 0 })
    expect(VERIFY_TAIL_LINES).toBe(40)
    expect(text).toContain('line 100')
    expect(text).toContain('line 61')
    expect(text).not.toContain('line 60\n')
  })

  it('states what the command should do and what it did, for an exit code', () => {
    const text = verifyFeedbackText({ cmd: 'pnpm typecheck', tail: 'error TS2345', code: 1, cutLines: 0 })
    expect(text).toContain('Expected: `pnpm typecheck` exits 0.')
    expect(text).toContain('Saw: exit code 1.')
  })

  it('names the timeout when the run timed out', () => {
    const text = verifyFeedbackText({ cmd: 'pnpm typecheck', tail: '', code: null, timedOut: true, cutLines: 0 })
    expect(text).toContain('Saw: the command timed out')
    expect(text).not.toContain('exit code')
  })

  it('names a run with no exit code', () => {
    expect(verifyFeedbackText({ cmd: 'x', tail: '', code: null, cutLines: 0 })).toContain('Saw: no exit code')
  })

  it('says how many lines were cut before the tail', () => {
    expect(verifyFeedbackText({ cmd: 'x', tail: 'a', code: 1, cutLines: 213 })).toContain('213 earlier lines were cut')
    expect(verifyFeedbackText({ cmd: 'x', tail: 'a', code: 1, cutLines: 1 })).toContain('1 earlier line was cut')
    expect(verifyFeedbackText({ cmd: 'x', tail: 'a', code: 1, cutLines: 0 })).not.toContain('cut')
  })

  it('tells the thread to record the failure under Dead ends before it edits code', () => {
    const text = verifyFeedbackText({ cmd: 'x', tail: 'a', code: 1, cutLines: 0 })
    expect(text).toContain('## Dead ends')
    expect(text.indexOf('## Dead ends')).toBeLessThan(text.indexOf('fix the failure'))
    expect(text).toContain('Before you edit code')
  })
})
