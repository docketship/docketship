// docketship#2865 at the agent boundary: a hub `check-abort` command ends the done-check run it names on the real command handler, and does nothing for a run that is not in flight.
// The hub side (a fake agent sees one `check-abort`) is tested in tests/integration/hub/agent-check.test.ts; this file runs the agent's own `createT3Commands().run`.
import { describe, expect, it } from 'vitest'
import { createT3Commands, type CheckRuns, type T3CommandClient } from '../../../packages/agent/src/index.js'
import type { DoneCheckRun } from '../../../src/done-check/done-check.js'

const REPO = 'acme/app'
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

/** A check runner whose runs never finish on their own: each one rejects with the abort reason when its signal fires. */
function rig() {
  const signals: Array<{ sha: string; signal: AbortSignal }> = []
  const checks: CheckRuns = {
    checkoutFor: () => '/work/app',
    run: (_check, input, signal) =>
      new Promise<DoneCheckRun>((_resolve, reject) => {
        if (signal === undefined) return
        signals.push({ sha: input.sha, signal })
        signal.addEventListener('abort', () => reject(signal.reason))
      }),
  }
  const commands = createT3Commands({ client: {} as T3CommandClient, newId: () => 'gen', openThread: async () => {}, environmentId: () => null, checks })
  let n = 0
  const requestId = (): string => `req-${(n += 1)}`
  return {
    signals,
    check: (sha: string, pr = 7) => commands.run({ v: 1, kind: 'check', requestId: requestId(), check: 'done-check', repo: REPO, pr, sha }, new Map()),
    abort: (sha: string, pr = 7) => commands.run({ v: 1, kind: 'check-abort', requestId: requestId(), repo: REPO, pr, sha }, new Map()),
    commands,
    signalOf: (sha: string): AbortSignal => {
      const hit = signals.find((s) => s.sha === sha)
      if (hit === undefined) throw new Error(`no run started for ${sha}`)
      return hit.signal
    },
    started: async (count: number): Promise<void> => {
      for (let i = 0; i < 200 && signals.length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
      expect(signals).toHaveLength(count)
    },
  }
}

describe('docketship#2865: the agent\'s check-abort command', () => {
  it('aborts the done-check run it names, fails that run\'s check command, and replies {}', async () => {
    const r = rig()
    const running = r.check(SHA_A)
    const failed = expect(running).rejects.toMatchObject({ code: 'internal', message: expect.stringMatching(/acme\/app#7 was aborted/) })
    await r.started(1)
    expect(r.signalOf(SHA_A).aborted).toBe(false)

    await expect(r.abort(SHA_A)).resolves.toEqual({})

    await failed
    expect(r.signalOf(SHA_A).aborted).toBe(true)
  })

  it('replies {} for a repo#pr@sha with no run in flight and aborts no other run', async () => {
    const r = rig()
    const other = r.check(SHA_B, 8)
    const otherFailed = expect(other).rejects.toMatchObject({ code: 'internal' })
    await r.started(1)

    // Never started here, a different sha of the running PR, and the running sha under another PR number.
    await expect(r.abort(SHA_A)).resolves.toEqual({})
    await expect(r.abort(SHA_A, 8)).resolves.toEqual({})
    await expect(r.abort(SHA_B, 7)).resolves.toEqual({})
    expect(r.signalOf(SHA_B).aborted).toBe(false)

    // The run that was named is still in flight and still ends on its own abort.
    await expect(r.abort(SHA_B, 8)).resolves.toEqual({})
    await otherFailed
    expect(r.signalOf(SHA_B).aborted).toBe(true)
  })

  it('replies {} for a run that already ended, and a second abort of the same run changes nothing', async () => {
    const r = rig()
    const running = r.check(SHA_A)
    const failed = expect(running).rejects.toMatchObject({ code: 'internal' })
    await r.started(1)
    await r.abort(SHA_A)
    await failed

    await expect(r.abort(SHA_A)).resolves.toEqual({})
    expect(r.signals).toHaveLength(1)
  })

  it('fails invalid on an agent that runs no check command', async () => {
    const commands = createT3Commands({ client: {} as T3CommandClient, newId: () => 'gen', openThread: async () => {}, environmentId: () => null })
    await expect(commands.run({ v: 1, kind: 'check-abort', requestId: 'r', repo: REPO, pr: 7, sha: SHA_A }, new Map())).rejects.toMatchObject({ code: 'invalid' })
  })
})
