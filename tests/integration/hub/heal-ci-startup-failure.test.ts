// reqts/self-healing.md invariant `ci-startup-failure`: on 2026-11-09 GitHub Actions ended every workflow run of PRs #2696 to #2698 as `failure` with zero jobs. A `check_suite completed` delivery
// names the head sha; the hub lists that sha's runs, and a failed run with no jobs is rerun once through the hub's `gh`. No test reaches a real `gh`.
import { describe, expect, it, vi } from 'vitest'
import { createCiStartupFailure } from '../../../packages/hub/src/ci-startup-failure.ts'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { healRig } from '../../helpers/hub-heal-rig.ts'
import { REPO } from '../../helpers/runtime-fixtures.ts'

const SHA = 'a'.repeat(40)
interface RunSpec {
  id: number
  conclusion: string
  jobs: number
}

async function rig(over: { runs?: RunSpec[]; holds?: boolean } = {}) {
  const heal = await healRig()
  const calls: string[][] = []
  const runs = over.runs ?? [{ id: 901, conclusion: 'failure', jobs: 0 }]
  const gh = {
    run: async (args: string[]) => {
      calls.push([...args])
      if (args[0] === 'api' && /\/actions\/runs\?head_sha=/.test(args[1] ?? '')) return { stdout: JSON.stringify({ workflow_runs: runs.map((r) => ({ id: r.id, conclusion: r.conclusion })) }), stderr: '' }
      const jobs = /\/actions\/runs\/(\d+)\/jobs/.exec(args[1] ?? '')
      if (args[0] === 'api' && jobs !== null) return { stdout: JSON.stringify({ total_count: runs.find((r) => r.id === Number(jobs[1]))?.jobs ?? 0 }), stderr: '' }
      return { stdout: '', stderr: '' }
    },
  }
  const check = createCiStartupFailure({ heal: heal.heal, gh, ...(over.holds === undefined ? {} : { holds: async () => over.holds as boolean }), warn: (m) => void heal.warns.push(m) })
  const writes = (): string[][] => calls.filter((c) => c[0] === 'run')
  return { heal, calls, check, writes }
}
const suite = (over: { conclusion?: string; pullRequests?: number[] } = {}) => ({ repo: REPO, headSha: SHA, conclusion: over.conclusion ?? 'failure', pullRequests: over.pullRequests ?? [7] })

describe('ci-startup-failure', () => {
  it('reruns a failed run that has zero jobs, once, with the PR as subject and the run as cause', async () => {
    const r = await rig()
    await r.check.onCheckSuiteCompleted(suite())
    expect(r.writes()).toEqual([['run', 'rerun', '901', '--repo', REPO]])
    expect(r.calls[0]).toEqual(['api', `repos/${REPO}/actions/runs?head_sha=${SHA}`])
    const heals = await r.heal.heals('ci-startup-failure')
    expect(heals).toHaveLength(1)
    expect(heals[0]).toMatchObject({ threadId: `pr:${REPO}#7`, key: 'run:901' })
  })

  it('reruns nothing for a failed run that ran jobs', async () => {
    const r = await rig({ runs: [{ id: 902, conclusion: 'failure', jobs: 3 }] })
    await r.check.onCheckSuiteCompleted(suite())
    expect(r.writes()).toEqual([])
  })

  it('reads nothing for a successful suite', async () => {
    const r = await rig()
    await r.check.onCheckSuiteCompleted(suite({ conclusion: 'success' }))
    expect(r.calls).toEqual([])
  })

  it('reruns only the zero-job run among several', async () => {
    const r = await rig({ runs: [{ id: 1, conclusion: 'failure', jobs: 2 }, { id: 2, conclusion: 'failure', jobs: 0 }, { id: 3, conclusion: 'success', jobs: 0 }] })
    await r.check.onCheckSuiteCompleted(suite())
    expect(r.writes()).toEqual([['run', 'rerun', '2', '--repo', REPO]])
  })

  it('reruns every zero-job run of one head in a single repair (the 24 h cap is per PR)', async () => {
    const r = await rig({ runs: [{ id: 11, conclusion: 'failure', jobs: 0 }, { id: 12, conclusion: 'failure', jobs: 0 }] })
    await r.check.onCheckSuiteCompleted(suite())
    expect(r.writes()).toEqual([['run', 'rerun', '11', '--repo', REPO], ['run', 'rerun', '12', '--repo', REPO]])
    expect(await r.heal.heals('ci-startup-failure')).toHaveLength(1)
  })

  it('makes no second rerun of one run on a second delivery', async () => {
    const r = await rig()
    await r.check.onCheckSuiteCompleted(suite())
    await r.check.onCheckSuiteCompleted(suite())
    expect(r.writes()).toHaveLength(1)
  })

  it('writes nothing when the hub does not hold the github lease', async () => {
    const r = await rig({ holds: false })
    await r.check.onCheckSuiteCompleted(suite())
    expect(r.calls).toEqual([])
  })

  it('does nothing for a suite on no PR', async () => {
    const r = await rig()
    await r.check.onCheckSuiteCompleted(suite({ pullRequests: [] }))
    expect(r.calls).toEqual([])
  })

  it('logs and does not throw when gh fails', async () => {
    const heal = await healRig()
    const check = createCiStartupFailure({ heal: heal.heal, gh: { run: async () => { throw new Error('boom') } }, warn: (m) => void heal.warns.push(m) })
    await expect(check.onCheckSuiteCompleted(suite())).resolves.toBeUndefined()
    expect(heal.warns.some((w) => w.includes('ci-startup-failure') && w.includes('boom'))).toBe(true)
  })

  it('reruns through the hub github delivery of a check_suite completed payload', async () => {
    const r = await rig()
    const github = createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onCheckSuiteCompleted: (s) => r.check.onCheckSuiteCompleted(s) })
    await github.applyDelivery({
      type: 'delivery', id: 'd-suite', repo: REPO, event: 'check_suite', updatedAt: '2026-11-09T18:12:00Z',
      state: { action: 'completed', check_suite: { id: 5, conclusion: 'failure', head_sha: SHA, pull_requests: [{ number: 7 }], app: { slug: 'github-actions' } } },
    })
    await vi.waitFor(() => expect(r.writes()).toHaveLength(1))
  })
})
