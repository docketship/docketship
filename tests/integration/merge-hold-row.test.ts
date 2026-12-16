// #818: a thread that ends `WAITING ON JAMES: merge hold <reasons>` on a held PR puts the PR row in Needs you with Merge and the reasons;
// James's Merge press is the approval, so the merge goes through without a Mark reviewed first.
// docketship#2273: the merge tests call the merger on the row's action target, as the hub's `rows/{id}:merge` does.
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { PrSnapshot, ThreadFacts } from '../../src/core/model.js'
import { threadIdFor } from '../../src/core/work.js'
import { createMerger } from '../../src/github-writes/merge-pr.js'
import { ReviewedStore } from '../../src/state/reviewed-store.js'
import { issueFacts, prSnapshot, rowFeed, targetFor, threadFacts } from '../helpers/row-feed.js'
import { isMergeChecksRead, mergeChecksResponse } from '../helpers/merge-checks-gh.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'

const REPO = 'acme/widgets'
const HEAD = 'headsha1'
const STORY = `story:${REPO}#30`
const PR = `pr:${REPO}#91`
const THREAD = threadIdFor(STORY, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
const POLICY = { [REPO]: { risk: 'low' as const, mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] } } }

function setup(ending: string, labels: string[] = [], prOver: Partial<PrSnapshot> = {}, threadOver: Partial<ThreadFacts> = {}) {
  const story = issueFacts(REPO, 30, { title: 'A story' })
  const pr = prSnapshot(REPO, 91, { title: 'feat: widgets', headSha: HEAD, closes: [story.key], files: ['infra/x.ts'], labels, ...prOver })
  const thread = threadFacts(THREAD, {
    runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-10-09T11:55:00.000Z', runId: null }],
    messages: [{ id: 'm1', role: 'assistant', createdAt: '2026-10-09T11:59:00.000Z', text: `PR is green.\n${ending}`, streaming: false, createdBy: null }],
    ...threadOver,
  })
  const feed = rowFeed({ issues: [story], prs: [pr], threads: [thread], policy: POLICY })
  const ghCalls: string[][] = []
  const gh = fakeGitHub({ run: async (args) => {
    ghCalls.push([...args])
    if (args[0] === 'pr' && args[1] === 'view') {
      return JSON.stringify({
        state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: labels.map((name) => ({ name })), headRefOid: HEAD, baseRefName: 'develop',
        statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }], closingIssuesReferences: [],
      })
    }
    if (isMergeChecksRead([...args])) return mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }])
    if (args[0] === 'repo') return JSON.stringify({ defaultBranchRef: { name: 'main' } })
    if (args[0] === 'pr' && args[1] === 'merge') return ''
    throw new Error(`unexpected gh ${args.join(' ')}`)
  } })
  const reviewed = new ReviewedStore(join(tmpDir('merge-hold-'), 'reviewed.json'))
  const { mergeOption } = createMerger({ gh, reviewed })
  const row = () => feed.automation.row(PR)
  return { mergeOption, option: () => targetFor(feed, PR), row, ghCalls }
}

describe('a merge hold the thread asked James about (#818)', () => {
  it('shows the PR row in Needs you with Merge and the hold reasons', () => {
    const { row } = setup('WAITING ON JAMES: merge hold touches infra/** (the repo holds infra paths for James)')
    const p = row()?.presentation
    expect(p).toMatchObject({ section: 'needs-you', need: 'merge', primary: 'merge' })
    expect(p?.label).toContain('touches infra/**')
    expect(p?.actions.map((a) => a.op)).toContain('merge')
    expect(p?.actions.find((a) => a.op === 'merge')?.confirm).toContain('touches infra/**')
  })

  it('merges on James\'s press without a Mark reviewed first', async () => {
    const { mergeOption, option, ghCalls } = setup('WAITING ON JAMES: merge hold touches infra/**')
    await mergeOption(option())
    expect(ghCalls.filter((c) => c[0] === 'pr' && c[1] === 'merge')).toEqual([['pr', 'merge', '91', '--repo', REPO, '--squash', '--match-head-commit', HEAD]])
  })

  it('still refuses a PR that carries the needs-review label', async () => {
    const { mergeOption, option, ghCalls } = setup('WAITING ON JAMES: merge hold needs-review label', ['needs-review'])
    await expect(mergeOption(option())).rejects.toThrow(/needs-review/)
    expect(ghCalls.filter((c) => c[1] === 'merge')).toEqual([])
  })

  it('offers no Merge on a held PR whose thread asked about something else', () => {
    const { row } = setup('WAITING ON JAMES: add the secret in repo settings (Claude has no admin access)')
    expect(row()?.presentation.actions.map((a) => a.op)).not.toContain('merge')
  })
})

// docketship#3189: the held PR's card carries the brief the thread posted at the head, the hub's facts, and Merge, Start review and Close PR.
describe('a merge-hold card (#3189)', () => {
  const parts = { what: 'Adds infra/x.ts.', why: 'The repo holds infra/** for James.', evidence: 'CI green on headsha1.', recommendation: 'Merge.', options: 'Merge lands it.' }
  const ask = 'WAITING ON JAMES: merge hold touches infra/**'

  it('carries the brief, the held file with its line counts, and the three buttons', () => {
    const { row } = setup(ask, [], { brief: { head: HEAD, parts }, fileStats: [{ path: 'infra/x.ts', additions: 7, deletions: 2 }] })
    const d = row()?.presentation.decision
    expect(d?.brief).toEqual(parts)
    expect(d?.facts).toMatchObject({ ci: { state: 'success', sha: HEAD }, heldFiles: [{ path: 'infra/x.ts', added: 7, removed: 2 }], closes: [STORY] })
    expect(d?.options.map((o) => o.op)).toEqual(['merge', 'review', 'close-pr'])
    expect(row()?.presentation.actions.map((a) => a.op)).not.toContain('settle')
  })

  it('(#3244) puts the brief\'s questions on presentation.decision.questions', () => {
    const questions = [{ question: 'Merge PR 91 now?', header: 'Merge', multiSelect: false, options: [{ label: 'Merge now (Recommended)', description: 'Squashes into develop.' }, { label: 'Start review', description: 'A thread re-checks.' }] }]
    const { row } = setup(ask, [], { brief: { head: HEAD, parts, questions } })
    expect(row()?.presentation.decision?.questions).toEqual(questions)
  })

  it('drops a brief written at an older head and says Start review writes one', () => {
    const { row } = setup(ask, [], { brief: { head: 'oldsha00', parts } })
    const d = row()?.presentation.decision
    expect(d?.brief).toBeUndefined()
    expect(d?.noBrief).toBe('No brief for headsha: Start review writes one')
    expect(d?.pick).toBe('review')
    expect(d?.recommendation).toMatch(/^Start review\. CI is \w+ at headsha and the diff is 1 file/)
    expect(d?.facts?.heldFiles.map((f) => f.path)).toEqual(['infra/x.ts'])
  })

})

// docketship#254: a thread that words the merge-hold ask as a question ("Merge PR 91? (the migration merge hold needs your login)") gets the same Merge card; it is not a step James does by hand.
describe('a merge hold the thread asked as a question (#254)', () => {
  const ask = "WAITING ON JAMES: Merge PR 91? (the migration merge hold needs James's login)"

  it('shows the PR row with Merge, Start review and Close PR, and no Done button', () => {
    const { row } = setup(ask)
    const p = row()?.presentation
    expect(p).toMatchObject({ section: 'needs-you', need: 'merge', primary: 'merge' })
    expect(p?.decision?.options.map((o) => o.op)).toEqual(['merge', 'review', 'close-pr'])
    expect(p?.decision?.task).toBeUndefined()
    expect(p?.decision?.options.map((o) => o.label)).not.toContain('Done, continue the thread')
  })

  it('merges on James\'s press', async () => {
    const { mergeOption, option, ghCalls } = setup(ask)
    await mergeOption(option())
    expect(ghCalls.filter((c) => c[0] === 'pr' && c[1] === 'merge')).toEqual([['pr', 'merge', '91', '--repo', REPO, '--squash', '--match-head-commit', HEAD]])
  })

  it('keeps a question about something else as a plain ask', () => {
    const { row } = setup('WAITING ON JAMES: Merge PR 91 once the staging deploy is done?')
    expect(row()?.presentation.actions.map((a) => a.op)).not.toContain('merge')
  })
})

// docketship#257: the same ask worded as a question can end the thread two other ways: an open `user_input` request, or a last message ending in `?`. Both get the Merge card.
describe('a merge hold asked as a question, not a WAITING ON line (#257)', () => {
  const merge = ['merge', 'review', 'close-pr']

  it('a merge hold asked as an open request', () => {
    const { row } = setup('Waiting on James.', [], {}, { openUserInput: "Merge PR 91? (the migration merge hold needs James's login)" })
    const p = row()?.presentation
    expect(p).toMatchObject({ section: 'needs-you', need: 'merge', primary: 'merge' })
    expect(p?.decision?.options.map((o) => o.op)).toEqual(merge)
    expect(p?.decision?.task).toBeUndefined()
  })

  it('a merge hold asked in the last message', () => {
    const { row } = setup("The migration merge hold needs James's login. Merge PR 91?")
    const p = row()?.presentation
    expect(p).toMatchObject({ section: 'needs-you', need: 'merge', primary: 'merge' })
    expect(p?.decision?.options.map((o) => o.op)).toEqual(merge)
    expect(p?.decision?.task).toBeUndefined()
  })

  it('a merge question that names no hold', () => {
    for (const over of [{}, { openUserInput: 'Merge PR 91 once the staging deploy is done?' }]) {
      const { row } = setup('Merge PR 91 once the staging deploy is done?', [], {}, over)
      expect(row()?.presentation.actions.map((a) => a.op)).not.toContain('merge')
      expect(row()?.presentation.need).not.toBe('merge')
    }
  })
})

// docketship#3204: a PR whose thread asked James to merge it and which then went red leaves needs-you and gets a Fix; the merge ask no longer applies.
describe('a merge hold that went red after the ask (#3204)', () => {
  const ask = 'WAITING ON JAMES: merge hold touches infra/**'

  it('presents a conflicting held PR outside needs-you, labeled with the reason and that a Fix runs', () => {
    const { row } = setup(ask, [], { mergeable: 'CONFLICTING' })
    const p = row()?.presentation
    expect(p?.section).not.toBe('needs-you')
    expect(p?.label).toBe('Red since the merge ask: merge conflict; Fix runs')
    expect(p?.actions.map((a) => a.op)).not.toContain('merge')
    expect(p?.decision).toBeUndefined()
  })

  it('names a failing check as the reason', () => {
    const { row } = setup(ask, [], { checks: 'failure' })
    expect(row()?.presentation.label).toBe('Red since the merge ask: checks failing; Fix runs')
  })

  it('keeps the merge-hold card while the held PR reads needs-review', () => {
    const { row } = setup(ask)
    expect(row()?.presentation).toMatchObject({ section: 'needs-you', need: 'merge', primary: 'merge' })
    expect(row()?.presentation.decision?.options.map((o) => o.op)).toEqual(['merge', 'review', 'close-pr'])
  })

  it('leaves a red PR whose thread asked about something else in needs-you', () => {
    const { row } = setup('WAITING ON JAMES: add the secret in repo settings (Claude has no admin access)', [], { mergeable: 'CONFLICTING' })
    expect(row()?.presentation.label).not.toMatch(/Fix runs/)
  })
})

