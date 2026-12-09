// docketship#4611: GitHub refuses `gh pr merge --auto` for a stacked PR on a merge-queue base ("Auto-merge is not supported for stacked pull requests").
// The lane then queues the PR through `PUT pulls/{n}/merge-async` with `merge_action=merge_queue`, the call GitHub's own `gh stack merge` sends.
// The response bodies below are the real ones from the recorded run in tests/fixtures/merge-queue-stack/recorded-run.txt.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createMerger, MergeRefusedError } from '../../src/github-writes/merge-pr.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { isMergeChecksRead, mergeChecksResponse } from '../helpers/merge-checks-gh.js'
import { blockerReadAnswer } from '../helpers/merge-blockers-gh.js'

const REPO = 'acme/widgets'
const HEAD = 'headsha1'
const NUMBER = 91
const UUID = '1715546f-334a-444f-9758-bc88fc76005c'
const RULES = `repos/${REPO}/rules/branches/develop?per_page=100`
const QUEUE_RULES = JSON.stringify([{ type: 'required_status_checks' }, { type: 'merge_queue', parameters: { merge_method: 'SQUASH' } }])
const AUTO_STACK_REFUSAL = 'GraphQL: Auto-merge is not supported for stacked pull requests. (enablePullRequestAutoMerge)'
const PENDING = JSON.stringify({ status: 'pending', details: { message: 'Merge request enqueued.', uuid: UUID, merge_method: 'default', merge_action: 'merge_queue', expected_head_sha: HEAD, bypass_rules: false } })
const ENQUEUED = JSON.stringify({ status: 'enqueued', details: { message: 'Pull request was added to the merge queue.' } })
const isQueuePut = (args: readonly string[]): boolean => args[0] === 'api' && args[1] === `repos/${REPO}/pulls/${NUMBER}/merge-async` && args.includes('PUT')
const isPoll = (args: readonly string[]): boolean => args[0] === 'api' && args[1] === `repos/${REPO}/pulls/${NUMBER}/merge-async/${UUID}`

interface Script {
  auto?: string | Error
  put?: string | Error
  polls?: string[]
}

function setup(script: Script) {
  const calls: string[][] = []
  const queued: string[] = []
  const polls = [...(script.polls ?? [ENQUEUED])]
  const gh = fakeGitHub({
    run: (args) => {
      calls.push([...args])
      if (args[0] === 'pr' && args[1] === 'view') {
        return JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [{ number: 30, url: `https://github.com/${REPO}/issues/30` }] })
      }
      if (isMergeChecksRead([...args])) return mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }])
      const blockerRead = blockerReadAnswer([...args])
      if (blockerRead !== undefined) return blockerRead
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'main' } })
      if (args[0] === 'api' && args[1] === RULES) return QUEUE_RULES
      if (args[0] === 'pr' && args[1] === 'merge') {
        const refusal = script.auto ?? AUTO_STACK_REFUSAL
        if (refusal instanceof Error) throw refusal
        throw new Error(`Command failed: gh pr merge\n${refusal}`)
      }
      if (isQueuePut(args)) {
        const put = script.put ?? PENDING
        if (put instanceof Error) throw put
        return put
      }
      if (isPoll(args)) return polls.shift() ?? polls[0] ?? PENDING
      return ''
    },
  })
  const merger = createMerger({
    gh,
    reviewed: { get: () => undefined, has: () => false, mark: () => undefined },
    sleep: () => Promise.resolve(),
    landing: { queued: (pr) => { queued.push(`${pr.repo}#${pr.number}`); return Promise.resolve() }, holdDirect: () => Promise.resolve(null), pressMerged: () => Promise.resolve() },
  })
  return { merger, calls, queued, queuePuts: () => calls.filter(isQueuePut), mergeCalls: () => calls.filter((c) => c[0] === 'pr' && c[1] === 'merge') }
}

describe('a stacked PR on a merge-queue base', () => {
  it('queues the PR through merge-async with merge_action=merge_queue after --auto is refused, and answers queued', async () => {
    const { merger, queuePuts, mergeCalls, queued } = setup({})
    await expect(merger.mergeAtHead({ repo: REPO, number: NUMBER }, HEAD)).resolves.toEqual({ ok: true, closedIssues: [], queued: true })
    expect(mergeCalls()).toEqual([['pr', 'merge', String(NUMBER), '--repo', REPO, '--auto', '--match-head-commit', HEAD]])
    expect(queuePuts()).toEqual([['api', `repos/${REPO}/pulls/${NUMBER}/merge-async`, '-X', 'PUT', '-f', 'merge_action=merge_queue', '-f', `sha=${HEAD}`]])
    expect(queued).toEqual([`${REPO}#${NUMBER}`])
  })

  it('reads the call result by uuid until GitHub answers enqueued', async () => {
    const { merger, calls } = setup({ polls: [PENDING, PENDING, ENQUEUED] })
    await expect(merger.mergeAtHead({ repo: REPO, number: NUMBER }, HEAD)).resolves.toMatchObject({ queued: true })
    expect(calls.filter(isPoll)).toHaveLength(3)
  })

  it('closes no linked issue and sends no direct merge for a PR that is only queued', async () => {
    const { merger, calls } = setup({})
    await merger.mergeAtHead({ repo: REPO, number: NUMBER }, HEAD)
    expect(calls.filter((c) => c.join(' ').includes('state=closed'))).toEqual([])
    expect(calls.filter((c) => c.includes('--squash'))).toEqual([])
  })

  it('queues for a Merge press too', async () => {
    const { merger, queuePuts } = setup({})
    const option = { project: REPO, id: `pr:${REPO}#${NUMBER}`, kind: 'pr', url: `https://github.com/${REPO}/pull/${NUMBER}` } as Parameters<typeof merger.mergeOption>[0]
    await expect(merger.mergeOption(option, HEAD)).resolves.toMatchObject({ ok: true, queued: true })
    expect(queuePuts()).toHaveLength(1)
  })

  it('refuses with GitHub\'s message when the call settles failed, and records no queue entry', async () => {
    const { merger, queued } = setup({ polls: [JSON.stringify({ status: 'failed', details: { message: 'Pull request is not mergeable' } })] })
    await expect(merger.mergeAtHead({ repo: REPO, number: NUMBER }, HEAD)).rejects.toThrow(/GitHub could not queue #91: Pull request is not mergeable/)
    expect(queued).toEqual([])
  })

  it('refuses retryably when the call is still pending after the polls', async () => {
    const { merger } = setup({ polls: [PENDING] })
    const error = await merger.mergeAtHead({ repo: REPO, number: NUMBER }, HEAD).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MergeRefusedError)
    expect((error as MergeRefusedError).retryable).toBe(true)
  })

  it('refuses retryably on HTTP 409, which GitHub answers while an earlier request is running', async () => {
    const { merger } = setup({ put: new Error('Command failed: gh api\ngh: a merge request already exists (HTTP 409)') })
    const error = await merger.mergeAtHead({ repo: REPO, number: NUMBER }, HEAD).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MergeRefusedError)
    expect((error as MergeRefusedError).retryable).toBe(true)
  })

  it('answers merged, not queued, when GitHub already merged the PR', async () => {
    const { merger, queued } = setup({ polls: [JSON.stringify({ status: 'merged', details: { sha: 'abc' } })] })
    // The PR's base (develop) is not the default branch (main), so the merge closes the linked issue itself.
    await expect(merger.mergeAtHead({ repo: REPO, number: NUMBER }, HEAD)).resolves.toEqual({ ok: true, closedIssues: [30] })
    expect(queued).toEqual([])
  })
})

describe('a refusal of --auto that does not name a stack', () => {
  it('reaches the caller unchanged and sends no merge-async call', async () => {
    const { merger, queuePuts } = setup({ auto: 'GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)' })
    await expect(merger.mergeAtHead({ repo: REPO, number: NUMBER }, HEAD)).rejects.toThrow(/Auto merge is not allowed for this repository/)
    expect(queuePuts()).toEqual([])
  })
})

describe('the recorded run', () => {
  const recorded = readFileSync(new URL('../fixtures/merge-queue-stack/recorded-run.txt', import.meta.url), 'utf8')

  it('holds the 202 body, the refusal text and the result line these tests replay', () => {
    expect(recorded).toContain(AUTO_STACK_REFUSAL)
    // The test's PENDING body swaps the probe repo's head sha for the test's own; every other field is the recorded one.
    const body = recorded.split('\n').find((line) => line.startsWith('{"status":"pending"'))
    expect(JSON.parse(body ?? '{}')).toMatchObject({ status: 'pending', details: { uuid: UUID, merge_action: 'merge_queue', merge_method: 'default' } })
    expect(recorded).toMatch(/^result: queue call status enqueued, pr merged true$/m)
  })
})
