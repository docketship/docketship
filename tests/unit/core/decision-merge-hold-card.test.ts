// docketship#4067: a merge-hold card asks "Merge #N?" with the held file in plain words. A refusal whose cause cleared leaves the question and sits in the card's History;
// a refusal that still holds is named by its plain cause, never by the runner's error.
import { describe, expect, it } from 'vitest'
import { decisionFor, prDecisionInput } from '../../../src/core/decision.js'
import type { Presentation, PrSnapshot, RowState } from '../../../src/core/model.js'
import { ownerName } from '../../../src/core/owner.js'

const SHA = 'bce6faa01dea383c55747557e4953d2451446814'
const snap = { number: 1882, headSha: SHA, checks: 'success', files: ['.github/workflows/pipeline.yml', 'src/a.ts'], filesTruncated: false, createdAt: '2026-11-06T10:00:00Z', closes: ['issue:o/r#1863'], fileStats: [{ path: '.github/workflows/pipeline.yml', additions: 3, deletions: 1 }, { path: 'src/a.ts', additions: 20, deletions: 19 }] } as unknown as PrSnapshot
const pr = prDecisionInput(snap, ['.github/workflows/**'])
const pres = { section: 'needs-you', need: 'review', label: 'Review: touches .github/workflows/**', actions: [{ op: 'merge' }, { op: 'review' }, { op: 'close-pr' }] } as unknown as Presentation
const state = (holds: string[]): RowState => ({ kind: 'idle', facts: { kind: 'needs-review', holds }, t3: 'ok' }) as unknown as RowState

describe('a held PR card', () => {
  it('asks to merge by number and says the held workflow file in plain words', () => {
    const d = decisionFor(state(['touches .github/workflows/**']), pres, { pr })
    expect(d.question).toBe('Merge #1882? It edits a merge-hold workflow file.')
    expect(d.why).toBe(`\`.github/workflows/pipeline.yml\` is on the merge-hold list, so this PR waits for ${ownerName()}.`)
  })
  it('keeps the held path words for a hold that is not a workflow file', () => {
    expect(decisionFor(state(['touches infra/**']), pres, { pr: { ...pr, files: ['infra/a.tf'] } }).question).toBe('Merge #1882? It touches infra/**.')
  })
  it('carries the card History lines it was given', () => {
    const history = ['11-06: merge refused, auto-merge was off for the repo. Cause cleared 11-23: the repo now allows auto-merge, so the merge is offered again.']
    expect(decisionFor(state(['touches .github/workflows/**']), pres, { pr, history }).history).toEqual(history)
  })
  it('has no History key when there is none', () => {
    expect('history' in decisionFor(state(['touches .github/workflows/**']), pres, { pr })).toBe(false)
  })
})

describe('a held PR whose merge GitHub still refuses', () => {
  const refused = 'merge refused: Command failed: gh pr merge 1882 --repo o/r --auto GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)'
  it('names the plain cause and none of the runner error', () => {
    const d = decisionFor(state(['touches .github/workflows/**', refused]), pres, { pr })
    expect(d.question).toBe('Merge #1882? It edits a merge-hold workflow file, and GitHub refused the merge because auto-merge is off for the repo.')
    expect(JSON.stringify(d)).not.toMatch(/Command failed|GraphQL|enablePullRequestAutoMerge/)
  })
  it('asks about the refusal alone when no path is held', () => {
    const d = decisionFor(state([refused]), pres, { pr: { ...pr, files: ['src/a.ts'], holdPaths: [] } })
    expect(d.question).toBe('Merge #1882? GitHub refused the merge because auto-merge is off for the repo.')
  })
})
