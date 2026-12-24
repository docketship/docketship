// docketship#363 at the agent boundary: one agent machine runs at most `maxConcurrentChecks` done-check runs at once (default 2), and a run over the cap waits for a free slot.
// The runs here go through the real `createT3Commands().run`; only the check runner behind it is fake.
import { describe, expect, it } from 'vitest'
import { createT3Commands, type CheckRuns, type T3CommandClient } from '../../../packages/agent/src/index.js'
import type { DoneCheckRun } from '../../../src/done-check/done-check.js'

const REPO = 'acme/app'
const sha = (pr: number): string => String(pr).repeat(40).slice(0, 40)

const FINISHED: DoneCheckRun = { code: 0, outcome: null } as unknown as DoneCheckRun

/** A check runner whose runs stay open until the test finishes them, and that counts how many are open at once. */
function rig(maxConcurrentChecks?: number) {
  const open = new Map<number, () => void>()
  const order: number[] = []
  let peak = 0
  const checks: CheckRuns = {
    checkoutFor: () => '/work/app',
    run: (_check, input, signal) =>
      new Promise<DoneCheckRun>((resolve, reject) => {
        order.push(input.pr)
        open.set(input.pr, () => {
          open.delete(input.pr)
          resolve(FINISHED)
        })
        peak = Math.max(peak, open.size)
        signal?.addEventListener('abort', () => {
          open.delete(input.pr)
          reject(signal.reason)
        })
      }),
  }
  const commands = createT3Commands({
    client: {} as T3CommandClient,
    newId: () => 'gen',
    openThread: async () => {},
    environmentId: () => null,
    checks,
    ...(maxConcurrentChecks === undefined ? {} : { maxConcurrentChecks }),
  })
  let n = 0
  return {
    order,
    peak: (): number => peak,
    openPrs: (): number[] => [...open.keys()],
    check: (pr: number) => commands.run({ v: 1, kind: 'check', requestId: `req-${(n += 1)}`, check: 'done-check', repo: REPO, pr, sha: sha(pr) }, new Map()),
    abort: (pr: number) => commands.run({ v: 1, kind: 'check-abort', requestId: `req-${(n += 1)}`, repo: REPO, pr, sha: sha(pr) }, new Map()),
    finish: (pr: number): void => {
      const done = open.get(pr)
      if (done === undefined) throw new Error(`PR ${pr} has no open run`)
      done()
    },
    settle: async (): Promise<void> => {
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    },
  }
}

describe('docketship#363: the agent caps concurrent done-check runs', () => {
  it('runs at most two of three distinct-PR checks at once, then starts the third when one finishes', async () => {
    const r = rig()
    const runs = [r.check(1), r.check(2), r.check(3)]
    const settled = Promise.all(runs)
    await r.settle()

    expect(r.order).toEqual([1, 2])
    expect(r.openPrs()).toEqual([1, 2])

    r.finish(1)
    await r.settle()
    expect(r.order).toEqual([1, 2, 3])
    expect(r.openPrs().sort()).toEqual([2, 3])

    r.finish(2)
    r.finish(3)
    const results = await settled
    expect(results).toHaveLength(3)
    expect(r.peak()).toBe(2)
  })

  it('takes its cap from the maxConcurrentChecks option', async () => {
    const r = rig(1)
    const settled = Promise.all([r.check(1), r.check(2)])
    await r.settle()
    expect(r.openPrs()).toEqual([1])

    r.finish(1)
    await r.settle()
    expect(r.openPrs()).toEqual([2])
    r.finish(2)
    await settled
    expect(r.peak()).toBe(1)
  })

  it('a check-abort of a run still waiting for a slot fails it as internal and never starts it', async () => {
    const r = rig(1)
    const first = r.check(1)
    const waiting = r.check(2)
    const failed = expect(waiting).rejects.toMatchObject({ code: 'internal', message: expect.stringMatching(/acme\/app#2 was aborted/) })
    await r.settle()
    expect(r.openPrs()).toEqual([1])

    await expect(r.abort(2)).resolves.toEqual({})
    await failed

    r.finish(1)
    await first
    await r.settle()
    expect(r.order).toEqual([1])
  })

  it('frees the slot of a run that failed, so the next waiting run starts', async () => {
    const r = rig(1)
    const first = r.check(1)
    const second = r.check(2)
    const failed = expect(first).rejects.toMatchObject({ code: 'internal' })
    await r.settle()

    await r.abort(1)
    await failed
    await r.settle()
    expect(r.openPrs()).toEqual([2])
    r.finish(2)
    await second
  })
})
