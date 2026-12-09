// docketship#4685 (reqts/merge-batch.md): a repo whose `checks.batch` names are all run by the local runner (`src/launch/batch-check.ts`) gets that runner started on each candidate sha the lane builds, and stopped when the
// candidate's branch is deleted before the run ended. A repo whose names the runner does not know (an Actions job) never gets it.
import { describe, expect, it } from 'vitest'
import type { BatchCheckInput } from '../../../packages/hub/src/merge-batch.ts'
import type { RepoPolicy } from '../../../src/core/model.ts'
import { BATCH_POLICY, batchRig, headOf } from '../../helpers/batch-github-rig.ts'
import { MIN } from '../../helpers/runtime-fixtures.ts'

const LOCAL_POLICY: RepoPolicy = { ...BATCH_POLICY, checks: { batch: ['batch/typecheck', 'batch/lint', 'batch/test'] } }

function runnerRig(options: { run?: (input: BatchCheckInput) => Promise<unknown> } = {}) {
  const started: BatchCheckInput[] = []
  const stopped: BatchCheckInput[] = []
  const checkRunner = {
    run: async (input: BatchCheckInput) => {
      started.push(input)
      return options.run === undefined ? new Promise<void>(() => undefined) : options.run(input)
    },
    abort: async (input: BatchCheckInput) => void stopped.push(input),
  }
  return { started, stopped, checkRunner }
}

describe('the lane starts the local batch checks (docketship#4685)', () => {
  it('starts one run per built candidate, on its sha, naming the batch and its first PR', async () => {
    const { started, checkRunner } = runnerRig()
    const r = await batchRig({ policy: LOCAL_POLICY, checkRunner })
    await r.pass()
    expect(started).toEqual([])
    await r.advance(10 * MIN)
    const [batch] = await r.batches()
    expect(started).toEqual([{ repo: 'acme/app', sha: r.candidate(), pr: 7, subject: expect.stringMatching(new RegExp(`^batch:.*:${batch?.id}$`)) }])
    // A later pass and a delivery for another sha start nothing more.
    await r.pass()
    await r.checked('some-other-sha')
    expect(started).toHaveLength(1)
  })

  it('starts no run for a repo whose checks.batch names the local runner does not know', async () => {
    const { started, checkRunner } = runnerRig()
    const r = await batchRig({ policy: { ...LOCAL_POLICY, checks: { batch: ['batch/typecheck', 'integration'] } }, checkRunner })
    await r.pass()
    await r.advance(10 * MIN)
    expect(r.github.refCreates()).toHaveLength(1)
    expect(started).toEqual([])
  })

  it('starts no run when the hub has no check runner', async () => {
    const r = await batchRig({ policy: LOCAL_POLICY })
    await r.pass()
    await r.advance(10 * MIN)
    expect(r.github.refCreates()).toHaveLength(1)
    expect((await r.batches())[0]?.state.kind).toBe('testing')
  })

  it('aborts the run of a testing batch that is abandoned when a PR head is pushed', async () => {
    const { started, stopped, checkRunner } = runnerRig()
    const r = await batchRig({ policy: LOCAL_POLICY, checkRunner })
    await r.pass()
    await r.advance(10 * MIN)
    expect(stopped).toEqual([])
    r.github.push(8, headOf(8, 2))
    await r.pass()
    expect(r.github.refDeletes()).toHaveLength(1)
    expect(stopped).toEqual(started)
  })

  it('does not abort a run that ended before its branch was deleted', async () => {
    const { stopped, checkRunner } = runnerRig({ run: async () => ({ passed: true }) })
    const r = await batchRig({ policy: LOCAL_POLICY, checkRunner })
    await r.pass()
    await r.advance(10 * MIN)
    const candidate = r.candidate()
    r.github.candidateChecks = 'success'
    await r.checked(candidate)
    expect(r.github.refDeletes()).toHaveLength(1)
    expect(stopped).toEqual([])
  })

  it('warns, and keeps the batch testing, when the run cannot start', async () => {
    const { checkRunner } = runnerRig({ run: async () => { throw new Error('machine machine-a is offline') } })
    const r = await batchRig({ policy: LOCAL_POLICY, checkRunner })
    await r.pass()
    await r.advance(10 * MIN)
    await r.pass()
    expect(r.warnings.some((w) => w.includes('machine machine-a is offline'))).toBe(true)
    expect((await r.batches())[0]?.state.kind).toBe('testing')
  })
  it('after a hub restart, starts the run again for the same candidate sha while the checks are pending', async () => {
    const { started, checkRunner } = runnerRig()
    const r = await batchRig({ policy: LOCAL_POLICY, checkRunner })
    await r.pass()
    await r.advance(10 * MIN)
    expect(started).toHaveLength(1)
    const restarted = r.makeRunner()
    await restarted.pass()
    await restarted.settled()
    expect(started).toHaveLength(2)
    expect(started[1]?.sha).toBe(started[0]?.sha)
  })

  it('starts the run again after a rejection, at most twice per candidate sha', async () => {
    const { started, checkRunner } = runnerRig({ run: async () => { throw new Error('The agent disconnected before it replied') } })
    const r = await batchRig({ policy: LOCAL_POLICY, checkRunner })
    await r.pass()
    await r.advance(10 * MIN)
    expect(started).toHaveLength(1)
    await r.advance(60_000)
    expect(started).toHaveLength(2)
    await r.advance(60_000)
    expect(started).toHaveLength(3)
    await r.advance(60_000)
    await r.pass()
    expect(started).toHaveLength(3)
    expect(new Set(started.map((s) => s.sha)).size).toBe(1)
    expect((await r.batches())[0]?.state.kind).toBe('testing')
  })

  it('starts no second run while one is still running, after a restart or a later pass', async () => {
    const { started, checkRunner } = runnerRig()
    const r = await batchRig({ policy: LOCAL_POLICY, checkRunner })
    await r.pass()
    await r.advance(10 * MIN)
    await r.pass()
    await r.advance(60_000)
    expect(started).toHaveLength(1)
  })
})
