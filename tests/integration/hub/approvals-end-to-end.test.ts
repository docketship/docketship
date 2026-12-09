// reqts/approvals-policy.md: a repo's `approvals:` gates reach the rows the hub serves, through the policy snapshot, the mirror and the row machines.
// A real hub (`rig`) over a memory store; the repo declares a `design` gate on `src/page/**` (PRs) and a `product` gate on the `needs-product` label (stories).
import { afterEach, describe, expect, it } from 'vitest'
import { stopRigs, rig, auth, issue, keyOf, REPO, type Rig } from '../../helpers/hub-rig.js'
import type { ApprovalGate } from '../../../src/core/approvals.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.ts'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { createAutomationWriter, readSharedLedger, writableAutomationStore } from '../../../packages/hub/src/index.ts'
import { createGithubRunner } from '../../../packages/hub/src/automation-github.ts'
import { createHubOwnerLeases } from '../../../packages/core/src/automation-owner.ts'
import type { AutomationRecord, IssueFacts, LedgerSnapshot, PrSnapshot, RepoPolicy } from '../../../src/core/model.ts'
import { setOwner } from '../../../src/core/owner.ts'
import { createEffectClaims } from '../../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { testRowFeed } from '../../helpers/hub-row-feed.ts'
import { issue as storyFacts, iso as isoAt, MIN, pr as prFacts, REPO as FX_REPO, T0 } from '../../helpers/runtime-fixtures.ts'

afterEach(stopRigs)

const gate = (over: Partial<ApprovalGate> & Pick<ApprovalGate, 'id'>): ApprovalGate => ({
  stage: 'both', paths: [], labels: [], reviewers: [], clearedBy: 'approval', nudgeAfterMs: null, blocksStart: true, blocksMerge: true, ...over,
})
// `design` triggers on changed paths and clears on an approving review; `product` triggers on a label and clears on another label.
const DESIGN = gate({ id: 'design', stage: 'pr', paths: ['src/page/**'] })
const PRODUCT = gate({ id: 'product', stage: 'story', labels: ['needs-product'], clearedBy: 'label:product-ok' })
const LOW = { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: false, storyDefault: 'active' }

const label = (name: string) => ({ name, color: '0e8a16' })
// The rig seeds an agent thread for story 8, so these stories skip it.
const story = (n: number, labels: string[]) => issue(n, { labels: ['story', ...labels].map(label) })
const HELD_STORY = 7
const CLEARED_STORY = 9
const PLAIN_STORY = 10
const pr = (n: number, files: string[], ext: Record<string, unknown> = {}): MirrorPr => ({
  number: n, title: `feat: change ${n}`, state: 'open', draft: false, baseRef: 'develop', headRef: `thread/${n}-x`, headSha: String(n).repeat(40).slice(0, 40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'success',
  ext: { url: `https://github.com/${REPO}/pull/${n}`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files, filesTruncated: false, author: 'example-owner', authorIsBot: false, ...ext },
})
const HELD_PR = 40
const APPROVED_PR = 41
const PLAIN_PR = 42

const start = (approvals: ApprovalGate[] | undefined): Promise<Rig> =>
  rig({
    issues: [story(HELD_STORY, ['needs-product']), story(CLEARED_STORY, ['needs-product', 'product-ok']), story(PLAIN_STORY, [])],
    prs: [pr(HELD_PR, ['src/page/foo.tsx']), pr(APPROVED_PR, ['src/page/foo.tsx'], { reviewDecision: 'APPROVED' }), pr(PLAIN_PR, ['src/a.ts'])],
    policy: { [REPO]: { ...LOW, ...(approvals === undefined ? {} : { approvals }) } },
  })

interface ServedRow {
  state: { facts: { kind: string; why?: { code: string; text: string }; holds?: string[] } }
  presentation: { section: string; label: string; actions: Array<{ op: string }> }
}
const get = async (r: Rig, key: string): Promise<ServedRow> => (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: auth })).json()) as ServedRow
const prKey = (n: number): string => `pr:${REPO}#${n}`
const ops = (row: ServedRow): string[] => row.presentation.actions.map((a) => a.op)

describe('approvals reach the rows the hub serves', () => {
  it('holds a story labelled needs-product on the product group, with no Start, until the clearing label is on it', async () => {
    const r = await start([DESIGN, PRODUCT])
    const held = await get(r, keyOf(HELD_STORY))
    expect(held.state.facts).toEqual({ kind: 'held', why: { code: 'external', text: 'product' } })
    expect(held.presentation.section).toBe('waiting')
    expect(held.presentation.label).toBe('Waiting on product')
    expect(ops(held)).not.toContain('start')

    const cleared = await get(r, keyOf(CLEARED_STORY))
    expect(cleared.state.facts.kind).toBe('ready')
    expect(ops(cleared)).toContain('start')
    expect((await get(r, keyOf(PLAIN_STORY))).state.facts.kind).toBe('ready')
  })

  it('holds a PR touching src/page/** as awaiting design approval until the review approves it', async () => {
    const r = await start([DESIGN, PRODUCT])
    const held = await get(r, prKey(HELD_PR))
    expect(held.state.facts).toEqual({ kind: 'needs-review', holds: ['awaiting design approval'] })
    expect(held.presentation.label).toBe('Review: awaiting design approval')

    expect((await get(r, prKey(APPROVED_PR))).state.facts.kind).toBe('mergeable')
    expect((await get(r, prKey(PLAIN_PR))).state.facts.kind).toBe('mergeable')
  })

  it('a repo with no approvals serves the same stories and PRs as ready and mergeable', async () => {
    for (const approvals of [undefined, []]) {
      const r = await start(approvals)
      for (const n of [HELD_STORY, CLEARED_STORY, PLAIN_STORY]) expect((await get(r, keyOf(n))).state.facts.kind, `story ${n}`).toBe('ready')
      for (const n of [HELD_PR, APPROVED_PR, PLAIN_PR]) expect((await get(r, prKey(n))).state.facts.kind, `PR ${n}`).toBe('mergeable')
      await stopRigs()
    }
  })
})

// reqts/approvals-policy.md ("Nudge"): the github class comments on a PR or story held on an uncleared `approvals:` gate once the wait passes `nudge_after`.
// The runner is the hub's own `createGithubRunner` over a memory store and a fake `gh`; no test reaches GitHub.
describe('the hub nudges the reviewers of an uncleared approval gate', () => {
  const H = 60 * MIN
  const EMPTY: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [] }
  const NUDGED = { nudgeAfterMs: 72 * H }
  const DESIGN_72 = gate({ id: 'design', stage: 'pr', paths: ['src/page/**'], reviewers: ['ana', 'acme/design'], ...NUDGED })
  const PRODUCT_72 = gate({ id: 'product', stage: 'story', labels: ['needs-product'], reviewers: ['pat'], clearedBy: 'label:product-ok', ...NUDGED })
  const policyWith = (approvals: ApprovalGate[]): RepoPolicy => ({ ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: false, storyDefault: 'active', approvals })
  const waitingPr = (hours: number, over: Partial<PrSnapshot> = {}): PrSnapshot => prFacts({ checks: 'success', files: ['src/page/foo.tsx'], createdAt: isoAt(-hours * H), ...over })
  const waitingStory = (hours: number, labels: string[] = ['needs-product'], over: Partial<IssueFacts> = {}): IssueFacts => storyFacts({ labels: ['story', ...labels], createdAt: isoAt(-hours * H), ...over })
  const asOwner = <T>(login: string, run: () => Promise<T>): Promise<T> => {
    const before = setOwner({ login, name: login })
    return run().finally(() => { setOwner(before) })
  }

  async function nudgeRig(o: { prs?: PrSnapshot[]; issues?: IssueFacts[]; approvals: ApprovalGate[]; lease?: boolean }) {
    const clock = { at: T0 }
    const state = createMemoryStateStore()
    const owner = createHubOwnerLeases({ store: state, holder: 'hub', classes: o.lease === false ? [] : ['github'], runners: new Set(['github']) })
    await owner.tick()
    const calls: string[][] = []
    const gh = { run: async (args: string[]) => { calls.push([...args]); return { stdout: '', stderr: '' } } }
    const automation = createAutomationWriter(writableAutomationStore(state))
    const records: AutomationRecord[] = []
    const prs = o.prs ?? []
    const issues = o.issues ?? []
    const policy = () => ({ repos: { [FX_REPO]: policyWith(o.approvals) } })
    let ids = 0
    const makeRunner = () => createGithubRunner({
      rowFeed: testRowFeed({ github: () => ({ issues, prs, envs: [], problem: null }), threads: () => [], ledger: () => ({ ...EMPTY, automation: records }), policy }, () => new Date(clock.at)),
      threads: { list: async () => [], command: async () => ({}) },
      github: () => ({ github: { issues, prs, envs: [], problem: null }, graphs: [] }),
      ledger: () => ({ ...EMPTY, automation: records }),
      policy,
      automation,
      claims: createEffectClaims({ store: state, holder: `hub-${++ids}`, warn: () => undefined, now: () => new Date(clock.at) }),
      holds: async () => owner.holds('github'),
      gh,
      reviewed: { get: () => undefined, has: () => false, mark: () => undefined },
      repoFile: async () => null,
      readBack: async () => ({ failed: [] }),
      inputs: { knownEpics: () => undefined, recoverStaleChecks: async () => undefined },
      now: () => new Date(clock.at),
      newId: () => `cmd-${++ids}`,
      warn: () => undefined,
    })
    const refresh = async (): Promise<void> => { records.splice(0, records.length, ...(await readSharedLedger(state, () => undefined)).automation.map(([, record]) => record)) }
    const comments = (kind: 'pr' | 'issue'): string[][] => calls.filter((c) => c[0] === kind && c[1] === 'comment')
    return { runner: makeRunner(), makeRunner, clock, refresh, comments, stored: async () => (await readSharedLedger(state, () => undefined)).automation.map(([, record]) => record) }
  }

  it('posts one comment on a PR held on the design gate past nudge_after, naming the reviewers, and no second one on later ticks', () => asOwner('acme', async () => {
    const r = await nudgeRig({ prs: [waitingPr(80)], approvals: [DESIGN_72] })
    await r.runner.pass()
    expect(r.comments('pr')).toEqual([['pr', 'comment', '7', '--repo', FX_REPO, '--body', 'Waiting 80h on design approval: @ana @acme/design']])
    expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'approval-nudge', threadId: `pr:${FX_REPO}#7`, key: `design@${'a'.repeat(40)}`, value: null })])
    await r.runner.pass()
    await r.refresh()
    r.clock.at += 5 * MIN
    await r.makeRunner().pass()
    expect(r.comments('pr')).toHaveLength(1)
  }))

  it('posts one comment on a story held on the product gate past nudge_after, on the issue', () => asOwner('acme', async () => {
    const r = await nudgeRig({ issues: [waitingStory(100)], approvals: [PRODUCT_72] })
    await r.runner.pass()
    expect(r.comments('issue')).toEqual([['issue', 'comment', '5', '--repo', FX_REPO, '--body', 'Waiting 100h on product approval: @pat']])
    await r.runner.pass()
    await r.refresh()
    await r.makeRunner().pass()
    expect(r.comments('issue')).toHaveLength(1)
  }))

  it('posts nothing at 71 hours and one comment once the clock passes 72, with no row change in between', () => asOwner('acme', async () => {
    const r = await nudgeRig({ prs: [waitingPr(71)], approvals: [DESIGN_72] })
    await r.runner.pass()
    expect(r.comments('pr')).toEqual([])
    r.clock.at += 61 * MIN
    await r.runner.pass()
    expect(r.comments('pr')).toHaveLength(1)
  }))

  it('posts again for a new head sha, once per gate and head', () => asOwner('acme', async () => {
    const prs = [waitingPr(80)]
    const r = await nudgeRig({ prs, approvals: [DESIGN_72] })
    await r.runner.pass()
    await r.refresh()
    prs[0] = waitingPr(80, { headSha: 'b'.repeat(40) })
    await r.makeRunner().pass()
    await r.refresh()
    await r.makeRunner().pass()
    expect(r.comments('pr')).toHaveLength(2)
  }))

  it('posts nothing when the gate is cleared, has no nudge_after, names no reviewer, or the hub lacks the github lease', () => asOwner('acme', async () => {
    const cases: Array<[string, Parameters<typeof nudgeRig>[0]]> = [
      ['approved PR', { prs: [waitingPr(80, { reviewDecision: 'APPROVED' })], approvals: [DESIGN_72] }],
      ['no nudge_after', { prs: [waitingPr(80)], approvals: [gate({ id: 'design', stage: 'pr', paths: ['src/page/**'], reviewers: ['ana'] })] }],
      ['no reviewers', { prs: [waitingPr(80)], approvals: [gate({ id: 'design', stage: 'pr', paths: ['src/page/**'], ...NUDGED })] }],
      ['cleared story', { issues: [waitingStory(100, ['needs-product', 'product-ok'])], approvals: [PRODUCT_72] }],
      ['draft PR', { prs: [waitingPr(80, { isDraft: true })], approvals: [DESIGN_72] }],
      ['no lease', { prs: [waitingPr(80)], approvals: [DESIGN_72], lease: false }],
    ]
    for (const [name, o] of cases) {
      const r = await nudgeRig(o)
      await r.runner.pass()
      expect([...r.comments('pr'), ...r.comments('issue')], name).toEqual([])
    }
  }))

  it('posts nothing on a repo that neither the install owner nor a nudge org owns', () => asOwner('somebody-else', async () => {
    const r = await nudgeRig({ prs: [waitingPr(80)], approvals: [DESIGN_72] })
    await r.runner.pass()
    expect(r.comments('pr')).toEqual([])
  }))
})
