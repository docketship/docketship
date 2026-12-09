// docketship#2053: threadState (the table) equals `work` (src/core/work.ts) on every input the repo's tests give `work`, plus a generated sweep.
// tests/fixtures/thread-table/captured-thread-inputs.jsonl holds 116 of the 2719 distinct inputs a temporary wrapper around `work` recorded on 2026-11-05 while the
// tests that import src/core/work.ts ran (96 files, 2513 tests): at most two per row and result shape, trimmed to the fields `work` reads (the nudge records of
// bound threads, the story issue's parked bullets, labels, report and children, and the threads a bound thread or launch names).
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { describe, expect, it } from 'vitest'
import { THREAD_ROWS, evaluateThread, threadStateName, type ThreadFactsInput } from '../../../packages/core/src/index.ts'
import type { AutomationRecord, LaunchRecord, SourceProblem, ThreadFacts } from '../../../src/core/model.js'
import { work } from '../../../src/core/work.js'
import { facts, now, run, sweepInputs, thread } from './helpers.ts'
import { SWEEP_TIMEOUT_MS } from '../../helpers/sweep-timeout.ts'

interface Captured {
  subject: string;
  bound: ThreadFacts[];
  allThreads: Array<[string, ThreadFacts]>;
  launches: LaunchRecord[];
  automation: Array<Omit<AutomationRecord, 'value'>>;
  budgets: ThreadFactsInput['budgets'];
  policy: ThreadFactsInput['policy'];
  t3Problem: SourceProblem | null;
  unreachableEnvironments?: Array<[string, SourceProblem]>;
  foreignThreads?: string[];
  issue?: ThreadFactsInput['issue'];
  prs?: ThreadFactsInput['prs'];
  now: string;
}

const captured: Captured[] = readFileSync(new URL('../../fixtures/thread-table/captured-thread-inputs.jsonl', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Captured)

function fromCaptured(c: Captured): { input: ThreadFactsInput; at: Date } {
  const { allThreads, automation, unreachableEnvironments, foreignThreads, now: at, ...rest } = c
  return {
    input: {
      ...rest, allThreads: new Map(allThreads), automation: automation.map((a) => ({ value: null, ...a })),
      ...(unreachableEnvironments === undefined ? {} : { unreachableEnvironments: new Map(unreachableEnvironments) }),
      ...(foreignThreads === undefined ? {} : { foreignThreads: new Set(foreignThreads) }),
    },
    at: new Date(at),
  }
}

const reached = new Set<string>()

/** Full result equality with `work`, and the row that decided declares the state the result names. */
function compare(input: ThreadFactsInput, at: Date): void {
  const code = work({ ...input, now: at })
  const { row, work: decided } = evaluateThread(input, at)
  // isDeepStrictEqual is stricter than toEqual, so expect runs only where the cheap check finds a difference, and its verdict and diff stand (#2174).
  if (!isDeepStrictEqual(decided, code)) expect(decided).toEqual(code)
  if (threadStateName(decided) !== row.to) expect(threadStateName(decided)).toBe(row.to)
  reached.add(row.id)
}

describe('threadState equals work', () => {
  it('on every distinct input the existing tests give work (captured 2026-11-05), at least 100', () => {
    expect(captured.length).toBeGreaterThanOrEqual(100)
    for (const c of captured) {
      const { input, at } = fromCaptured(c)
      compare(input, at)
    }
    expect(reached.size).toBeGreaterThanOrEqual(20)
  })

  it('a failed run with a clock-only quota reset and a malformed requestedAt returns the same row from both, the reset unknown (docketship#2059)', () => {
    const input = facts([thread({ runs: [run('failed', { error: 'You hit your weekly limit. resets 8am', requestedAt: 'not a date' })] })])
    const code = work({ ...input, now })
    expect(code).toMatchObject({ kind: 'ended', ending: { kind: 'errored', reason: 'quota', lane: 'claude', resetAt: null } })
    compare(input, now)
  })

  it('on every combination of thread, launch and issue the sweep builds, each with a rotating nudge and T3 read, and every row is reached', () => {
    let count = 0
    const assertionsBefore = expect.getState().assertionCalls
    for (const input of sweepInputs()) {
      compare(input, now)
      count++
    }
    // #2174: a vitest expect costs about 1.4 µs, so expect runs only on a difference.
    expect(expect.getState().assertionCalls - assertionsBefore).toBeLessThan(10)
    expect(count).toBeGreaterThan(15_000)
    expect(count).toBeLessThan(60_000)
    expect([...reached].sort()).toEqual(THREAD_ROWS.map((r) => r.id).sort())
  }, SWEEP_TIMEOUT_MS)
})
