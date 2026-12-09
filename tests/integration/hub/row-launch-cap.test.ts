// docketship#2273: the thread cap and the start queue for the launch verbs other than Start, and two launch rules the bridge route's tests pinned
// (launch-ops-max-threads.test.ts, launch-focus-rule.test.ts, epic-launch-key.test.ts). The queue is the bridges' shared store; the agent is a raw WebSocket client.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readSharedLedger } from '../../../packages/hub/src/index.ts'
import { START_QUEUE_SET, queueKeysOf } from '../../../src/launch/shared-start-queue.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { REPO, issue, keyOf, rig, stopRigs, verb, post, type Answer, type Rig } from '../../helpers/hub-rig.js'

// A rig starts a hub and two agent sockets; a busy machine can take several seconds for that.
vi.setConfig({ testTimeout: 30_000 })
afterEach(stopRigs)

const redPr: MirrorPr = { number: 91, title: 'feat: widgets', state: 'open', draft: false, headSha: 'a'.repeat(40), headRef: 'feature/widgets', baseRef: 'develop', updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure' }
const ghFake = { run: async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => ({ stdout: args.join(' ').includes('/check-runs') ? JSON.stringify({ check_runs: [] }) : JSON.stringify({ head: { sha: 'prheadsha' } }), stderr: '' }) }
const PR = `pr:${REPO}#91`
const queued = async (r: Rig): Promise<string[]> => queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))

describe('launch ops that open a thread respect maxThreads (ported)', () => {
  // Story 8 runs on beta, so a cap of 1 is full.
  it('queues Fix on a red PR while maxThreads threads run, and sends no launch', async () => {
    const r = await rig({ maxThreads: 1, prs: [redPr], gh: ghFake })
    const res = await post(r, PR, 'fix')
    expect(res.status, await res.clone().text()).toBe(200)
    expect(r.machines.beta?.launches).toEqual([])
    expect(await queued(r)).toEqual([PR])
  })

  it('queues Thread on this on a row with no thread while maxThreads threads run', async () => {
    const r = await rig({ maxThreads: 1 })
    expect((await verb(r, 7, 'thread-on-this')).status).toBe(200)
    expect(r.machines.beta?.launches).toEqual([])
    expect(await queued(r)).toEqual([keyOf(7)])
  })

  it('launches Fix below the cap', async () => {
    const r = await rig({ maxThreads: 2, prs: [redPr], gh: ghFake })
    expect((await post(r, PR, 'fix')).status).toBe(200)
    expect(r.machines.beta?.launches).toHaveLength(1)
    expect(await queued(r)).toEqual([])
  })
})

describe('a press over the cap does not wait for the start slot (ported)', () => {
  /** A rig whose agent holds its first launch answer until `release` runs. */
  async function held(options: Parameters<typeof rig>[0]) {
    const r = await rig({ ...options, betaThreads: [], venusThreads: [] })
    let release: (answer: Answer) => void = () => undefined
    const first = new Promise<Answer>((resolve) => { release = resolve })
    r.machines.beta!.answer = (command, n) => (n === 1 ? first : { threadId: command.threadId ?? `thr-new-${n}` })
    return { r, release: () => release({ threadId: 't-first' }) }
  }
  const launching = async (r: Rig): Promise<void> => {
    for (let attempt = 0; attempt < 100 && (r.machines.beta?.launches.length ?? 0) === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(r.machines.beta?.launches).toHaveLength(1)
  }

  it('answers a second Start while the first Start is still launching, under a cap of 1, and queues it', async () => {
    const { r, release } = await held({ maxThreads: 1 })
    const firstPress = verb(r, 7, 'start')
    await launching(r)
    try {
      const second = await verb(r, 9, 'start')
      expect(second.status, await second.clone().text()).toBe(200)
      expect(r.machines.beta?.launches).toHaveLength(1)
      expect(await queued(r)).toEqual([keyOf(9)])
    } finally {
      release()
      await firstPress
    }
  })

  it('answers Fix while a Start is still launching, under a cap of 1, and queues it', async () => {
    const { r, release } = await held({ maxThreads: 1, prs: [redPr], gh: ghFake })
    const firstPress = verb(r, 7, 'start')
    await launching(r)
    try {
      const second = await post(r, PR, 'fix')
      expect(second.status, await second.clone().text()).toBe(200)
      expect(r.machines.beta?.launches).toHaveLength(1)
      expect(await queued(r)).toEqual([PR])
    } finally {
      release()
      await firstPress
    }
  })
})

describe('launches stay in the background (docketship#574 ported)', () => {
  it('sends the agent a launch and no open command for any launch verb', async () => {
    const parked = '## Done when\n- [ ] it works\n\n## Parked\n\n- Which cap?\n'
    const r = await rig({
      issues: [issue(1001, { body: parked }), issue(1002, { labels: [{ name: 'story' }, { name: 'approved' }, { name: 'needs-review' }] }), issue(1003, { labels: [{ name: 'story' }, { name: 'approved' }, { name: 'on-hold' }] }), issue(1004), issue(1005)],
      prs: [redPr], gh: ghFake, maxThreads: 10, betaThreads: [], venusThreads: [],
    })
    const presses: Array<[string, string, unknown]> = [[keyOf(1005), 'start', {}], [keyOf(1001), 'answer', {}], [keyOf(1002), 'review', {}], [keyOf(1003), 'unblock', {}], [keyOf(1004), 'thread-on-this', {}], [PR, 'fix', {}]]
    for (const [key, name, body] of presses) expect((await post(r, key, name, body)).status, name).toBe(200)
    expect(r.machines.beta?.launches).toHaveLength(presses.length)
    expect(r.machines.beta?.inbox.filter((m) => m.kind !== 'launch')).toEqual([])
  })
})

describe('a launch on an epic row (#315 review fix 2 ported)', () => {
  // The bridge's route also showed the epic row `busy` / `starting` after the launch; the hub's row stays idle (a HUB GAP, not asserted here).
  it('records the launch under the epic key', async () => {
    const epic = issue(1, { title: 'Epic one', labels: [{ name: 'epic' }] })
    delete (epic as { parent?: unknown }).parent
    const r = await rig({ issues: [epic, issue(7)], betaThreads: [], venusThreads: [] })
    const key = `epic:${REPO}#1`
    const res = await post(r, key, 'thread-on-this')
    expect(res.status, await res.clone().text()).toBe(200)
    expect(r.machines.beta?.launches).toHaveLength(1)
    const shared = await readSharedLedger(r.raw, () => undefined)
    expect(shared.launches.map((l) => l.subjectKey)).toEqual([key])
    expect(((await res.json()) as { key: string }).key).toBe(key)
  })
})
