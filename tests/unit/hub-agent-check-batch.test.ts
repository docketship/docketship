// docketship#4685: the hub's `batch-check` run. It sends the check to the agent that holds the checkout and writes no automation record: a batch has no PR row, and the commit statuses the agent posts are its result.
import { describe, expect, it } from 'vitest'
import { createAgentCheck, type AgentCheckInput } from '../../packages/hub/src/agent-check.ts'

const SHA = 'd'.repeat(40)
const INPUT: AgentCheckInput = { check: 'batch-check', repo: 'docketship/docketship', pr: 4690, sha: SHA, machineId: 'machine-a', subject: 'batch:docketship/docketship:develop:b-1' }

function rig(options: { serves?: boolean; reply?: () => Promise<unknown> } = {}) {
  const sent: Array<{ machineId: string; payload: unknown; timeoutMs: number | undefined }> = []
  const aborted: unknown[] = []
  const records: unknown[] = []
  const claims: unknown[] = []
  const check = createAgentCheck({
    link: {
      serves: (_machine, kind) => options.serves !== false && (kind === 'check' || kind === 'check-abort'),
      checkOn: async (machineId, payload, timeoutMs) => {
        sent.push({ machineId, payload, timeoutMs })
        return (await (options.reply?.() ?? Promise.resolve({ check: { passed: true, code: 0, sha: SHA, description: '3 batch checks passed', comment: null, closingIssueNumbers: [] } }))) as never
      },
      checkAbortOn: async (_machineId, payload) => { aborted.push(payload); return {} },
    },
    automation: { record: async (...args: unknown[]) => void records.push(args) } as never,
    claims: { get: async (k: string) => { claims.push(k); return undefined }, set: async () => undefined, delete: async () => undefined, claimLease: async () => true, renewLease: async () => true } as never,
    newId: () => 'id',
    now: () => new Date('2026-11-29T00:00:00Z'),
    every: () => () => undefined,
  })
  return { check, sent, aborted, records, claims }
}

describe('a hub batch-check run', () => {
  it('sends the repo and candidate sha to the machine with a reply wait long enough for the checks, and returns the report', async () => {
    const r = rig()
    const report = await r.check.run(INPUT)
    expect(report.passed).toBe(true)
    expect(r.sent).toHaveLength(1)
    expect(r.sent[0]).toMatchObject({ machineId: 'machine-a', payload: { check: 'batch-check', repo: INPUT.repo, pr: 4690, sha: SHA } })
    expect(r.sent[0]?.timeoutMs).toBeGreaterThanOrEqual(45 * 60_000)
  })

  it('writes no automation record and takes no verify lease', async () => {
    const r = rig()
    await r.check.run(INPUT)
    expect(r.records).toEqual([])
    expect(r.claims).toEqual([])
  })

  it('writes no failed record when the agent fails the run, and rethrows it', async () => {
    const r = rig({ reply: async () => { throw new Error('the checkout was gone') } })
    await expect(r.check.run(INPUT)).rejects.toThrow('the checkout was gone')
    expect(r.records).toEqual([])
  })

  it('refuses a machine that does not serve check, before sending', async () => {
    const r = rig({ serves: false })
    await expect(r.check.run(INPUT)).rejects.toThrow(/does not serve/)
    expect(r.sent).toEqual([])
  })

  it('sends check-abort for a batch run in flight, so a dropped batch stops its checks', async () => {
    let finish: (value: unknown) => void = () => undefined
    const r = rig({ reply: () => new Promise((resolve) => { finish = resolve }) })
    const running = r.check.run(INPUT)
    await new Promise((resolve) => setTimeout(resolve, 5))
    await r.check.abort(INPUT)
    expect(r.aborted).toEqual([{ repo: INPUT.repo, pr: 4690, sha: SHA }])
    finish({ check: { passed: false, code: 1, sha: SHA, description: 'aborted', comment: null, closingIssueNumbers: [] } })
    await running
    await r.check.abort(INPUT)
    expect(r.aborted).toHaveLength(1)
  })
})
