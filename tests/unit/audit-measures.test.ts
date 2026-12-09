import { describe, expect, it } from 'vitest'
import { computeMeasures, cutAt, type AuditData } from '../../src/audit/measures.js'
import { renderAudit } from '../../src/audit/render.js'
import type { AuditPr, T3AuditThread, T3Item } from '../../src/audit/types.js'
import { DEFAULT_REPO_POLICY } from '../../src/core/model.js'

// docketship#824: each measure of `docketship audit` reads its counts from injected data, so no test touches T3, picker.db or gh.

const window = { since: '2026-10-23T00:00:00.000Z', until: '2026-10-25T00:00:00.000Z' }
const now = new Date('2026-10-25T00:00:00.000Z')
const policy = { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' as const }

const item = (type: string, at: string, payload: Record<string, unknown> = {}): T3Item => ({ type, status: null, at, payload })
const brief = (at: string, story: number): T3Item => item('user_message', at, { text: `Work story o/r#${story} "x"\nPolicy: merge=true risk=low decide=guess`, messageId: `m${story}` })
const ask = (at: string, header: string, question: string, options: string[]): T3Item =>
  item('user_input_request', at, { startedAt: at, questions: [{ header, question, options: options.map((label) => ({ label })) }] })
const thread = (id: string, story: number, createdAt: string, items: T3Item[]): T3AuditThread => ({ threadId: id, createdAt, repo: 'o/r', story, items: [brief(createdAt, story), ...items] })
const creditError = (at: string): T3Item => item('error', at, { failure: { code: 'provider_error', message: 'This request requires more credits, or fewer max_tokens' } })

const pr = (over: Partial<AuditPr>): AuditPr => ({
  number: 1, url: 'u', title: 't', isDraft: false, checks: 'success', mergeable: 'MERGEABLE', reviewDecision: null, headRef: 'story/x', baseRef: 'develop', headSha: 'a',
  labels: [], createdAt: '2026-10-24T00:00:00.000Z', body: '', files: ['src/a.ts'], filesTruncated: false, lastPushAt: '2026-10-24T00:00:00.000Z', ...over,
})

const data = (over: Partial<AuditData>): AuditData => ({ threads: [], ledger: [], prs: [], issues: [], policy, ...over })
const byId = (d: AuditData, id: string) => computeMeasures(d, window, now).find((m) => m.id === id)

describe('questions per started story', () => {
  it('counts a Tier 0 category per started story and marks it over', () => {
    const d = data({ threads: [
      thread('t1', 1, '2026-10-24T01:00:00.000Z', [ask('2026-10-24T01:05:00.000Z', 'Label', 'Add the approved_by label to the PR?', ['Yes', 'No'])]),
      thread('t2', 2, '2026-10-24T02:00:00.000Z', []),
    ] })
    const m = byId(d, 'questions:bookkeeping')
    expect(m).toMatchObject({ value: '1 (0.50 per story)', target: '0', over: true })
  })

  it('leaves a category without a Tier 0 target unmarked', () => {
    const d = data({ threads: [thread('t1', 1, '2026-10-24T01:00:00.000Z', [ask('2026-10-24T01:05:00.000Z', 'Approve', 'Approve story #1 as written?', ['Yes'])])] })
    expect(byId(d, 'questions:spec-approval')).toMatchObject({ target: '-', over: false })
  })
})

describe('merge questions where the verdict read allowed', () => {
  it('counts each merge question in a merge=true brief and says how many name a floor', () => {
    const d = data({ threads: [
      thread('t1', 1, '2026-10-24T01:00:00.000Z', [ask('2026-10-24T01:05:00.000Z', 'Merge #5', 'Merge PR #5 now?', ['Yes, merge PR #5'])]),
      thread('t2', 2, '2026-10-24T02:00:00.000Z', [ask('2026-10-24T02:05:00.000Z', 'Merge #6', 'Merge the develop -> main promotion PR #6?', ['Yes, merge PR #6'])]),
    ] })
    expect(byId(d, 'merge-allowed')).toMatchObject({ value: '2 (1 name a floor)', target: '0', over: true })
  })
})

describe('provider-error deaths', () => {
  it('reads died and relaunched counts, over when a death has no later thread on the story', () => {
    const d = data({ threads: [
      thread('t1', 1, '2026-10-24T01:00:00.000Z', [creditError('2026-10-24T01:00:05.000Z')]),
      thread('t2', 1, '2026-10-24T03:00:00.000Z', [item('assistant_message', '2026-10-24T03:01:00.000Z', { text: 'ok' })]),
      thread('t3', 2, '2026-10-24T01:30:00.000Z', [creditError('2026-10-24T01:30:05.000Z')]),
    ] })
    expect(byId(d, 'provider-deaths')).toMatchObject({ value: '2 died, 1 relaunched', target: 'all relaunched', over: true })
  })

  it('is not over when every death was relaunched', () => {
    const d = data({ threads: [
      thread('t1', 1, '2026-10-24T01:00:00.000Z', [creditError('2026-10-24T01:00:05.000Z')]),
      thread('t2', 1, '2026-10-24T03:00:00.000Z', []),
    ] })
    expect(byId(d, 'provider-deaths')).toMatchObject({ value: '1 died, 1 relaunched', over: false })
  })
})

describe('James restarts', () => {
  it('prints restart messages per day of the window', () => {
    const d = data({ threads: [thread('t1', 1, '2026-10-24T01:00:00.000Z', [item('user_message', '2026-10-24T05:00:00.000Z', { text: 'Continue', messageId: 'x' }), item('user_message', '2026-10-24T06:00:00.000Z', { text: 'retry', messageId: 'y' })])] })
    expect(byId(d, 'restarts')).toMatchObject({ value: '1.0 per day (2 in 2 days)', target: 'falling', over: false })
  })
})

describe('PR measures', () => {
  it('flags a green unheld PR open past the auto-merge window', () => {
    const d = data({ prs: [pr({ number: 7, createdAt: '2026-10-24T00:00:00.000Z' }), pr({ number: 8, createdAt: '2026-10-24T22:00:00.000Z' })] })
    expect(byId(d, 'green-unmerged')).toMatchObject({ value: '1 (#7)', target: '0', over: true })
  })

  // docketship#4197: the pause switch writes `merge-pause` records (subject `lane:<repo>`, or `lane:*`); the lane lands nothing while one stands, so its green PRs are held on purpose.
  it('does not count a green PR of a repo whose merge lane is paused', () => {
    const paused = { threadId: 'lane:o/r', rule: 'merge-pause' as const, key: null, value: 'release freeze', at: '2026-10-24T10:00:00.000Z' }
    const d = data({ repo: 'o/r', automation: [paused], prs: [pr({ number: 7 })] })
    expect(byId(d, 'green-unmerged')).toMatchObject({ value: '0', over: false })
  })

  it('does not count a green PR while the workspace merge lane is paused', () => {
    const paused = { threadId: 'lane:*', rule: 'merge-pause' as const, key: null, value: null, at: '2026-10-24T10:00:00.000Z' }
    expect(byId(data({ repo: 'o/r', automation: [paused], prs: [pr({ number: 7 })] }), 'green-unmerged')).toMatchObject({ value: '0', over: false })
  })

  it('counts a green PR again after the pause is resumed, and when only another repo is paused', () => {
    const pause = { threadId: 'lane:o/r', rule: 'merge-pause' as const, key: null, value: 'x', at: '2026-10-24T10:00:00.000Z' }
    const resume = { ...pause, rule: 'merge-resume' as const, value: null, at: '2026-10-24T11:00:00.000Z' }
    expect(byId(data({ repo: 'o/r', automation: [pause, resume], prs: [pr({ number: 7 })] }), 'green-unmerged')).toMatchObject({ value: '1 (#7)', over: true })
    expect(byId(data({ repo: 'o/r', automation: [{ ...pause, threadId: 'lane:o/other' }], prs: [pr({ number: 7 })] }), 'green-unmerged')).toMatchObject({ value: '1 (#7)', over: true })
  })

  it('cutAt drops a pause record pressed after the as-of instant', () => {
    const paused = { threadId: 'lane:o/r', rule: 'merge-pause' as const, key: null, value: 'x', at: '2026-10-25T00:00:00.000Z' }
    const cut = cutAt(data({ repo: 'o/r', automation: [paused], prs: [pr({ number: 7 })] }), '2026-10-24T12:00:00.000Z')
    expect(byId(cut, 'green-unmerged')).toMatchObject({ value: '1 (#7)', over: true })
  })

  it('does not count a PR that touches a hold path', () => {
    const held = { ...policy, mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] } }
    const d = data({ policy: held, prs: [pr({ number: 7, files: ['infra/a.tf'] })] })
    expect(byId(d, 'green-unmerged')).toMatchObject({ value: '0', over: false })
  })

  it('flags a red PR with no push for 24 hours and skips an external hold check', () => {
    const d = data({ prs: [
      pr({ number: 9, checks: 'failure', lastPushAt: '2026-10-23T20:00:00.000Z' }),
      pr({ number: 10, checks: 'failure', lastPushAt: '2026-10-24T20:00:00.000Z' }),
      pr({ number: 11, checks: 'failure', lastPushAt: '2026-10-23T00:00:00.000Z', failing: ['hygiene'] }),
    ] })
    expect(byId(d, 'red-stale')).toMatchObject({ value: '1 (#9)', target: '0', over: true })
  })

  it('flags a PR pending on a commit status for over an hour with no push for 24 hours (docketship#1459)', () => {
    const stuck = { name: 'moscow-review', since: '2026-10-24T01:00:00.000Z' }
    const d = data({ prs: [
      pr({ number: 12, checks: 'pending', lastPushAt: '2026-10-23T00:00:00.000Z', pendingStatus: stuck }),
      pr({ number: 13, checks: 'pending', lastPushAt: '2026-10-23T00:00:00.000Z' }),
    ] })
    expect(byId(d, 'red-stale')).toMatchObject({ value: '1 (#12)', target: '0', over: true })
  })
})

describe('ledger failures', () => {
  it('flags a rule with more than 10 failures for one subject', () => {
    const failure = (n: number) => ({ rule: 'stop-wakes', subject: 'o/r#557', at: `2026-10-24T01:${String(n).padStart(2, '0')}:00.000Z` })
    const d = data({ ledger: Array.from({ length: 11 }, (_, n) => failure(n)) })
    expect(byId(d, 'ledger-failures')).toMatchObject({ value: '1 (stop-wakes o/r#557: 11)', target: '0', over: true })
  })

  it('ignores a failure outside the window', () => {
    const d = data({ ledger: Array.from({ length: 11 }, () => ({ rule: 'stop-wakes', subject: 's', at: '2026-10-01T00:00:00.000Z' })) })
    expect(byId(d, 'ledger-failures')).toMatchObject({ value: '0', over: false })
  })
})

describe('story labels', () => {
  it('flags needs-decision with no Parked bullet and a stale agent-in-progress', () => {
    const d = data({
      issues: [
        { number: 1, labels: ['needs-decision'], body: 'text\n\n## Parked\n\nNone.\n', comments: [], updatedAt: '2026-10-24T00:00:00.000Z' },
        { number: 2, labels: ['needs-decision'], body: '## Parked\n\n- Which lane?\n', comments: [], updatedAt: '2026-10-24T00:00:00.000Z' },
        { number: 3, labels: ['agent-in-progress'], body: '', comments: [], updatedAt: '2026-10-23T00:00:00.000Z' },
        { number: 4, labels: ['agent-in-progress'], body: '', comments: [], updatedAt: '2026-10-24T23:00:00.000Z' },
      ],
    })
    expect(byId(d, 'stale-labels')).toMatchObject({ value: '2 (needs-decision #1, agent-in-progress #3)', target: '0', over: true })
  })
})

describe('render', () => {
  it('prints `over` next to a value above its target', () => {
    const text = renderAudit('o/r', window, computeMeasures(data({ prs: [pr({ number: 7 })] }), window, now))
    expect(text).toMatch(/green, unheld PRs open past the auto-merge window\s+1 \(#7\) over\s+0/)
    expect(text).toContain('o/r')
    expect(text).toContain('2026-10-23')
  })

  it('prints no `over` when every measure holds', () => {
    expect(renderAudit('o/r', window, computeMeasures(data({}), window, now))).not.toContain('over')
  })
})

describe('gh unavailable', () => {
  it('prints `unavailable` for the PR and label measures and no `over`', () => {
    const measures = computeMeasures(data({ prsError: 'HTTP 504', issuesError: 'HTTP 504' }), window, now)
    expect(measures.find((m) => m.id === 'green-unmerged')).toMatchObject({ value: 'unavailable (HTTP 504)', over: false })
    expect(measures.find((m) => m.id === 'stale-labels')).toMatchObject({ value: 'unavailable (HTTP 504)', over: false })
  })
})

describe('cutAt', () => {
  it('drops items after the instant, so a thread retried later still reads as dead at the snapshot', () => {
    const dead = thread('t1', 1, '2026-10-24T01:00:00.000Z', [creditError('2026-10-24T01:00:05.000Z'), item('assistant_message', '2026-10-24T09:00:00.000Z', { text: 'back' })])
    const live = data({ threads: [dead] })
    expect(byId(live, 'provider-deaths')).toMatchObject({ value: '0 died, 0 relaunched' })
    expect(computeMeasures(cutAt(live, '2026-10-24T05:00:00.000Z'), window, now).find((m) => m.id === 'provider-deaths')).toMatchObject({ value: '1 died, 0 relaunched', over: true })
  })

  it('drops a thread created after the instant and a ledger row after it', () => {
    const cut = cutAt(data({ threads: [thread('t1', 1, '2026-10-24T06:00:00.000Z', [])], ledger: [{ rule: 'r', subject: 's', at: '2026-10-24T06:00:00.000Z' }] }), '2026-10-24T05:00:00.000Z')
    expect(cut.threads).toEqual([])
    expect(cut.ledger).toEqual([])
  })
})
