import { concurrentIssue } from '../helpers/fakes/concurrent-issue.js'
import { describe, expect, it, vi } from 'vitest'
import { executeDoneCheck, type DoneCheckIo } from '../../src/done-check/done-check.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { sourceReply, type SourceFixture } from '../helpers/done-check-source.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#4377: a closing reference that names another repository is not an issue of the PR's repository. done-check reads, comments on and patches only references of the PR's own repo.

const SHA = 'a'.repeat(39) + '1'
const MERGE = 'b'.repeat(39) + '2'
const BODY = '## Done when\n\n- `cmd:` `./check.sh` exits 0\n\n## Handoff\n\n- [ ] `./check.sh`\n'
const here = (number: number) => ({ number, repository: { name: 'r', owner: { login: 'o' } } })
const elsewhere = (number: number) => ({ number, repository: { name: 'other', owner: { login: 'x' } } })

function setup(closing: unknown[], sources: Record<number, SourceFixture>, prBody = '') {
  const calls: string[][] = []
  // docketship#432: the Handoff tick goes through `editBody`, which reads and writes `repos/<r>/issues/<n>` over REST.
  const restIssue = (args: readonly string[]): string | null => {
    const number = Number(/\/issues\/(\d+)$/.exec(String(args[1]))?.[1])
    const source = sources[number]
    return source === undefined ? null : (issues.get(number) ?? issues.set(number, concurrentIssue(source.body)).get(number)!).serve(args)?.stdout ?? null
  }
  const issues = new Map<number, ReturnType<typeof concurrentIssue>>()
  const exec = vi.fn(async (_command: string) => ({ code: 0 as number | null, output: 'ok' }))
  const dir = tmpDir('done-check-cross-repo-')
  const io: DoneCheckIo = {
    gh: fakeGitHub({
      run: (args) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: SHA, mergeCommit: { oid: MERGE }, body: prBody, closingIssuesReferences: closing })
        return sourceReply(args, { ...sources, 9: { body: prBody } }) ?? restIssue(args) ?? ''
      },
    }),
    checkout: async () => ({ dir, cleanup: async () => {} }),
    checkoutAt: async () => ({ dir, cleanup: async () => {} }),
    exec,
    nodeBinDir: () => '/usr/bin',
    pathExists: () => true,
    out: () => {},
    err: () => {},
  }
  return { io, calls, exec }
}

/** The owner/name/number of each GraphQL body read. */
const reads = (calls: string[][]): string[] =>
  calls.filter((c) => c[1] === 'graphql').map((c) => ['owner', 'name', 'number'].map((k) => c.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1)).join('/'))

describe('done-check closing references in another repository (docketship#4377)', () => {
  it('reads no issue for a reference to another repo, and the PR body stands in', async () => {
    const { io, calls, exec } = setup([elsewhere(7)], { 7: { body: BODY } }, '## Done when\n\n- `cmd:` `./own.sh` exits 0\n')
    const run = await executeDoneCheck(['o/r', '9'], io)
    expect(reads(calls)).toEqual(['o/r/9'])
    expect(exec).toHaveBeenCalledTimes(1)
    expect(String(exec.mock.calls[0]?.[0])).toContain('./own.sh')
    expect(run.outcome?.closingIssueNumbers).toEqual([])
  })

  it('reads only the same-repo reference when a PR closes one of each', async () => {
    const { io, calls } = setup([elsewhere(7), here(8)], { 7: { body: '## Done when\n\n- `cmd:` `./foreign.sh` exits 0\n' }, 8: { body: BODY } })
    const run = await executeDoneCheck(['o/r', '9'], io)
    expect(reads(calls)).toEqual(['o/r/8'])
    expect(run.outcome?.closingIssueNumbers).toEqual([8])
  })

  it('--at patches the Handoff of the same-repo issue and never the same number as the foreign one', async () => {
    const { io, calls } = setup([elsewhere(7), here(8)], { 7: { body: BODY }, 8: { body: BODY } })
    const run = await executeDoneCheck(['o/r', '9', '--at', MERGE], io)
    expect(run.code).toBe(0)
    expect(reads(calls)).toEqual(['o/r/8'])
    const patched = calls.filter((c) => c[0] === 'api' && c.includes('PATCH')).map((c) => c[1])
    expect(patched).toEqual(['repos/o/r/issues/8'])
    expect(run.outcome?.closingIssueNumbers).toEqual([8])
  })

  it('treats a reference with no repository field as the PR repo', async () => {
    const { io, calls } = setup([{ number: 8 }], { 8: { body: BODY } })
    await executeDoneCheck(['o/r', '9'], io)
    expect(reads(calls)).toEqual(['o/r/8'])
  })
})
