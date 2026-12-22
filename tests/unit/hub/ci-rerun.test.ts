// The hub's CI rerun goes through an injected gh runner; no test spawns `gh`.
import { describe, expect, it } from 'vitest'
import { ciRerunWith } from '../../../packages/hub/src/ci-rerun.ts'

const gh = (runs: unknown[]) => {
  const calls: string[][] = []
  return {
    calls,
    port: {
      run: async (args: readonly string[]) => {
        calls.push([...args])
        return { stdout: args[0] === 'run' && args[1] === 'list' ? JSON.stringify(runs) : '', stderr: '', code: 0 } as never
      },
    },
  }
}

describe('hub CI rerun', () => {
  it('lists the runs of the head and reruns the failed jobs of each run that finished red, once each', async () => {
    const g = gh([
      { databaseId: 11, status: 'completed', conclusion: 'failure' },
      { databaseId: 12, status: 'completed', conclusion: 'success' },
      { databaseId: 13, status: 'in_progress', conclusion: null },
      { databaseId: 14, status: 'completed', conclusion: 'timed_out' },
    ])
    await ciRerunWith(g.port).rerunFailed('acme/widgets', 'sha-1')
    expect(g.calls).toEqual([
      ['run', 'list', '--repo', 'acme/widgets', '--commit', 'sha-1', '--json', 'databaseId,status,conclusion', '--limit', '50'],
      ['run', 'rerun', '11', '--failed', '--repo', 'acme/widgets'],
      ['run', 'rerun', '14', '--failed', '--repo', 'acme/widgets'],
    ])
  })

  it('reruns every job of a run cancelled on the head, which no push or Fix thread will ever rerun', async () => {
    const g = gh([
      { databaseId: 21, status: 'completed', conclusion: 'cancelled' },
      { databaseId: 22, status: 'completed', conclusion: 'success' },
    ])
    await ciRerunWith(g.port).rerunFailed('acme/widgets', 'sha-1')
    expect(g.calls.slice(1)).toEqual([['run', 'rerun', '21', '--repo', 'acme/widgets']])
  })

  it('throws, and reruns nothing, when no run on the head finished red', async () => {
    const g = gh([{ databaseId: 12, status: 'completed', conclusion: 'success' }, { databaseId: 13, status: 'in_progress', conclusion: null }])
    await expect(ciRerunWith(g.port).rerunFailed('acme/widgets', 'sha-1')).rejects.toThrow('no finished workflow run on sha-1 of acme/widgets failed')
    expect(g.calls).toHaveLength(1)
  })

  // Live, 2026-12-22: Retry CI on a held release answered "no finished workflow run ... failed" while develop's Pipeline was still running (it failed three seconds later), and on a repo with no workflow at all.
  describe('rerunRelease with nothing to rerun', () => {
    it('says the runs are still going when one is in progress on the head', async () => {
      const g = gh([{ databaseId: 31, status: 'in_progress', conclusion: null, workflowName: 'Pipeline' }, { databaseId: 32, status: 'completed', conclusion: 'success', workflowName: 'Other' }])
      await expect(ciRerunWith(g.port).rerunRelease('acme/widgets', 'abcdef1234567', 'ci')).rejects.toThrow('CI on abcdef1 of acme/widgets is still running (Pipeline), so there is no failed run to rerun yet')
      expect(g.calls).toHaveLength(1)
    })

    it('says the head has no workflow run when GitHub lists none', async () => {
      const g = gh([])
      await expect(ciRerunWith(g.port).rerunRelease('acme/widgets', 'abcdef1234567', 'ci')).rejects.toThrow('abcdef1 of acme/widgets has no workflow run, so there is nothing to rerun')
    })

    it('keeps the failed-run wording when every run finished green', async () => {
      const g = gh([{ databaseId: 33, status: 'completed', conclusion: 'success' }])
      await expect(ciRerunWith(g.port).rerunRelease('acme/widgets', 'abcdef1234567', 'ci')).rejects.toThrow('no finished workflow run on abcdef1 of acme/widgets failed')
    })
  })
})
