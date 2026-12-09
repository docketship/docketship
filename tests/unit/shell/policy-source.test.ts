import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import { createPolicySource } from '../../../packages/hub/src/github-read/policy-source.js'
import { readRegistry } from '../../../src/config/registry.js'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

describe('createPolicySource', () => {
  it('keeps a registry entry\'s explicit empty autostart labels, so autostart takes any ready story, and an entry with no labels still needs approved', () => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-labels-'))
    const path = join(dir, 'projects.json')
    writeFileSync(path, JSON.stringify([
      { name: 'any', dir: '/work/any', tracker: 'github acme/any', autostart: { max: 1, labels: [] } },
      { name: 'default', dir: '/work/default', tracker: 'github acme/default', autostart: { max: 2 } },
    ]))
    const repos = createPolicySource({ projects: () => readRegistry(path) }).snapshot().repos
    expect(repos['acme/any']?.autostart).toEqual({ max: 1, labels: [] })
    expect(repos['acme/default']?.autostart).toEqual({ max: 2, labels: ['approved'] })
  })

  it('resolves each github-tracker project to a RepoPolicy keyed by lowercase owner/repo', () => {
    const src = createPolicySource({
      projects: () => [
        {
          name: 'docketship',
          tracker: 'github example-owner/docketship',
          risk: 'low',
          auto_merge: true,
          story_default: 'proposed',
          stale_after: '2d',
          epic_stale_after: '10d',
          stall_limit: '45m',
          merge_hold: { hold: ['migrations'], hold_paths: ['db/**'] },
        },
      ],
    })

    expect(src.snapshot()).toEqual({
      repos: {
        'example-owner/docketship': {
          // reqts/owner-only-rule-version.md: a hash of the owner-only list and the _owner-only template.
          answerRuleVersion: expect.any(String),
          stallLimitMs: 45 * MIN,
          staleAfterMs: 2 * DAY,
          epicStaleAfterMs: 10 * DAY,
          autoMerge: true,
          risk: 'low',
          mergeHold: { hold: ['migrations'], holdPaths: ['db/**'], labels: [] },
          storyDefault: 'proposed',
          autoMergeWindowMs: 6 * HOUR,
          autostart: null,
          approvalLabels: DEFAULT_REPO_POLICY.approvalLabels,
          trustedAuthors: [],
          holds: [],
          afterPr: 'checks',
          reviewStandard: { procedure: 'moscow', required: ['M', 'S'] },
          promotionBranch: null,
          fixSkipChecks: ['moscow-review', 'hygiene', 'comment-present'],
          reviewerNudge: true,
        },
      },
    })
  })

  it('fills package defaults for a project that sets nothing but its tracker', () => {
    const src = createPolicySource({ projects: () => [{ tracker: 'github o/r' }] })

    expect(src.snapshot().repos['o/r']).toEqual({
      answerRuleVersion: expect.any(String),
      stallLimitMs: DEFAULT_REPO_POLICY.stallLimitMs,
      staleAfterMs: DEFAULT_REPO_POLICY.staleAfterMs,
      epicStaleAfterMs: DEFAULT_REPO_POLICY.epicStaleAfterMs,
      autoMerge: false,
      risk: 'some',
      mergeHold: { hold: [], holdPaths: [], labels: [] },
      storyDefault: 'active',
      autoMergeWindowMs: 6 * HOUR,
      autostart: null,
      approvalLabels: DEFAULT_REPO_POLICY.approvalLabels,
      trustedAuthors: [],
      holds: [],
      afterPr: 'checks',
      reviewStandard: { procedure: 'moscow', required: ['M', 'S'] },
      promotionBranch: null,
      fixSkipChecks: ['moscow-review', 'hygiene', 'comment-present'],
      reviewerNudge: true,
    })
  })

  it('threads a holds entry to RepoPolicy.holds, with unless null when absent (docketship flux-gates)', () => {
    const src = createPolicySource({
      projects: () => [
        {
          tracker: 'github o/r',
          holds: [
            { labels: ['domain/physics', 'domain/data'], unless: 'domain-reviewed', waiting_on: 'MechE sign-off' },
            { labels: ['legal'], waiting_on: 'counsel' },
          ],
        },
      ],
    })
    expect(src.snapshot().repos['o/r']?.holds).toEqual([
      { labels: ['domain/physics', 'domain/data'], unless: 'domain-reviewed', waitingOn: 'MechE sign-off' },
      { labels: ['legal'], unless: null, waitingOn: 'counsel' },
    ])
  })

  it('threads trusted_authors to RepoPolicy.trustedAuthors, and a repo file list replaces the registry list (docketship#3289)', () => {
    const registry = createPolicySource({ projects: () => [{ tracker: 'github o/r', trusted_authors: ['alice'] }] })
    expect(registry.snapshot().repos['o/r']?.trustedAuthors).toEqual(['alice'])
    const file = createPolicySource({ projects: () => [{ tracker: 'github o/r', trusted_authors: ['alice'] }], repoFile: () => ({ trusted_authors: ['bob'] }) })
    expect(file.snapshot().repos['o/r']?.trustedAuthors).toEqual(['bob'])
  })

  it('a repo file holds list replaces the registry holds list', () => {
    const src = createPolicySource({
      projects: () => [{ tracker: 'github o/r', holds: [{ labels: ['a'], waiting_on: 'registry' }] }],
      repoFile: () => ({ holds: [{ labels: ['b'], unless: 'ok', waiting_on: 'file' }] }),
    })
    expect(src.snapshot().repos['o/r']?.holds).toEqual([{ labels: ['b'], unless: 'ok', waitingOn: 'file' }])
  })

  it('lets scope_risk.story win over risk, as the work graph does', () => {
    const src = createPolicySource({ projects: () => [{ tracker: 'github o/r', risk: 'high', scope_risk: { story: 'low' } }] })

    expect(src.snapshot().repos['o/r']?.risk).toBe('low')
  })

  it('derives storyDefault from risk when story_default is unset: some and high propose, low and unset activate', () => {
    const src = createPolicySource({
      projects: () => [
        { tracker: 'github o/some', risk: 'some' },
        { tracker: 'github o/high', risk: 'high' },
        { tracker: 'github o/low', risk: 'low' },
        { tracker: 'github o/unset' },
        { tracker: 'github o/explicit', risk: 'some', story_default: 'active' },
      ],
    })
    const repos = src.snapshot().repos

    expect(Object.fromEntries(Object.entries(repos).map(([k, v]) => [k, v.storyDefault]))).toEqual({
      'o/some': 'proposed',
      'o/high': 'proposed',
      'o/low': 'active',
      'o/unset': 'active',
      'o/explicit': 'active',
    })
  })

  // docketship flux-gates (Gap 2): the approval gate reads the same story-scope risk the merge decision reads.
  it('derives storyDefault from scope_risk.story ?? risk: high with scope_risk.story low activates, high alone still proposes', () => {
    const src = createPolicySource({
      projects: () => [
        { tracker: 'github o/scoped', risk: 'high', scope_risk: { story: 'low' } },
        { tracker: 'github o/flat', risk: 'high' },
        { tracker: 'github o/scoped-up', risk: 'low', scope_risk: { story: 'some' } },
        { tracker: 'github o/explicit', risk: 'high', scope_risk: { story: 'low' }, story_default: 'proposed' },
      ],
    })
    const repos = src.snapshot().repos

    expect(Object.fromEntries(Object.entries(repos).map(([k, v]) => [k, v.storyDefault]))).toEqual({
      'o/scoped': 'active',
      'o/flat': 'proposed',
      'o/scoped-up': 'proposed',
      'o/explicit': 'proposed',
    })
  })

  it('approvalLabels defaults to the package list and a repo file replaces it, [] included', () => {
    const defaults = ['risk/security', 'risk/irreversible', 'compliance/*', 'needs-decision']
    expect(DEFAULT_REPO_POLICY.approvalLabels).toEqual(defaults)
    const bare = createPolicySource({ projects: () => [{ tracker: 'github o/r' }] })
    expect(bare.snapshot().repos['o/r']?.approvalLabels).toEqual(defaults)
    const custom = createPolicySource({ projects: () => [{ tracker: 'github o/r' }], repoFile: () => ({ approval_labels: ['risk/data'] }) })
    expect(custom.snapshot().repos['o/r']?.approvalLabels).toEqual(['risk/data'])
    const off = createPolicySource({ projects: () => [{ tracker: 'github o/r' }], repoFile: () => ({ approval_labels: [] }) })
    expect(off.snapshot().repos['o/r']?.approvalLabels).toEqual([])
  })

  it('answerOwnerOnly is unset by default and a repo entry or file sets it (docketship#2700)', () => {
    const bare = createPolicySource({ projects: () => [{ tracker: 'github o/r' }] })
    expect(bare.snapshot().repos['o/r']?.answerOwnerOnly).toBeUndefined()
    const entry = createPolicySource({ projects: () => [{ tracker: 'github o/r', answer_pass: { owner_only: ['secret'] } }] })
    expect(entry.snapshot().repos['o/r']?.answerOwnerOnly).toEqual(['secret'])
    const file = createPolicySource({ projects: () => [{ tracker: 'github o/r', answer_pass: { owner_only: ['secret'] } }], repoFile: () => ({ answer_pass: { owner_only: ['spend', 'pricing page'] } }) })
    expect(file.snapshot().repos['o/r']?.answerOwnerOnly).toEqual(['spend', 'pricing page'])
  })

  it('a projects.json entry that carries answer_pass.james_only sets answerOwnerOnly, with james-done-when read as owner-done-when (#3361)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-answer-pass-'))
    const path = join(dir, 'projects.json')
    writeFileSync(path, JSON.stringify([
      { name: 'old', dir: '/work/old', tracker: 'github acme/old', answer_pass: { james_only: ['secret', 'james-done-when'] } },
      { name: 'new', dir: '/work/new', tracker: 'github acme/new', answer_pass: { owner_only: ['secret', 'owner-done-when'] } },
    ]))
    const repos = createPolicySource({ projects: () => readRegistry(path) }).snapshot().repos
    expect(repos['acme/old']?.answerOwnerOnly).toEqual(['secret', 'owner-done-when'])
    expect(repos['acme/new']?.answerOwnerOnly).toEqual(['secret', 'owner-done-when'])
  })

  it('skips a project with no github tracker', () => {
    const src = createPolicySource({ projects: () => [{ name: 'local-only' }, { tracker: 'local' }, { tracker: 'github o/r' }] })

    expect(Object.keys(src.snapshot().repos)).toEqual(['o/r'])
  })

  it('merge_window parses into autoMergeWindowMs, in h or d, and 0 merges as soon as checks pass (#1146)', () => {
    const src = createPolicySource({
      projects: () => [
        { tracker: 'github o/zero', merge_window: '0' },
        { tracker: 'github o/hours', merge_window: '2h' },
        { tracker: 'github o/days', merge_window: '1d' },
        { tracker: 'github o/default' },
      ],
    })
    const repos = src.snapshot().repos

    expect(repos['o/zero']?.autoMergeWindowMs).toBe(0)
    expect(repos['o/hours']?.autoMergeWindowMs).toBe(2 * HOUR)
    expect(repos['o/days']?.autoMergeWindowMs).toBe(24 * HOUR)
    expect(repos['o/default']?.autoMergeWindowMs).toBe(6 * HOUR)
  })

  it('warns and keeps the 6 h default for a merge_window it cannot read', () => {
    const warn = vi.fn()
    const src = createPolicySource({ projects: () => [{ tracker: 'github o/r', merge_window: 'soon' }], warn })

    expect(src.snapshot().repos['o/r']?.autoMergeWindowMs).toBe(6 * HOUR)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('merge_window'))
  })

  it('warns and uses the default for an unparseable duration', () => {
    const warn = vi.fn()
    const src = createPolicySource({ projects: () => [{ tracker: 'github o/r', stale_after: 'soon', stall_limit: '5h' }], warn })
    const policy = src.snapshot().repos['o/r']

    expect(policy?.staleAfterMs).toBe(DEFAULT_REPO_POLICY.staleAfterMs)
    expect(policy?.stallLimitMs).toBe(DEFAULT_REPO_POLICY.stallLimitMs)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('lays a repo override file over the registry entry and only adds to merge_hold', () => {
    const src = createPolicySource({
      projects: () => [{ tracker: 'github o/r', risk: 'some', stall_limit: '30m', merge_hold: { hold: ['a'], hold_paths: [], labels: [] } }],
      repoFile: (repo) => (repo === 'o/r' ? { risk: 'low', stall_limit: '10m', merge_hold: { hold: ['b'], hold_paths: ['x/**'], labels: [] } } : null),
    })
    const policy = src.snapshot().repos['o/r']

    expect(policy?.risk).toBe('low')
    expect(policy?.stallLimitMs).toBe(10 * MIN)
    expect(policy?.mergeHold).toEqual({ hold: ['a', 'b'], holdPaths: ['x/**'], labels: [] })
  })

  it('merge_hold.labels: the override file adds to the registry list and cannot remove from it (docketship#730)', () => {
    const src = createPolicySource({
      projects: () => [{ tracker: 'github o/r', merge_hold: { hold: [], hold_paths: [], labels: ['risk/security'] } }],
      repoFile: () => ({ merge_hold: { hold: [], hold_paths: [], labels: ['risk/data'] } }),
    })
    expect(src.snapshot().repos['o/r']?.mergeHold.labels).toEqual(['risk/security', 'risk/data'])
    const bare = createPolicySource({
      projects: () => [{ tracker: 'github o/r', merge_hold: { hold: [], hold_paths: [], labels: ['risk/security'] } }],
      repoFile: () => ({ risk: 'low', merge_hold: { hold: [], hold_paths: [], labels: [] } }),
    })
    expect(bare.snapshot().repos['o/r']?.mergeHold.labels).toEqual(['risk/security'])
  })

  it('reads the project list on every snapshot', () => {
    let projects = [{ tracker: 'github o/a' }]
    const src = createPolicySource({ projects: () => projects })
    expect(Object.keys(src.snapshot().repos)).toEqual(['o/a'])

    projects = [{ tracker: 'github o/b' }]
    expect(Object.keys(src.snapshot().repos)).toEqual(['o/b'])
  })
})

// docketship#2349: what the loop waits for after a PR opens, the review standard and the promotion branch.
describe('createPolicySource: afterPr, reviewStandard and promotionBranch', () => {
  const snapshot = (project: Record<string, unknown>, warn = vi.fn()) => ({ policy: createPolicySource({ projects: () => [{ tracker: 'github o/r', ...project }], warn }).snapshot().repos['o/r'], warn })

  it('defaults to waiting for checks, MoSCoW M and S, and no promotion branch', () => {
    const { policy, warn } = snapshot({})
    expect(policy?.afterPr).toBe('checks')
    expect(policy?.reviewStandard).toEqual({ procedure: 'moscow', required: ['M', 'S'] })
    expect(policy?.promotionBranch).toBeNull()
    expect(warn).not.toHaveBeenCalled()
  })

  it.each(['checks', 'ai-review', 'none'])('reads after_pr %s', (value) => {
    expect(snapshot({ after_pr: value }).policy?.afterPr).toBe(value)
  })

  it('warns and waits for checks on an after_pr it cannot read', () => {
    const { policy, warn } = snapshot({ after_pr: 'moscow' })
    expect(policy?.afterPr).toBe('checks')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('after_pr'))
  })

  it('reads review_standard as an adversarial review with its own severities', () => {
    expect(snapshot({ review_standard: { procedure: 'adversarial', required: ['critical', 'high'] } }).policy?.reviewStandard).toEqual({ procedure: 'adversarial', required: ['critical', 'high'] })
  })

  it('reads a MoSCoW review_standard that requires M, S and C', () => {
    expect(snapshot({ review_standard: { required: 'M,S,C' } }).policy?.reviewStandard).toEqual({ procedure: 'moscow', required: ['M', 'S', 'C'] })
  })

  it('warns and keeps the default standard for a review_standard it cannot read', () => {
    const { policy, warn } = snapshot({ review_standard: { procedure: 'moscow', required: ['S'] } })
    expect(policy?.reviewStandard).toEqual({ procedure: 'moscow', required: ['M', 'S'] })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('review_standard'))
  })

  // docketship#4585
  it('reads lesson_promote_after from the registry file, and warns and keeps the default for a value without two positive whole numbers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-lesson-'))
    const path = join(dir, 'projects.json')
    writeFileSync(path, JSON.stringify([
      { name: 'good', dir: '/work/good', tracker: 'github acme/good', lesson_promote_after: { helped: 2, stories: 2 } },
      { name: 'half', dir: '/work/half', tracker: 'github acme/half', lesson_promote_after: { helped: 2 } },
      { name: 'zero', dir: '/work/zero', tracker: 'github acme/zero', lesson_promote_after: { helped: 0, stories: 2 } },
      { name: 'none', dir: '/work/none', tracker: 'github acme/none' },
    ]))
    const warn = vi.fn()
    const repos = createPolicySource({ projects: () => readRegistry(path), warn }).snapshot().repos
    expect(repos['acme/good']?.lessonPromoteAfter).toEqual({ helped: 2, stories: 2 })
    for (const repo of ['acme/half', 'acme/zero', 'acme/none']) expect(repos[repo]?.lessonPromoteAfter, repo).toBeUndefined()
    expect(warn.mock.calls.map(([message]) => String(message).split(' ')[0])).toEqual(['half:', 'zero:'])
  })

  it('reads promotion_branch', () => {
    expect(snapshot({ promotion_branch: 'main' }).policy?.promotionBranch).toBe('main')
  })

  // reqts/fix-skips-process-checks.md
  it('defaults fix.skip_checks to the process checks a Fix cannot clear', () => {
    expect(snapshot({}).policy?.fixSkipChecks).toEqual(['moscow-review', 'hygiene', 'comment-present'])
    expect(snapshot({}).policy?.reviewerNudge).toBe(true)
    expect(snapshot({ reviewer_nudge: false }).policy?.reviewerNudge).toBe(false)
  })

  it('reads fix.skip_checks from the registry entry, and an empty list turns the skip off', () => {
    expect(snapshot({ fix: { skip_checks: ['lint-docs'] } }).policy?.fixSkipChecks).toEqual(['lint-docs'])
    expect(snapshot({ fix: { skip_checks: [] } }).policy?.fixSkipChecks).toEqual([])
  })

  it('lets the repo override file replace fix.skip_checks', () => {
    const src = createPolicySource({ projects: () => [{ tracker: 'github o/r' }], repoFile: () => ({ fix: { skip_checks: [] } }) })
    expect(src.snapshot().repos['o/r']?.fixSkipChecks).toEqual([])
  })

  // docketship#4089
  it('has no verify gate by default, and reads verify from the registry entry with a 10 minute default timeout', () => {
    expect(snapshot({}).policy?.verify).toBeUndefined()
    expect(snapshot({ verify: { cmd: 'pnpm typecheck' } }).policy?.verify).toEqual({ cmd: 'pnpm typecheck', timeoutMs: 10 * MIN })
    expect(snapshot({ verify: { cmd: 'pnpm test', timeout: '25m' } }).policy?.verify).toEqual({ cmd: 'pnpm test', timeoutMs: 25 * MIN })
  })

  it('lets the repo override file set verify over the registry entry', () => {
    const src = createPolicySource({ projects: () => [{ tracker: 'github o/r', verify: { cmd: 'old' } }], repoFile: () => ({ verify: { cmd: 'pnpm typecheck && pnpm test', timeout: '5m' } }) })
    expect(src.snapshot().repos['o/r']?.verify).toEqual({ cmd: 'pnpm typecheck && pnpm test', timeoutMs: 5 * MIN })
  })

  it('warns and sets no gate for a verify it cannot read', () => {
    const { policy, warn } = snapshot({ verify: { cmd: '   ' } })
    expect(policy?.verify).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('verify'))
  })

  // docketship#4108
  it('reads sandbox from the registry entry and leaves it unset for a repo with no key', () => {
    expect(snapshot({}).policy?.sandbox).toBeUndefined()
    expect(snapshot({ sandbox: 'none' }).policy?.sandbox).toBe('none')
    expect(snapshot({ sandbox: 'container' }).policy?.sandbox).toBe('container')
  })

  it('lets the repo override file set sandbox over the registry entry', () => {
    const src = createPolicySource({ projects: () => [{ tracker: 'github o/r', sandbox: 'none' }], repoFile: () => ({ sandbox: 'container' }) })
    expect(src.snapshot().repos['o/r']?.sandbox).toBe('container')
  })

  it('lets the repo override file set all three over the registry entry', () => {
    const src = createPolicySource({
      projects: () => [{ tracker: 'github o/r', after_pr: 'checks' }],
      repoFile: () => ({ after_pr: 'ai-review', review_standard: { procedure: 'adversarial', required: ['high'] }, promotion_branch: 'release' }),
    })
    const policy = src.snapshot().repos['o/r']
    expect(policy?.afterPr).toBe('ai-review')
    expect(policy?.reviewStandard).toEqual({ procedure: 'adversarial', required: ['high'] })
    expect(policy?.promotionBranch).toBe('release')
  })
})
