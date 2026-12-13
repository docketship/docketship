// docketship#167 at the agent boundary: a hub `check` command of kind `looks-done` dry-runs the named story's Done-when at the merge commit on the repo checkout and reports the findings.
import { describe, expect, it } from 'vitest'
import { createT3Commands, type CheckRuns, type T3CommandClient } from '../../../packages/agent/src/index.js'

const REPO = 'docketship/docketship'
const SHA = 'd'.repeat(40)
const REPORT = { passing: ['cmd: `./check.sh` exits 0'], failing: [], notRun: [], ownerOpen: [] }

function commandsWith(checks: CheckRuns | undefined) {
  const commands = createT3Commands({ client: {} as T3CommandClient, newId: () => 'gen', openThread: async () => {}, environmentId: () => null, ...(checks === undefined ? {} : { checks }) })
  let n = 0
  return {
    check: (over: Record<string, unknown> = {}) => commands.run({ v: 1, kind: 'check', requestId: `req-${(n += 1)}`, check: 'looks-done', repo: REPO, pr: 40, sha: SHA, story: 79, ...over } as never, new Map()),
  }
}

describe('the agent runs a looks-done command', () => {
  it('dry-runs the story at the merge commit in the repo checkout and reports the findings', async () => {
    const seen: Array<{ repo: string; story: number; pr: number; sha: string; repoDir: string }> = []
    const r = commandsWith({
      checkoutFor: () => '/work/docketship',
      run: async () => { throw new Error('a looks-done run is not a done-check') },
      looksDone: async (input) => { seen.push(input); return { kind: 'ran', report: REPORT, sha: SHA } },
    })
    const reply = await r.check()
    expect(seen).toEqual([{ repo: REPO, story: 79, pr: 40, sha: SHA, repoDir: '/work/docketship' }])
    expect(reply).toEqual({ check: { passed: true, code: 0, sha: SHA, description: '1 passed, 0 failed, 0 not run', comment: null, closingIssueNumbers: [], looksDone: REPORT } })
  })

  it('reports a story with a failing item as not passed', async () => {
    const r = commandsWith({ checkoutFor: () => '/work/docketship', run: async () => { throw new Error('unused') }, looksDone: async () => ({ kind: 'ran', report: { ...REPORT, failing: ['cmd: `./x` exits 0'] }, sha: SHA }) })
    expect(await r.check()).toMatchObject({ check: { passed: false, code: 1, looksDone: { failing: ['cmd: `./x` exits 0'] } } })
  })

  it('reports an untrusted body as a run that found nothing', async () => {
    const r = commandsWith({ checkoutFor: () => '/work/docketship', run: async () => { throw new Error('unused') }, looksDone: async () => ({ kind: 'untrusted' }) })
    expect(await r.check()).toMatchObject({ check: { passed: false, untrusted: true } })
  })

  it('fails with invalid when the command names no story', async () => {
    const r = commandsWith({ checkoutFor: () => '/work/docketship', run: async () => { throw new Error('unused') }, looksDone: async () => { throw new Error('unused') } })
    await expect(r.check({ story: undefined })).rejects.toMatchObject({ code: 'invalid' })
  })

  it('fails with invalid on an agent whose checkout runner cannot dry-run a story', async () => {
    const r = commandsWith({ checkoutFor: () => '/work/docketship', run: async () => { throw new Error('unused') } })
    await expect(r.check()).rejects.toMatchObject({ code: 'invalid' })
  })

  it('fails with not-found when the machine has no checkout of the repo', async () => {
    const r = commandsWith({ checkoutFor: () => undefined, run: async () => { throw new Error('unused') }, looksDone: async () => { throw new Error('unused') } })
    await expect(r.check()).rejects.toMatchObject({ code: 'not-found' })
  })
})
