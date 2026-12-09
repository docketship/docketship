// docketship#4685 at the agent boundary: a hub `check` command of kind `batch-check` runs the candidate sha's batch checks on the checkout, and a `check-abort` ends that run.
import { describe, expect, it } from 'vitest'
import { createT3Commands, type CheckRuns, type T3CommandClient } from '../../../packages/agent/src/index.js'
import type { BatchCheckRun } from '../../../src/launch/batch-check.js'

const REPO = 'docketship/docketship'
const SHA = 'c'.repeat(40)

function commandsWith(checks: CheckRuns | undefined) {
  const commands = createT3Commands({ client: {} as T3CommandClient, newId: () => 'gen', openThread: async () => {}, environmentId: () => null, ...(checks === undefined ? {} : { checks }) })
  let n = 0
  return {
    check: (sha = SHA, pr = 4690) => commands.run({ v: 1, kind: 'check', requestId: `req-${(n += 1)}`, check: 'batch-check', repo: REPO, pr, sha }, new Map()),
    abort: (sha = SHA, pr = 4690) => commands.run({ v: 1, kind: 'check-abort', requestId: `req-${(n += 1)}`, repo: REPO, pr, sha }, new Map()),
  }
}

describe('the agent runs a batch-check command', () => {
  it('runs the batch checks of the sha in the repo checkout and reports the run', async () => {
    const seen: Array<{ repo: string; sha: string; repoDir: string }> = []
    const run: BatchCheckRun = { passed: true, sha: SHA, description: '3 batch checks passed', results: [] }
    const r = commandsWith({ checkoutFor: () => '/work/docketship', run: async () => { throw new Error('a batch is not a done-check') }, runBatch: async (input) => { seen.push(input); return run } })
    const reply = await r.check()
    expect(seen).toEqual([{ repo: REPO, sha: SHA, repoDir: '/work/docketship' }])
    expect(reply).toEqual({ check: { passed: true, code: 0, sha: SHA, description: '3 batch checks passed', comment: null, closingIssueNumbers: [] } })
  })

  it('reports a red run as not passed, with the checks that did not pass', async () => {
    const r = commandsWith({ checkoutFor: () => '/work/docketship', run: async () => { throw new Error('unused') }, runBatch: async () => ({ passed: false, sha: SHA, description: 'not passing: batch/test', results: [] }) })
    const reply = await r.check()
    expect(reply).toMatchObject({ check: { passed: false, code: 1, description: 'not passing: batch/test' } })
  })

  it('ends the run a check-abort names, and fails its command', async () => {
    let signal: AbortSignal | undefined
    const r = commandsWith({
      checkoutFor: () => '/work/docketship',
      run: async () => { throw new Error('unused') },
      runBatch: (_input, s) => new Promise<BatchCheckRun>((_resolve, reject) => { signal = s; s?.addEventListener('abort', () => reject(s.reason)) }),
    })
    const running = r.check()
    const failed = expect(running).rejects.toMatchObject({ code: 'internal' })
    for (let i = 0; i < 100 && signal === undefined; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(signal?.aborted).toBe(false)
    await expect(r.abort()).resolves.toEqual({})
    await failed
    expect(signal?.aborted).toBe(true)
  })

  it('fails with invalid on an agent whose checkout runner cannot run a batch', async () => {
    const r = commandsWith({ checkoutFor: () => '/work/docketship', run: async () => { throw new Error('unused') } })
    await expect(r.check()).rejects.toMatchObject({ code: 'invalid' })
  })

  it('fails with not-found when the machine has no checkout of the repo', async () => {
    const r = commandsWith({ checkoutFor: () => undefined, run: async () => { throw new Error('unused') }, runBatch: async () => { throw new Error('unused') } })
    await expect(r.check()).rejects.toMatchObject({ code: 'not-found' })
  })
})
