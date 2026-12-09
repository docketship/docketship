// docketship#4566: a repo's `pre_merge` command gates the merge lane. flux requires `scripts/merge-audit.sh <pr>` before an automatic merge; the lane merged 95 PRs without running it.
import { describe, expect, it } from 'vitest'
import { createMerger, MergeRefusedError } from '../../src/github-writes/merge-pr.js'
import { createPreMerge } from '../../src/github-writes/pre-merge.js'
import { PolicySchema } from '../../src/policy/keys.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { isMergeChecksRead, mergeChecksResponse } from '../helpers/merge-checks-gh.js'

const REPO = 'acme/widgets'
const HEAD = 'headsha1'
const TIP = 'basetip0000000000000000000000000000000001'
/** The lines of output a refusal carries. */
const PRE_MERGE_TAIL_LINES = 20
const REPO_FILE = 'pre_merge:\n  cmd: scripts/merge-audit.sh\n'

describe('PolicySchema pre_merge', () => {
  it('accepts a command with an optional timeout in minutes, and still rejects an unknown key', () => {
    expect(PolicySchema.safeParse({ pre_merge: { cmd: 'scripts/merge-audit.sh' } }).success).toBe(true)
    expect(PolicySchema.safeParse({ pre_merge: { cmd: 'scripts/merge-audit.sh', timeout: '5m' } }).success).toBe(true)
    expect(PolicySchema.safeParse({ pre_merge: { cmd: 'x', timeout: '8m' } }).success).toBe(true)
    expect(PolicySchema.safeParse({ pre_merge: { cmd: 'x', timeout: '9m' } }).success).toBe(false)
    expect(PolicySchema.safeParse({ pre_merge: { cmd: '' } }).success).toBe(false)
    expect(PolicySchema.safeParse({ pre_merge: { cmd: 'x', timeout: '90s' } }).success).toBe(false)
    expect(PolicySchema.safeParse({ pre_merge: { cmd: 'x', other: 1 } }).success).toBe(false)
  })
})

/** createPreMerge over a fake `gh` that answers the base tip and the repo file at that tip, a fake checkout and a fake shell. */
function rig(o: { file?: string | null; fileError?: string; tipError?: string; exec?: (command: string) => Promise<{ code: number | null; output: string; timedOut?: boolean }>; checkoutError?: string } = {}) {
  const calls: string[][] = []
  const events: string[] = []
  const execs: Array<{ command: string; cwd: string; env: Record<string, string>; timeoutMs: number }> = []
  const gh = fakeGitHub({
    run: (args) => {
      calls.push([...args])
      const joined = args.join(' ')
      if (joined.includes(`repos/${REPO}/branches/develop`)) {
        if (o.tipError !== undefined) throw new Error(o.tipError)
        return JSON.stringify({ commit: { sha: TIP } })
      }
      if (joined.includes(`repos/${REPO}/contents/.github/docketship.yml`)) {
        if (o.fileError !== undefined) throw new Error(o.fileError)
        if (o.file === null) throw new Error('gh: Not Found (HTTP 404)')
        return o.file ?? REPO_FILE
      }
      return ''
    },
  })
  const preMerge = createPreMerge({
    gh,
    checkoutAt: async (repo, sha) => {
      events.push(`checkout ${repo} ${sha}`)
      if (o.checkoutError !== undefined) throw new Error(o.checkoutError)
      return { dir: '/scratch/base', cleanup: async () => void events.push('cleanup') }
    },
    exec: async (command, opts) => {
      events.push('exec')
      execs.push({ command, ...opts })
      return (o.exec ?? (async () => ({ code: 0, output: 'audit ok' })))(command)
    },
  })
  return { preMerge, calls, events, execs }
}

const RUN = { repo: REPO, number: 91, base: 'develop', headSha: HEAD }

describe('createPreMerge', () => {
  it('names the repo on every gh read, so the hub picks that repo installation token (2026-11-28: every lane merge failed for 16 hours)', async () => {
    // The hub's readerGh throws 'A GitHub read needs a repo to pick its credential' on a run with no `repo`.
    const repos: Array<string | undefined> = []
    const gh = fakeGitHub({
      run: (args, opts) => {
        repos.push(opts?.repo)
        if (opts?.repo === undefined) throw new Error('A GitHub read needs a repo to pick its installation token')
        if (args.join(' ').includes('/branches/')) return JSON.stringify({ commit: { sha: TIP } })
        return REPO_FILE
      },
    })
    const preMerge = createPreMerge({
      gh,
      checkoutAt: async () => ({ dir: '/scratch/base', cleanup: async () => undefined }),
      exec: async () => ({ code: 0, output: 'audit ok' }),
    })
    await expect(preMerge(RUN)).resolves.toBeUndefined()
    expect(repos).toEqual([REPO, REPO])
  })

  it('runs the command with the PR number in a checkout of the base tip, and passes on exit 0', async () => {
    const { preMerge, execs, events } = rig()
    await expect(preMerge(RUN)).resolves.toBeUndefined()
    expect(execs).toEqual([expect.objectContaining({ command: 'scripts/merge-audit.sh 91', cwd: '/scratch/base', env: expect.objectContaining({ DOCKETSHIP_PR: '91', DOCKETSHIP_REPO: REPO, DOCKETSHIP_HEAD_SHA: HEAD }) })])
    expect(events).toEqual([`checkout ${REPO} ${TIP}`, 'exec', 'cleanup'])
  })

  it('reads the repo file and the checkout from the base branch tip, never from the PR head', async () => {
    const { preMerge, calls, events } = rig()
    await preMerge(RUN)
    const fileRead = calls.find((c) => c.join(' ').includes('/contents/.github/docketship.yml'))
    expect(fileRead?.join(' ')).toContain(`ref=${TIP}`)
    expect(fileRead?.join(' ')).not.toContain(HEAD)
    expect(events[0]).toBe(`checkout ${REPO} ${TIP}`)
    expect(events.join(' ')).not.toContain(HEAD)
  })

  it('runs nothing and checks nothing out when the file at the base tip is absent or names no command', async () => {
    for (const file of [null, 'merge_method:\n  develop: squash\n', '']) {
      const { preMerge, execs, events } = rig({ file })
      await expect(preMerge(RUN)).resolves.toBeUndefined()
      expect(execs).toEqual([])
      expect(events).toEqual([])
    }
  })

  it('refuses retryably, runs nothing and names the parse error when the file at the base tip does not parse', async () => {
    for (const file of ['pre_merge: [unclosed', 'pre_merge:\n  cmd: scripts/merge-audit.sh\n  other: 1\n', 'bogus_key: 1\n']) {
      const { preMerge, execs, events } = rig({ file })
      const error = await preMerge(RUN).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(MergeRefusedError)
      expect((error as MergeRefusedError).retryable).toBe(true)
      expect((error as MergeRefusedError).message).toContain('pre_merge:')
      expect((error as MergeRefusedError).message).toContain(`${REPO} .github/docketship.yml`)
      expect((error as MergeRefusedError).message).toContain(TIP.slice(0, 7))
      expect(execs).toEqual([])
      expect(events).toEqual([])
    }
  })

  it('refuses retryably on a non-zero exit, with the last lines of the output', async () => {
    const lines = Array.from({ length: PRE_MERGE_TAIL_LINES + 10 }, (_, i) => `line ${i}`)
    const { preMerge, events } = rig({ exec: async () => ({ code: 3, output: lines.join('\n') }) })
    const error = await preMerge(RUN).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MergeRefusedError)
    expect((error as MergeRefusedError).retryable).toBe(true)
    expect((error as MergeRefusedError).message).toContain('exit 3')
    expect((error as MergeRefusedError).message).toContain(`line ${PRE_MERGE_TAIL_LINES + 9}`)
    expect((error as MergeRefusedError).message).not.toContain('line 0\n')
    expect(events.at(-1)).toBe('cleanup')
  })

  it('refuses retryably on a timeout, and names the limit', async () => {
    const { preMerge } = rig({ exec: async () => ({ code: null, output: 'partial', timedOut: true }) })
    const error = await preMerge(RUN).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MergeRefusedError)
    expect((error as MergeRefusedError).retryable).toBe(true)
    expect((error as MergeRefusedError).message).toContain('5m')
    expect((error as MergeRefusedError).message).toContain('partial')
  })

  it('uses the repo file timeout', async () => {
    const { preMerge, execs } = rig({ file: 'pre_merge:\n  cmd: ./gate\n  timeout: 2m\n' })
    await preMerge(RUN)
    expect(execs[0]?.timeoutMs).toBe(2 * 60_000)
  })

  it('refuses retryably when the command cannot start', async () => {
    const { preMerge, events } = rig({ exec: async () => { throw new Error('spawn /bin/sh ENOENT') } })
    const error = await preMerge(RUN).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MergeRefusedError)
    expect((error as MergeRefusedError).retryable).toBe(true)
    expect((error as MergeRefusedError).message).toContain('ENOENT')
    expect(events.at(-1)).toBe('cleanup')
  })

  it('refuses retryably, and runs nothing, when GitHub cannot be read or the checkout fails', async () => {
    for (const o of [{ tipError: 'gh: HTTP 502' }, { fileError: 'gh: HTTP 502' }, { checkoutError: 'git fetch failed' }]) {
      const { preMerge, execs } = rig(o)
      const error = await preMerge(RUN).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(MergeRefusedError)
      expect((error as MergeRefusedError).retryable).toBe(true)
      expect(execs).toEqual([])
    }
  })
})

/** createMerger over a fake `gh`, with a recording `preMerge` hook that fails when told to. */
function mergerRig(o: { queue?: boolean; preMerge?: () => Promise<void> } = {}) {
  const calls: string[][] = []
  const gh = fakeGitHub({
    run: (args) => {
      calls.push([...args])
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [] })
      if (isMergeChecksRead([...args])) return mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }])
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'develop' } })
      if (args.join(' ').includes('/rules/branches/')) return JSON.stringify(o.queue === true ? [{ type: 'merge_queue' }] : [])
      return ''
    },
  })
  const hookCalls: unknown[] = []
  const merger = createMerger({
    gh,
    reviewed: { get: () => undefined, has: () => false, mark: () => undefined },
    preMerge: async (run) => {
      hookCalls.push(run)
      calls.push(['<pre-merge>'])
      await o.preMerge?.()
    },
  })
  const mergeCalls = () => calls.filter((c) => (c[0] === 'pr' && c[1] === 'merge') || c.join(' ').includes('merge-async'))
  return { merger, calls, hookCalls, mergeCalls }
}

describe('the merger runs preMerge for the lane only', () => {
  it.each([
    ['a base without a merge queue', false],
    ['a base with a merge queue', true],
  ])('mergeAtHead runs the hook with the PR number, base and head before the merge call on %s, and the merge goes out on exit 0', async (_name, queue) => {
    const { merger, calls, hookCalls, mergeCalls } = mergerRig({ queue })
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    expect(hookCalls).toEqual([RUN])
    expect(mergeCalls()).toHaveLength(1)
    expect(calls.findIndex((c) => c[0] === '<pre-merge>')).toBeLessThan(calls.findIndex((c) => c[0] === 'pr' && c[1] === 'merge'))
  })

  it('sends no merge call when the base tip file does not parse, through the real hook', async () => {
    const calls: string[][] = []
    const gh = fakeGitHub({
      run: (args) => {
        calls.push([...args])
        const joined = args.join(' ')
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [] })
        if (isMergeChecksRead([...args])) return mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }])
        if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'develop' } })
        if (joined.includes('/rules/branches/')) return JSON.stringify([])
        if (joined.includes(`repos/${REPO}/branches/develop`)) return JSON.stringify({ commit: { sha: TIP } })
        if (joined.includes(`repos/${REPO}/contents/.github/docketship.yml`)) return 'pre_merge: [unclosed'
        return ''
      },
    })
    const preMerge = createPreMerge({ gh, checkoutAt: async () => { throw new Error('must not check out') }, exec: async () => { throw new Error('must not run') } })
    const merger = createMerger({ gh, reviewed: { get: () => undefined, has: () => false, mark: () => undefined }, preMerge })
    const error = await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MergeRefusedError)
    expect((error as MergeRefusedError).message).toContain('.github/docketship.yml')
    expect(calls.filter((c) => (c[0] === 'pr' && c[1] === 'merge') || c.join(' ').includes('merge-async'))).toEqual([])
  })

  it('sends no merge call when the hook refuses, whether the base has a queue or not, and passes the refusal on as retryable', async () => {
    for (const queue of [false, true]) {
      const { merger, mergeCalls } = mergerRig({ queue, preMerge: async () => { throw new MergeRefusedError('pre_merge command failed (exit 1) for #91\nno audit entry', { retryable: true }) } })
      const error = await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(MergeRefusedError)
      expect((error as MergeRefusedError).retryable).toBe(true)
      expect((error as MergeRefusedError).message).toContain('no audit entry')
      expect(mergeCalls()).toEqual([])
    }
  })

  it('a Merge button press does not run the hook', async () => {
    const { merger, hookCalls, mergeCalls } = mergerRig({ preMerge: async () => { throw new Error('must not run') } })
    await merger.mergeOption({ kind: 'pr', id: `pr:${REPO}#91`, headSha: HEAD } as never)
    expect(hookCalls).toEqual([])
    expect(mergeCalls()).toHaveLength(1)
  })

  it('a merger with no hook merges as before', async () => {
    const gh = fakeGitHub({
      run: (args) => {
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [] })
        if (isMergeChecksRead([...args])) return mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }])
        if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'develop' } })
        return ''
      },
    })
    const merger = createMerger({ gh, reviewed: { get: () => undefined, has: () => false, mark: () => undefined } })
    await expect(merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)).resolves.toEqual({ ok: true, closedIssues: [] })
  })
})
