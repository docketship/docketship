// docketship#4643: a post-merge run on a docketship merge waits while the running hub build does not contain the merge sha. The hub asks GitHub's compare endpoint for the build commit against the merge sha:
// `ahead` (the merge is newer) and `diverged` (the merge is not in the build's history) mean the build lacks it; `identical` and `behind` mean the build holds it.
import { describe, expect, it } from 'vitest'
import { buildLacksWith } from '../../../packages/hub/src/build-lacks.ts'

const MERGE = 'b'.repeat(40)

function harness(answer: string | Error) {
  const calls: string[][] = []
  const gh = {
    run: async (args: readonly string[]) => {
      calls.push([...args])
      if (answer instanceof Error) throw answer
      return { stdout: `${answer}\n`, stderr: '', code: 0 }
    },
  }
  return { calls, gh }
}

describe('buildLacksWith', () => {
  it.each([
    ['ahead', true],
    ['diverged', true],
    ['identical', false],
    ['behind', false],
  ])('reads compare status %s as lacks=%s', async (status, lacks) => {
    const { gh, calls } = harness(status)
    expect(await buildLacksWith(gh, 'abc1234', () => 'docketship/docketship')('docketship/docketship', MERGE)).toBe(lacks)
    expect(calls).toEqual([['api', `repos/docketship/docketship/compare/abc1234...${MERGE}`, '--jq', '.status']])
  })

  it('compares the repo name in any case', async () => {
    const { gh } = harness('ahead')
    expect(await buildLacksWith(gh, 'abc1234', () => 'docketship/docketship')('Docketship/Docketship', MERGE)).toBe(true)
  })

  it.each([[undefined], ['dev'], ['v0.1.1+3']])('judges the merge when the hub build id is %s, which names no commit', async (buildId) => {
    const { gh, calls } = harness('ahead')
    expect(await buildLacksWith(gh, buildId, () => 'docketship/docketship')('docketship/docketship', MERGE)).toBe(false)
    expect(calls).toEqual([])
  })

  it('judges the merge when GitHub answers no known status or fails', async () => {
    expect(await buildLacksWith(harness('weird').gh, 'abc1234', () => 'docketship/docketship')('docketship/docketship', MERGE)).toBe(false)
    expect(await buildLacksWith(harness(new Error('HTTP 404')).gh, 'abc1234', () => 'docketship/docketship')('docketship/docketship', MERGE)).toBe(false)
  })
})

// docketship#4780: the hub build holds no commit of another repo, so its deploy is read from that repo's GitHub deployments: the merge is deployed once one with a `success` status contains it.
describe('buildLacksWith for another repo (#4780)', () => {
  const MERGED_AT = '2026-11-28T22:12:10Z'
  const BEFORE = '1'.repeat(40)
  const EARLIER = 'e'.repeat(40)
  const LATER = '3'.repeat(40)
  interface Deployment { id: number; sha: string; created_at: string; states: string[]; compare?: string }
  const at = (id: number, sha: string, minute: string, states: string[], compare?: string): Deployment => ({ id, sha, created_at: `2026-11-28T22:${minute}:00Z`, states, ...(compare === undefined ? {} : { compare }) })

  function deployed(deployments: Deployment[] | Error) {
    const calls: string[] = []
    const gh = {
      run: async (args: readonly string[]) => {
        const path = args[1] ?? ''
        calls.push(path)
        if (deployments instanceof Error) throw deployments
        const answer = (stdout: string) => ({ stdout, stderr: '', code: 0 })
        if (path === 'repos/acme/app/deployments?per_page=100') return answer(JSON.stringify(deployments.map(({ id, sha, created_at }) => ({ id, sha, created_at }))))
        if (path === `repos/acme/app/commits/${MERGE}`) return answer(`${MERGED_AT}\n`)
        const compared = deployments.find((d) => path === `repos/acme/app/compare/${MERGE}...${d.sha}`)
        if (compared !== undefined) return answer(`${compared.compare ?? 'diverged'}\n`)
        const held = deployments.find((d) => path === `repos/acme/app/deployments/${d.id}/statuses?per_page=100`)
        if (held !== undefined) return answer(JSON.stringify(held.states.map((state) => ({ state }))))
        throw new Error(`unexpected gh api ${path}`)
      },
    }
    // The hub build id plays no part: it names no commit of another repo.
    return { calls, lacks: () => buildLacksWith(gh, undefined, () => 'docketship/docketship')('acme/app', MERGE) }
  }

  it('lacks the merge while no deployment that contains it has succeeded', async () => {
    const { lacks } = deployed([
      at(3, LATER, '25', ['in_progress'], 'ahead'),
      at(2, MERGE, '24', ['error', 'in_progress']),
      at(1, EARLIER, '13', ['success'], 'behind'),
    ])
    expect(await lacks()).toBe(true)
  })

  it.each(['ahead', 'identical'])('holds the merge once a deployment that compares %s has succeeded', async (compare) => {
    expect(await deployed([at(2, LATER, '30', ['success'], compare)]).lacks()).toBe(false)
  })

  it('holds the merge when the deployment of the merge commit itself succeeded and a later one made it inactive', async () => {
    const { lacks, calls } = deployed([at(2, MERGE, '30', ['inactive', 'success'])])
    expect(await lacks()).toBe(false)
    expect(calls.filter((c) => c.includes('/compare/'))).toEqual([])
  })

  it('asks nothing about a deployment created before the merge commit, and compares one sha once', async () => {
    const { lacks, calls } = deployed([
      at(4, LATER, '40', ['failure'], 'ahead'),
      at(3, LATER, '35', ['failure'], 'ahead'),
      { id: 2, sha: BEFORE, created_at: '2026-11-28T21:00:00Z', states: ['success'] },
    ])
    expect(await lacks()).toBe(true)
    expect(calls.filter((c) => c.includes('/compare/'))).toEqual([`repos/acme/app/compare/${MERGE}...${LATER}`])
    expect(calls.filter((c) => c.includes('deployments/2/'))).toEqual([])
  })

  it('judges the run in a repo that records no deployment, where a wait would never end', async () => {
    const { lacks, calls } = deployed([])
    expect(await lacks()).toBe(false)
    expect(calls).toEqual(['repos/acme/app/deployments?per_page=100'])
  })

  it('judges the run when the deployments read fails', async () => {
    expect(await deployed(new Error('HTTP 403')).lacks()).toBe(false)
  })
})
