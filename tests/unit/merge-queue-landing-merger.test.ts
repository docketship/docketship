// reqts/queue-merge-landing.md, behaviors 1, 2 and 6: the merger tells its `landing` hooks about a queued merge, offers `landMerged` for the merge the queue later makes,
// and brackets a direct merge with `holdDirect`.
import { describe, expect, it } from 'vitest'
import { createMerger, type MergeLanding } from '../../src/github-writes/merge-pr.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { isMergeChecksRead, mergeChecksResponse } from '../helpers/merge-checks-gh.js'
import { blockerReadAnswer } from '../helpers/merge-blockers-gh.js'

const REPO = 'acme/widgets'
const HEAD = 'headsha1'
const RULES = `repos/${REPO}/rules/branches/develop?per_page=100`
const QUEUE_RULES = JSON.stringify([{ type: 'merge_queue' }])
const PLAIN_RULES = JSON.stringify([{ type: 'pull_request' }])

function setup(rules: string, state = 'OPEN') {
  const calls: string[][] = []
  const events: string[] = []
  const view = { state, isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [{ number: 30, url: `https://github.com/${REPO}/issues/30` }] }
  const gh = fakeGitHub({
    run: (args) => {
      calls.push([...args])
      if (args[0] === 'pr' && args[1] === 'merge') events.push('gh pr merge')
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(view)
      if (isMergeChecksRead([...args])) return mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }])
      const blockerRead = blockerReadAnswer([...args])
      if (blockerRead !== undefined) return blockerRead
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'main' } })
      if (args[0] === 'api' && args[1] === RULES) return rules
      return ''
    },
  })
  const hold = { answer: true as boolean }
  const landing: MergeLanding = {
    queued: async (pr, headSha, via) => void events.push(`queued ${pr.repo}#${pr.number} ${headSha} ${via}`),
    pressMerged: async (pr, headSha) => void events.push(`press-merged ${pr.repo}#${pr.number} ${headSha}`),
    holdDirect: async (pr) => {
      if (!hold.answer) return null
      events.push(`hold ${pr.repo}#${pr.number}`)
      return { landed: async () => void events.push('landed'), release: async () => void events.push('release') }
    },
  }
  const merger = createMerger({ gh, reviewed: { get: () => undefined, has: () => false, mark: () => undefined }, landing })
  const closes = () => calls.filter((c) => c.join(' ').includes('state=closed'))
  return { merger, events, hold, closes }
}

const option = { project: REPO, id: `pr:${REPO}#91`, kind: 'pr', url: `https://github.com/${REPO}/pull/91` } as const

describe('the merger and its landing hooks', () => {
  it('mergeAtHead reports a queued merge as lane, with the head it enqueued', async () => {
    const { merger, events } = setup(QUEUE_RULES)
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    expect(events).toEqual(['gh pr merge', `queued ${REPO}#91 ${HEAD} lane`])
  })

  it('mergeOption reports a queued merge as press', async () => {
    const { merger, events } = setup(QUEUE_RULES)
    await merger.mergeOption(option as Parameters<typeof merger.mergeOption>[0], HEAD)
    expect(events).toEqual(['gh pr merge', `queued ${REPO}#91 ${HEAD} press`])
  })

  it('a direct merge takes the hold before gh pr merge and marks it landed after its own closeLinked', async () => {
    const { merger, events, closes } = setup(PLAIN_RULES)
    await merger.mergeOption(option as Parameters<typeof merger.mergeOption>[0], HEAD)
    expect(events).toEqual([`hold ${REPO}#91`, 'gh pr merge', 'landed', `press-merged ${REPO}#91 ${HEAD}`])
    expect(closes()).toHaveLength(1)
  })

  it('a direct merge that GitHub refuses releases the hold and marks nothing landed', async () => {
    const { merger, events } = setup(PLAIN_RULES, 'CLOSED')
    await expect(merger.mergeOption(option as Parameters<typeof merger.mergeOption>[0], HEAD)).rejects.toThrow(/not open/)
    expect(events).toEqual([])
  })

  it('a direct merge with no queued record takes no hold', async () => {
    const { merger, events, hold } = setup(PLAIN_RULES)
    hold.answer = false
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    expect(events).toEqual(['gh pr merge'])
  })

  it('a press with no queued record takes no hold and reports the direct merge as press-merged (#4414)', async () => {
    const { merger, events, hold } = setup(PLAIN_RULES)
    hold.answer = false
    await merger.mergeOption(option as Parameters<typeof merger.mergeOption>[0], HEAD)
    expect(events).toEqual(['gh pr merge', `press-merged ${REPO}#91 ${HEAD}`])
  })

  it('landMerged runs closeLinked for a MERGED PR on a non-default base and writes nothing else', async () => {
    const { merger, events, closes } = setup(QUEUE_RULES, 'MERGED')
    await expect(merger.landMerged({ repo: REPO, number: 91 })).resolves.toEqual({ landed: true, closedIssues: [30] })
    expect(closes()).toHaveLength(1)
    expect(events).toEqual([])
  })

  it('landMerged leaves a PR that is not MERGED alone', async () => {
    const { merger, closes } = setup(QUEUE_RULES, 'OPEN')
    await expect(merger.landMerged({ repo: REPO, number: 91 })).resolves.toEqual({ landed: false })
    expect(closes()).toEqual([])
  })
})
