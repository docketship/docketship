// docketship#3844: a check that failed on open PRs while `develop` itself was red, and that has since passed on `develop`, gets the PR brought up to date (GitHub's update-branch, with
// `expected_head_sha`) instead of a Fix thread. A re-run reuses the old merge ref, so the PR needs a new head. No test spawns `gh`; the updater is injected.
import { describe, expect, it } from 'vitest'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type EnvSnapshot, type RepoPolicy } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/launch/ids.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { envSnapshot, issueFacts, prSnapshot, threadFacts } from '../../helpers/row-feed.js'

const NOW = new Date('2026-11-19T12:00:00.000Z')
const REPO = 'acme/widgets'
const prKey = (n: number) => `pr:${REPO}#${n}`
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }
/** The hub saw develop red from 09:00; the tests below read develop green at NOW. */
const DEVELOP_RED: AutomationRecord = { threadId: REPO, rule: 'develop-red', key: 'develop', value: null, at: '2026-11-19T09:00:00.000Z' }
const develop = (checks: EnvSnapshot['checks'], sha = 'dev-sha-2'): EnvSnapshot => envSnapshot(REPO, 'develop', { checks, sha })
/** A red PR whose failing check ran at `checksAt`. */
const red = (n: number, checksAt: string, over: Parameters<typeof prSnapshot>[2] = {}) =>
  prSnapshot(REPO, n, { checks: 'failure', headSha: `head-${n}`, closes: [`story:${REPO}#${n}`], checksAt, failingChecks: [{ name: 'Repo checks', signature: 'FAILURE' }], ...over })

interface RigInput {
  prs: ReturnType<typeof prSnapshot>[]
  envs: EnvSnapshot[]
  automation?: AutomationRecord[]
  threads?: ReturnType<typeof threadFacts>[]
  policy?: Partial<RepoPolicy>
}

function rig(input: RigInput) {
  const automation: AutomationRecord[] = [...(input.automation ?? [])]
  const calls = { launch: [] as Array<{ key: string; op: string }>, updates: [] as Array<{ repo: string; number: number; expectedHeadSha: string }> }
  let ids = 0
  const effects = createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github: () => ({
        issues: input.prs.map((pr) => issueFacts(REPO, pr.number, { labels: ['approved'], closingPrs: [{ repo: REPO, number: pr.number, url: pr.url }] })),
        prs: input.prs,
        envs: input.envs,
        problem: null,
      }),
      threads: () => input.threads ?? [],
      ledger: () => ({ launches: [], snoozes: [], automation: [...automation], adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...(input.policy ?? AUTOSTART) } } }) as never,
      startQueue: () => [],
      autostartRepos: () => null,
      disabledRepos: () => [],
      threadLimitPrefs: () => ({}),
      autostartLaunches: () => [],
      settle: async () => undefined,
    }, () => NOW),
    holds: async () => true,
    launch: async (key, op) => {
      calls.launch.push({ key, op })
      return { queued: false }
    },
    admits: async () => undefined,
    startNow: async () => undefined,
    effects,
    machine: 'beta',
    maxThreads: 4,
    now: () => NOW,
    automation: { record: async (_id, record) => void automation.push(record), mark: async () => undefined },
    newId: () => `id-${(ids += 1)}`,
    prUpdate: { updateBranch: async (repo, number, expectedHeadSha) => void calls.updates.push({ repo, number, expectedHeadSha }) },
    warn: () => undefined,
  })
  return { runner, calls, automation }
}

const fixes = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.op === 'fix')

describe('hub update of a PR whose check failed while develop was red', () => {
  it('updates the branch once, with the head sha it read, and launches no Fix', async () => {
    const r = rig({ prs: [red(50, '2026-11-19T10:00:00Z')], envs: [develop('success')], automation: [DEVELOP_RED] })
    await r.runner.pass()
    expect(r.calls.updates).toEqual([{ repo: REPO, number: 50, expectedHeadSha: 'head-50' }])
    expect(fixes(r)).toEqual([])
    expect(r.automation.filter((a) => a.rule === 'stale-red-update').map((a) => [a.threadId, a.key, a.value])).toEqual([[prKey(50), 'dev-sha-2', 'head-50']])
    expect(r.automation.filter((a) => a.rule === 'develop-green').map((a) => [a.threadId, a.key])).toEqual([[REPO, 'develop']])
  })

  it('keeps the Fix path for a PR whose check failed while develop was green', async () => {
    const r = rig({ prs: [red(50, '2026-11-19T08:00:00Z')], envs: [develop('success')], automation: [DEVELOP_RED] })
    await r.runner.pass()
    expect(r.calls.updates).toEqual([])
    expect(fixes(r)).toHaveLength(1)
  })

  it('keeps the Fix path for a PR that failed after develop went green again, and with no sight of develop red', async () => {
    const closed: AutomationRecord = { threadId: REPO, rule: 'develop-green', key: 'develop', value: '2026-11-19T09:00:00.000Z', at: '2026-11-19T10:30:00.000Z' }
    const after = rig({ prs: [red(50, '2026-11-19T11:00:00Z')], envs: [develop('success')], automation: [DEVELOP_RED, closed] })
    await after.runner.pass()
    expect(after.calls.updates).toEqual([])
    expect(fixes(after)).toHaveLength(1)
    const unseen = rig({ prs: [red(50, '2026-11-19T10:00:00Z')], envs: [develop('success')] })
    await unseen.runner.pass()
    expect(unseen.calls.updates).toEqual([])
    expect(fixes(unseen)).toHaveLength(1)
  })

  it('updates nothing while develop is still red', async () => {
    const r = rig({ prs: [red(50, '2026-11-19T10:00:00Z')], envs: [develop('failure')], automation: [DEVELOP_RED] })
    await r.runner.pass()
    expect(r.calls.updates).toEqual([])
  })

  it('records the first sight of a red develop once', async () => {
    const r = rig({ prs: [], envs: [develop('failure')] })
    await r.runner.pass()
    await r.runner.pass()
    expect(r.automation.filter((a) => a.rule === 'develop-red').map((a) => [a.threadId, a.key, a.at])).toEqual([[REPO, 'develop', NOW.toISOString()]])
  })

  it('updates a PR at most once per develop sha, and again for the next develop sha', async () => {
    const r = rig({ prs: [red(50, '2026-11-19T10:00:00Z')], envs: [develop('success')], automation: [DEVELOP_RED] })
    await r.runner.pass()
    await r.runner.pass()
    await r.runner.pass()
    expect(r.calls.updates).toHaveLength(1)
    const next = rig({
      prs: [red(50, '2026-11-19T10:00:00Z')],
      envs: [develop('success', 'dev-sha-3')],
      automation: [DEVELOP_RED, { threadId: prKey(50), rule: 'stale-red-update', key: 'dev-sha-2', value: null, at: '2026-11-19T11:00:00Z' }],
    })
    await next.runner.pass()
    expect(next.calls.updates).toHaveLength(1)
  })

  it('skips a PR with a running thread, a merge-hold match and a draft', async () => {
    const busy = rig({ prs: [red(50, '2026-11-19T10:00:00Z')], envs: [develop('success')], automation: [DEVELOP_RED], threads: [threadFacts(threadIdFor(prKey(50), 'cccccccc-cccc-4ccc-8ccc-000000000001'))] })
    await busy.runner.pass()
    expect(busy.calls.updates).toEqual([])
    const held = rig({ prs: [red(50, '2026-11-19T10:00:00Z', { title: 'feat: migrate schema' })], envs: [develop('success')], automation: [DEVELOP_RED], policy: { ...AUTOSTART, mergeHold: { hold: ['migrate'], holdPaths: [], labels: [] } } })
    await held.runner.pass()
    expect(held.calls.updates).toEqual([])
    const draft = rig({ prs: [red(50, '2026-11-19T10:00:00Z', { isDraft: true })], envs: [develop('success')], automation: [DEVELOP_RED] })
    await draft.runner.pass()
    expect(draft.calls.updates).toEqual([])
  })
})
