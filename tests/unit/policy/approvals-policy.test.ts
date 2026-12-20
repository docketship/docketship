import { describe, expect, it } from 'vitest'
import { approvalGatesOf, journeysOf } from '../../../src/policy/approvals.js'
import { POLICY_KEYS, PolicySchema } from '../../../src/policy/keys.js'
import { resolvePolicy, withRepoFile } from '../../../src/policy/resolver.js'
import { EMPTY_DEFAULT_CONFIG, type DefaultConfig } from '../../../src/policy/default-config.js'

const design = { id: 'design', when: { stage: 'pr', paths: ['src/page/**'] }, reviewers: ['ana'] }
const parse = (v: unknown) => PolicySchema.safeParse(v)

describe('PolicySchema approvals', () => {
  it('is a listed policy key, with journeys', () => {
    expect(POLICY_KEYS).toContain('approvals')
    expect(POLICY_KEYS).toContain('journeys')
  })

  it('accepts a gate with paths, labels, reviewers, a label clearance and a nudge', () => {
    const gate = { id: 'security', when_hint: 'Auth or secrets change', when: { stage: 'both', paths: ['src/auth/**'], labels: ['risk/security'] }, reviewers: ['ana', '@acme/sec'], cleared_by: 'label:security-ok', nudge_after: '72h', blocks_start: false, blocks_merge: true }
    expect(parse({ approvals: [gate] })).toMatchObject({ success: true, data: { approvals: [gate] } })
  })

  it.each([
    ['an empty id', { ...design, id: '' }],
    ['an unknown stage', { ...design, when: { stage: 'epic', paths: ['a'] } }],
    ['a when with neither paths nor labels', { ...design, when: { stage: 'pr' } }],
    ['an empty paths list', { ...design, when: { stage: 'pr', paths: [] } }],
    ['an empty labels list', { ...design, when: { stage: 'pr', labels: [] } }],
    ['a cleared_by that is not approval or label:<name>', { ...design, cleared_by: 'merge' }],
    ['an empty label clearance', { ...design, cleared_by: 'label:' }],
    ['a nudge_after that is not <n>d or <n>h', { ...design, nudge_after: '72m' }],
    ['an empty when_hint', { ...design, when_hint: '' }],
    ['an unknown key', { ...design, extra: true }],
  ])('rejects %s', (_name, gate) => {
    expect(parse({ approvals: [gate] }).success).toBe(false)
  })

  it('rejects two gates with the same id inside one layer', () => {
    expect(parse({ approvals: [design, design] }).success).toBe(false)
  })
})

describe('PolicySchema journeys', () => {
  it('accepts features_dir, a sandbox runner and a cmd runner with its cmd', () => {
    expect(parse({ journeys: { features_dir: '.ai/skills/verify-flux/features', runner: 'sandbox' } }).success).toBe(true)
    expect(parse({ journeys: { runner: 'cmd', cmd: 'scripts/flux-ctl journey' } }).success).toBe(true)
  })

  it('rejects runner cmd without a cmd, an unknown runner, an empty dir and an unknown key', () => {
    expect(parse({ journeys: { runner: 'cmd' } }).success).toBe(false)
    expect(parse({ journeys: { runner: 'vm' } }).success).toBe(false)
    expect(parse({ journeys: { features_dir: '' } }).success).toBe(false)
    expect(parse({ journeys: { nope: 1 } }).success).toBe(false)
  })
})

describe('approvalGatesOf', () => {
  it('returns an empty list for an absent value', () => {
    expect(approvalGatesOf(undefined)).toEqual([])
  })

  it('fills defaults: approval clearance, block start for story and both, block merge for pr and both, no nudge', () => {
    const [story, pr, both] = approvalGatesOf([
      { id: 's', when: { stage: 'story', labels: ['x'] } },
      { id: 'p', when: { stage: 'pr', labels: ['x'] } },
      { id: 'b', when: { stage: 'both', labels: ['x'] } },
    ])
    expect(story).toMatchObject({ stage: 'story', clearedBy: 'approval', blocksStart: true, blocksMerge: false, nudgeAfterMs: null, paths: [], reviewers: [] })
    expect(pr).toMatchObject({ blocksStart: false, blocksMerge: true })
    expect(both).toMatchObject({ blocksStart: true, blocksMerge: true })
  })

  it('reads explicit flags and converts nudge_after to milliseconds', () => {
    const [g] = approvalGatesOf([{ id: 'd', when: { stage: 'both', paths: ['a/**'] }, blocks_start: false, blocks_merge: false, nudge_after: '3d', cleared_by: 'label:ok', reviewers: ['ana'], when_hint: 'UI' }])
    expect(g).toMatchObject({ blocksStart: false, blocksMerge: false, nudgeAfterMs: 3 * 86_400_000, clearedBy: 'label:ok', reviewers: ['ana'], whenHint: 'UI' })
  })
})

describe('journeysOf', () => {
  it('is undefined when unset and defaults the runner to sandbox when set', () => {
    expect(journeysOf(undefined)).toBeUndefined()
    expect(journeysOf({ features_dir: 'f' })).toEqual({ featuresDir: 'f', runner: 'sandbox' })
    expect(journeysOf({ runner: 'cmd', cmd: 'c' })).toEqual({ runner: 'cmd', cmd: 'c' })
  })
})

describe('approvals layering', () => {
  const defaults = (policy: object): DefaultConfig => ({ ...EMPTY_DEFAULT_CONFIG, policy: PolicySchema.parse(policy) })
  const secWs = { id: 'security', when: { stage: 'pr', labels: ['risk/security'] }, reviewers: ['sec-team'], nudge_after: '24h' }

  it('adds a repo gate with a new id beside the workspace gates', () => {
    const r = resolvePolicy(defaults({ approvals: [secWs] }), {}, { approvals: [design] } as never)
    expect((r.approvals.value as { id: string }[]).map((g) => g.id)).toEqual(['security', 'design'])
  })

  it('keeps the workspace gate when a repo file gate has the same id, so the repo cannot weaken it', () => {
    const weaker = { id: 'security', when: { stage: 'pr', labels: ['never-matches'] }, blocks_merge: false }
    const r = resolvePolicy(defaults({ approvals: [secWs] }), {}, { approvals: [weaker] } as never)
    expect(r.approvals.value).toEqual([secWs])
    expect(r.approvals.layer).toBe('repo-file')
  })

  it('applies the same rule through withRepoFile on a registry entry', () => {
    const merged = withRepoFile({ approvals: [secWs] } as never, { approvals: [{ ...secWs, reviewers: ['x'] }, design] } as never) as { approvals: { id: string; reviewers?: string[] }[] }
    expect(merged.approvals.map((g) => g.id)).toEqual(['security', 'design'])
    expect(merged.approvals[0]!.reviewers).toEqual(['sec-team'])
  })

  it('resolves journeys from the repo file over the default config', () => {
    const r = resolvePolicy(defaults({ journeys: { features_dir: 'a' } }), {}, { journeys: { features_dir: 'b' } } as never)
    expect(r.journeys.value).toEqual({ features_dir: 'b' })
  })

  it('leaves approvals unset when no layer sets it', () => {
    expect(resolvePolicy(defaults({})).approvals).toEqual({ value: undefined, layer: 'unset' })
  })
})

describe('approvals reviewer_labels (reqts/approvals-reviewer-reply.md)', () => {
  const gate = { id: 'domain', when: { stage: 'pr', labels: ['needs-a', 'needs-b'] }, reviewers: ['reviewer-a', 'Reviewer-B'], cleared_by: 'label:release-ok' }

  it('accepts a login-to-label map and hands it to the core as reviewerLabels', () => {
    const withLabels = { ...gate, reviewer_labels: { 'reviewer-a': 'needs-a', 'Reviewer-B': 'needs-b' } }
    expect(parse({ approvals: [withLabels] }).success).toBe(true)
    expect(approvalGatesOf([withLabels as never])[0]?.reviewerLabels).toEqual([{ login: 'reviewer-a', label: 'needs-a' }, { login: 'Reviewer-B', label: 'needs-b' }])
  })

  it('leaves reviewerLabels off a gate that has none', () => {
    expect(approvalGatesOf([gate as never])[0]).not.toHaveProperty('reviewerLabels')
  })

  it.each([
    ['a login that is not in reviewers', { 'someone-else': 'needs-a' }],
    ['a label that is not in when.labels', { 'reviewer-a': 'needs-z' }],
    ['an empty label', { 'reviewer-a': '' }],
  ])('rejects %s', (_name, reviewer_labels) => {
    expect(parse({ approvals: [{ ...gate, reviewer_labels }] }).success).toBe(false)
  })

  it('matches the login and the label in any case', () => {
    expect(parse({ approvals: [{ ...gate, reviewer_labels: { 'REVIEWER-b': 'NEEDS-B' } }] }).success).toBe(true)
  })
})
