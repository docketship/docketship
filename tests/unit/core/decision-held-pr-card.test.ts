// docketship#54: a held PR's merge card states what the PR changes, its size, its check counts, the hold rule that matched with its reason, and the hub's recommendation.
import { describe, expect, it } from 'vitest'
import { decisionFor, prDecisionInput } from '../../../src/core/decision.js'
import type { Presentation, PrSnapshot, RowState } from '../../../src/core/model.js'

const SHA = 'bce6faa01dea383c55747557e4953d2451446814'
const ok = (name: string) => ({ name, conclusion: 'SUCCESS', state: null })
const red = (name: string) => ({ name, conclusion: 'FAILURE', state: null })
const BODY = 'Adds the needs-review label to the merge card.\n\nRisk: the label sets a hold on every PR that carries it.\n\nCloses #12.'
const snap = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  number: 61, headSha: SHA, checks: 'success', files: ['a.ts', 'b.ts', 'c.ts'], filesTruncated: false, createdAt: '2026-12-13T10:00:00Z', closes: [], body: BODY, baseRef: 'develop', headRef: 'story/x',
  checkContexts: [ok('typecheck'), ok('lint'), ok('test')],
  fileStats: [{ path: 'a.ts', additions: 60, deletions: 1 }, { path: 'b.ts', additions: 15, deletions: 1 }, { path: 'c.ts', additions: 5, deletions: 0 }],
  ...over,
}) as unknown as PrSnapshot
const pres = { section: 'needs-you', need: 'review', label: 'Review', actions: [{ op: 'merge' }, { op: 'review' }, { op: 'close-pr' }] } as unknown as Presentation
const state = (holds: string[]): RowState => ({ kind: 'idle', facts: { kind: 'needs-review', holds }, t3: 'ok' }) as unknown as RowState
const card = (holds: string[], over: Partial<PrSnapshot> = {}, tiers?: { ready: string[] }) => decisionFor(state(holds), pres, { brief: null, pr: prDecisionInput(snap(over), ['infra/**'], tiers) })

describe('a held PR card (docketship#54)', () => {
  it('carries the first paragraph of the PR body, the diff stat and the passing and failing check counts', () => {
    const d = card(['needs-review label'])
    expect(d.facts?.summary).toBe('Adds the needs-review label to the merge card.')
    expect(d.facts?.size).toEqual({ files: 3, added: 80, removed: 2, truncated: false })
    expect(d.facts?.checks).toEqual({ passing: 3, failing: 0, pending: 0, failingNames: [] })
  })

  it('counts a failing check and names it', () => {
    const d = card(['needs-review label'], { checks: 'failure', checkContexts: [ok('typecheck'), red('lint'), ok('test')] })
    expect(d.facts?.checks).toEqual({ passing: 2, failing: 1, pending: 0, failingNames: ['lint'] })
  })

  it('counts only the required checks when the repo names them', () => {
    const d = card(['needs-review label'], { checkContexts: [ok('typecheck'), red('flaky-extra'), ok('test')] }, { ready: ['typecheck', 'test'] })
    expect(d.facts?.checks).toEqual({ passing: 2, failing: 0, pending: 0, failingNames: [] })
  })

  it('names the hold rule that matched and the policy reason for it', () => {
    const d = card(['needs-review label', 'touches infra/**'])
    expect(d.facts?.holds).toEqual([
      { rule: 'needs-review label', reason: 'The PR carries the needs-review label, which asks for a human look before it merges.' },
      { rule: 'touches infra/**', reason: 'The repo policy holds pull requests that change files matching infra/**, and this PR changes one.' },
    ])
  })

  it('(#220) words every hold in plain English: no policy key, no negated glob bracket, no third-person owner', () => {
    const d = card(['touches [!t]*.ts', 'hold: [!t]*', 'story label infra', 'risk high', 'develop -> main'])
    expect(d.facts?.holds?.map((h) => h.reason)).toEqual([
      'The repo policy holds pull requests that change files matching *.ts, and this PR changes one.',
      "The repo policy's merge-hold pattern * matches the PR's title, body or branch.",
      "The PR closes a story labelled infra, which is on the repo policy's merge-hold list.",
      'The repo policy sets risk to high, so no PR in it merges without you.',
      'The repo policy names main as its promotion branch, and a release to it always waits for you.',
    ])
    expect(JSON.stringify(d.facts?.holds?.map((h) => h.reason))).not.toMatch(/merge_hold|\[!/)
  })

  it('recommends Merge, with the check count as its reason, when the hold is the only blocker and every check passes', () => {
    const d = card(['needs-review label'])
    expect(d.pick).toBe('merge')
    expect(d.recommendation).toBe('Merge. 3 of 3 checks pass at bce6faa and the merge hold on needs-review label is the only thing holding it.')
  })

  it('recommends Fix the checks, naming the failing check, when a check fails', () => {
    const d = card(['needs-review label'], { checks: 'failure', checkContexts: [ok('typecheck'), red('lint'), ok('test')] })
    expect(d.pick).toBeUndefined()
    expect(d.recommendation).toBe('Fix the checks. lint fails at bce6faa; Merge stays off until it passes.')
  })

  it('keeps the Start review recommendation when the hub read no check contexts', () => {
    const d = card(['needs-review label'], { checkContexts: undefined })
    expect(d.pick).toBe('review')
    expect(d.recommendation).toMatch(/^Start review\. /)
  })

  it('keeps the Start review recommendation when a merge refusal or a blocker also holds the PR', () => {
    const d = card(['needs-review label', 'merge refused: auto merge is not allowed for this repository (enablePullRequestAutoMerge)'])
    expect(d.pick).toBe('review')
  })
})

describe('a develop -> main PR card (docketship#54)', () => {
  const titles = ['feat(ui): a card drops empty regions (#47)', 'fix(ui): keep BusyLabel buttons at exact height (#45)']
  it('lists the titles of the PRs merged into develop since the last release', () => {
    const d = card(['develop -> main'], { baseRef: 'main', headRef: 'develop', releasePrs: titles } as Partial<PrSnapshot>)
    expect(d.facts?.releases).toEqual(titles)
  })
  it('has no releases key on a PR that is not a promotion', () => {
    expect(card(['needs-review label']).facts).not.toHaveProperty('releases')
  })
})

describe('a held PR card read names its base branch (Haiku wording fix)', () => {
  it('carries the PR base branch on the recommendation read', () => {
    expect(card(['needs-review label']).recommendationRead?.base).toBe('develop')
  })
})
