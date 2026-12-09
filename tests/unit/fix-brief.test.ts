// docketship#2273: the Fix brief and worktree target, ported from the bridge's `fix` action tests (INBOX-8 #27, docketship#703, #888). The hub's `rows/{id}:fix` builds the same
// brief (`fixBrief`) and target (`fixTarget`) from the row's action target; a unit test of both needs no hub rig and no T3.
import { describe, expect, it } from 'vitest'
import { ownerName } from '../../src/core/owner.js'
import { fixTarget } from '../../src/launch/fix-thread.js'
import { fixBrief } from '../../src/launch/runners.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import { envSnapshot, epicFacts, issueFacts, prSnapshot, rowFeed, targetFor } from '../helpers/row-feed.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { withRules } from '../helpers/rule-files.js'

const REPO = 'acme/widgets'
const ENV_SHA = 'abcdef1234567890abcdef1234567890abcdef12'

const CHECK_RUNS = JSON.stringify({
  check_runs: [
    { name: 'lint', conclusion: 'success', html_url: 'https://ci/lint' },
    { name: 'unit tests', conclusion: 'failure', html_url: 'https://github.com/acme/widgets/actions/runs/11/job/1' },
    { name: 'e2e', conclusion: 'timed_out', html_url: 'https://github.com/acme/widgets/actions/runs/11/job/2' },
    { name: 'superseded', conclusion: 'stale', html_url: 'https://ci/superseded' },
  ],
})
const MERGED = JSON.stringify([1, 2, 3, 4, 5].map((n) => ({ number: 100 + n, title: `merged change ${n}`, url: `https://github.com/${REPO}/pull/${100 + n}` })))

const feed = rowFeed({
  issues: [
    issueFacts(REPO, 30, { title: 'A story' }),
    issueFacts(REPO, 31, { title: 'A held story', dataFindings: [{ code: 'no-epic', text: 'no epic' }] }),
    epicFacts(REPO, 40, { title: 'A held epic', dataFindings: [{ code: 'no-epic', text: 'no epic' }] }),
  ],
  prs: [
    prSnapshot(REPO, 91, { title: 'feat: widgets', headRef: 'feature/widgets', baseRef: 'develop', checks: 'failure', mergeable: 'CONFLICTING' }),
    prSnapshot(REPO, 93, { title: 'feat: handoff', headRef: 'story/30-a-story', baseRef: 'develop', checks: 'failure', mergeable: 'MERGEABLE', closes: [`story:${REPO}#30`] }),
    prSnapshot(REPO, 92, { title: 'feat: widgets', headRef: 'feature/review', baseRef: 'develop', checks: 'success', mergeable: 'MERGEABLE', reviewDecision: 'CHANGES_REQUESTED' }),
  ],
  envs: [envSnapshot(REPO, 'develop', { sha: ENV_SHA, checks: 'failure' })],
  projects: [{ dir: '/tmp/fix-brief-project', repo: REPO }],
})
const target = (key: string): ActionTarget => targetFor(feed, key)
const PR_CONFLICT = `pr:${REPO}#91`
const PR_CHANGES = `pr:${REPO}#92`
const PR_STORY = `pr:${REPO}#93`
const ENV = `env:${REPO}@develop`

/** The default gh: a PR head sha, the check runs, the failing job logs and the five merged PRs. */
const goodGh = (calls: string[][]) =>
  fakeGitHub({
    run: async (args) => {
      calls.push([...args])
      const line = args.join(' ')
      if (line === `api repos/${REPO}/pulls/91` || line === `api repos/${REPO}/pulls/92` || line === `api repos/${REPO}/pulls/93`) return JSON.stringify({ head: { sha: 'prheadsha' } })
      if (line.startsWith(`api repos/${REPO}/commits/prheadsha/check-runs`) || line.startsWith(`api repos/${REPO}/commits/${ENV_SHA}/check-runs`)) return CHECK_RUNS
      if (line === `run view 11 --repo ${REPO} --job 1 --log-failed`) return Array.from({ length: 450 }, (_, i) => `unit-tests line ${i + 1}`).join('\n')
      if (line === `run view 11 --repo ${REPO} --job 2 --log-failed`) return 'e2e only line'
      if (line === `pr list --repo ${REPO} --base develop --state merged --limit 5 --json number,title,url`) return MERGED
      throw new Error(`unexpected gh ${line}`)
    },
  })

const briefOf = async (key: string, gh = goodGh([]), overrides: Parameters<ReturnType<typeof fixBrief>>[2] = {}): Promise<string> => (await fixBrief({ gh })(target(key), undefined, overrides)) as string

describe('the Fix brief of a PR row', () => {
  it('names the PR, its head and base, the conflict and the failing checks, and leaves out the passing ones', async () => {
    const text = await briefOf(PR_CONFLICT)
    expect(text).toContain('pull/91')
    expect(text).toContain('Head: feature/widgets')
    expect(text).toContain('Base: develop')
    expect(text).toContain('conflicts with develop')
    expect(text).toContain('rebase onto origin/develop and push with `git push --force-with-lease`')
    expect(text).toContain('unit tests: https://github.com/acme/widgets/actions/runs/11/job/1')
    expect(text).toContain('e2e: https://github.com/acme/widgets/actions/runs/11/job/2')
    expect(text).toContain('superseded: https://ci/superseded')
    expect(text).not.toContain('lint')
  })

  // docketship#4280: GitHub lists a superseded run beside the run that replaced it, so only the newest run of each check name counts (`collapseContexts`, #1927).
  describe('with two runs of one check on the head', () => {
    const run = (name: string, conclusion: string | null, startedAt: string, url: string) => ({ name, conclusion, started_at: startedAt, completed_at: conclusion === null ? null : startedAt, html_url: url })
    const ghWith = (check_runs: unknown[]) =>
      fakeGitHub({
        run: async (args) => {
          const line = args.join(' ')
          if (line === `api repos/${REPO}/pulls/91`) return JSON.stringify({ head: { sha: 'prheadsha' } })
          if (line.startsWith(`api repos/${REPO}/commits/prheadsha/check-runs`)) return JSON.stringify({ check_runs })
          throw new Error(`unexpected gh ${line}`)
        },
      })

    it('lists no failing check when an older cancelled run has a newer successful run', async () => {
      const text = await briefOf(PR_CONFLICT, ghWith([run('hygiene', 'cancelled', '2026-11-26T07:00:33Z', 'https://ci/old'), run('hygiene', 'success', '2026-11-26T07:00:40Z', 'https://ci/new')]))
      expect(text).toContain('Failing checks: none reported by the check-runs API.')
      expect(text).not.toContain('https://ci/old')
    })

    it('lists the check when an older successful run has a newer failed run', async () => {
      const text = await briefOf(PR_CONFLICT, ghWith([run('hygiene', 'success', '2026-11-26T07:00:33Z', 'https://ci/old'), run('hygiene', 'failure', '2026-11-26T07:00:40Z', 'https://ci/new')]))
      expect(text).toContain('- hygiene: https://ci/new')
      expect(text).not.toContain('https://ci/old')
    })

    it('lists a cancelled run that is the newest run of its name', async () => {
      const text = await briefOf(PR_CONFLICT, ghWith([run('hygiene', 'cancelled', '2026-11-26T07:00:40Z', 'https://ci/new')]))
      expect(text).toContain('- hygiene: https://ci/new')
    })

    it('treats a run still in progress as newer than a finished run', async () => {
      const text = await briefOf(PR_CONFLICT, ghWith([run('hygiene', 'cancelled', '2026-11-26T07:00:33Z', 'https://ci/old'), run('hygiene', null, '2026-11-26T07:00:40Z', 'https://ci/new')]))
      expect(text).toContain('Failing checks: none reported by the check-runs API.')
    })
  })

  // docketship#888: a fresh Sonnet thread takes the CI wake, so its first message carries what the build thread's context used to: the issue, the diff command, the failing log.
  it('for a PR that closes a story names the issue URL, the diff command and the last 200 log lines of each failing job', async () => {
    const text = await briefOf(PR_STORY)
    expect(text).toContain(`Story: https://github.com/${REPO}/issues/30`)
    expect(text).toContain('git diff origin/develop...HEAD')
    expect(text).toContain('unit tests log (last 200 lines):')
    expect(text).toContain('unit-tests line 450')
    expect(text).toContain('unit-tests line 251')
    expect(text).not.toContain('unit-tests line 250\n')
    expect(text).not.toContain('unit-tests line 1\n')
    expect(text).toContain('e2e log (last 200 lines):')
    expect(text).toContain('e2e only line')
    expect(text.split('\n').filter((l) => l.startsWith('unit-tests line ')).length).toBe(200)
  })

  it('adds a Changes requested by review line only when the PR carries that decision', async () => {
    expect(await briefOf(PR_CONFLICT)).not.toContain('Changes requested by review')
    expect(await briefOf(PR_CHANGES)).toContain('Changes requested by review')
  })

  // docketship#3983: a queue failure does not show in the PR's own checks, so the thread reads the failed `merge_group` run.
  it('tells the thread to read the failed merge_group run when GitHub removed the PR from the merge queue, and only then', async () => {
    const ejected = (await fixBrief({ gh: goodGh([]) })({ ...target(PR_CHANGES), queueEjected: true }, undefined, {})) as string
    expect(ejected).toContain('GitHub removed this pull request from the merge queue')
    expect(ejected).toContain('gh run list --repo acme/widgets --event merge_group')
    expect(ejected).toContain('gh-readonly-queue/develop/pr-92-<sha>')
    expect(await briefOf(PR_CHANGES)).not.toContain('merge queue')
  })

  // docketship#4085: the PR passed its own checks and failed the batch checks on a candidate that merged it with the PRs ahead of it.
  it('tells the thread to read the failed batch run when a bisect blamed the PR, and only then', async () => {
    const blamed = (await fixBrief({ gh: goodGh([]) })({ ...target(PR_CHANGES), batchFailed: true }, undefined, {})) as string
    expect(blamed).toContain('failed the batch run')
    expect(blamed).toContain('docketship/batch/')
    expect(blamed).toContain('git merge')
    expect(await briefOf(PR_CHANGES)).not.toContain('batch run')
  })

  // docketship#5151: the batch checks run on the agent's machine and leave no Actions run, so the brief names the log of the red check and the candidate sha it ran on.
  it('names the batch check logs and the candidate sha of a batch-blamed PR, and no longer points at gh run list', async () => {
    const candidate = 'c'.repeat(40)
    const blamed = (await fixBrief({ gh: goodGh([]) })({ ...target(PR_CHANGES), batchFailed: true, batchCandidateSha: candidate }, undefined, {})) as string
    expect(blamed).toContain(candidate)
    expect(blamed).toContain('batch-logs')
    expect(blamed).toContain(`batch-test-${candidate}.log`)
    expect(blamed).not.toContain('gh run list')
    expect(blamed).not.toContain('--event push')
  })

  it('says which log to open when the hub never learned the candidate sha', async () => {
    const blamed = (await fixBrief({ gh: goodGh([]) })({ ...target(PR_CHANGES), batchFailed: true }, undefined, {})) as string
    expect(blamed).toContain('batch-logs')
    expect(blamed).toContain('ls -t')
    expect(blamed).not.toContain('gh run list')
  })

  it('the PR row with a batch-candidate record at its blamed head sha carries the candidate sha into the Fix brief target', async () => {
    const blamedFeed = rowFeed({
      prs: [prSnapshot(REPO, 96, { title: 'feat: batched', headRef: 'feature/batched-2', baseRef: 'develop', headSha: 'batchheadsha2', checks: 'success', mergeable: 'MERGEABLE', createdAt: '2026-10-01T00:00:00Z' })],
      policy: { [REPO]: { autoMerge: true, risk: 'low' } },
      projects: [{ dir: '/tmp/fix-brief-project', repo: REPO }],
    })
    const key = `pr:${REPO}#96`
    blamedFeed.ledger.recordAutomation({ threadId: key, rule: 'batch-candidate', key: 'oldheadsha', value: 'e'.repeat(40), at: '2026-10-09T10:00:00.000Z', messageId: null, status: 'sent' }, 'bc-0')
    blamedFeed.ledger.recordAutomation({ threadId: key, rule: 'batch-candidate', key: 'batchheadsha2', value: 'd'.repeat(40), at: '2026-10-09T11:00:00.000Z', messageId: null, status: 'sent' }, 'bc-1')
    blamedFeed.ledger.recordAutomation({ threadId: key, rule: 'heal:batch-failed', key: 'batchheadsha2', value: null, at: '2026-10-09T11:00:01.000Z', messageId: null, status: 'sent' }, 'bf-2')
    await blamedFeed.automation.rederive()
    expect(targetFor(blamedFeed, key).batchCandidateSha).toBe('d'.repeat(40))
  })

  it('the PR row with a heal:batch-failed record at its head sha carries batchFailed into the Fix brief target', async () => {
    const blamedFeed = rowFeed({
      prs: [prSnapshot(REPO, 95, { title: 'feat: batched', headRef: 'feature/batched', baseRef: 'develop', headSha: 'batchheadsha', checks: 'success', mergeable: 'MERGEABLE', createdAt: '2026-10-01T00:00:00Z' })],
      policy: { [REPO]: { autoMerge: true, risk: 'low' } },
      projects: [{ dir: '/tmp/fix-brief-project', repo: REPO }],
    })
    const key = `pr:${REPO}#95`
    expect(targetFor(blamedFeed, key).batchFailed).toBeUndefined()
    blamedFeed.ledger.recordAutomation({ threadId: key, rule: 'heal:batch-failed', key: 'batchheadsha', value: null, at: '2026-10-09T11:00:00.000Z', messageId: null, status: 'sent' }, 'bf-1')
    await blamedFeed.automation.rederive()
    expect(targetFor(blamedFeed, key).batchFailed).toBe(true)
  })

  it('the PR row with a heal:queue-ejected record at its head sha carries queueEjected into the Fix brief target', async () => {
    const ejectedFeed = rowFeed({
      prs: [prSnapshot(REPO, 94, { title: 'feat: queued', headRef: 'feature/queued', baseRef: 'develop', headSha: 'queueheadsha', checks: 'success', mergeable: 'MERGEABLE', createdAt: '2026-10-01T00:00:00Z' })],
      policy: { [REPO]: { autoMerge: true, risk: 'low' } },
      projects: [{ dir: '/tmp/fix-brief-project', repo: REPO }],
    })
    const key = `pr:${REPO}#94`
    expect(targetFor(ejectedFeed, key).queueEjected).toBeUndefined()
    ejectedFeed.ledger.recordAutomation({ threadId: key, rule: 'heal:queue-ejected', key: 'queueheadsha', value: null, at: '2026-10-09T11:00:00.000Z', messageId: null, status: 'sent' }, 'qe-1')
    await ejectedFeed.automation.rederive()
    expect(targetFor(ejectedFeed, key).queueEjected).toBe(true)
  })

  // docketship#4317: two Fix-row threads asked to post a reply on their own red PR in a repo that lets them comment on their own.
  it.each<[string, NonNullable<Parameters<typeof briefOf>[2]>]>([['a pressed Fix', {}], ['an autostarted Fix', { autostart: true }]])('tells %s that a first reply on its own PR posts without asking where the policy allows it', async (_name, overrides) => {
    // docketship#4271: the first-reply rule lives in rules/merge-policy.md.
    const text = withRules(await briefOf(PR_CONFLICT, goodGh([]), overrides))
    expect(text).toContain('A first reply or comment on this thread\'s own PR posts without asking when the Policy line reads `merge=true` and `risk=low`')
    expect(text).toContain(`even where a CLAUDE.md or repo rule asks for ${ownerName()} to see the wording first`)
  })

  // docketship#4541: the owner, 2026-11-27: Claude may post the review record on a held PR; a brand-new context writes it.
  it.each<[string, NonNullable<Parameters<typeof briefOf>[2]>]>([['a pressed Fix', {}], ['an autostarted Fix', { autostart: true }]])('tells %s that the required review record posts without asking on a held PR, and the merge stays held', async (_name, overrides) => {
    const text = withRules(await briefOf(PR_CONFLICT, goodGh([]), overrides))
    expect(text).toContain(`The \`moscow-review\` record posts without asking on any PR, including one whose \`Merge:\` line reads held, and its wording never goes to ${ownerName()} first.`)
    expect(text).toContain(`A held PR still waits for ${ownerName()}'s Merge button.`)
    expect(text).toContain(`The wording of any other comment still goes to ${ownerName()} first on a PR whose \`Merge:\` line reads held`)
  })

  it.each<[string, NonNullable<Parameters<typeof briefOf>[2]>]>([['a pressed Fix', {}], ['an autostarted Fix', { autostart: true }]])('tells %s that a brand-new context writes the review record, never the thread that made the diff', async (_name, overrides) => {
    const text = withRules(await briefOf(PR_CONFLICT, goodGh([]), overrides))
    expect(text).toContain('A brand-new context writes the review record: the thread that made the PR\'s diff never writes it, and starts a `review` thread over the head commit instead.')
  })

  it('reads gh only when the brief is built', async () => {
    const calls: string[][] = []
    const gh = goodGh(calls)
    const brief = fixBrief({ gh })
    expect(calls).toEqual([])
    await brief(target(PR_CONFLICT), undefined, {})
    expect(calls.length).toBeGreaterThan(0)
  })

  it('works on the PR head branch: a remote worktree target named for the PR', () => {
    expect(fixTarget(target(PR_CONFLICT))).toEqual({ branch: 'feature/widgets', dirName: 'fix-pr-91', remote: true })
  })
})

describe('the Fix brief of an env row', () => {
  it('lists the failing checks and the last five merged PRs, and branches from the env sha', async () => {
    const calls: string[][] = []
    const text = await briefOf(ENV, goodGh(calls))
    expect(fixTarget(target(ENV))).toEqual({ branch: 'fix/develop-abcdef1', dirName: 'fix-develop-abcdef1', from: ENV_SHA })
    expect(text).toContain('Branch: develop')
    expect(text).toContain(`Sha: ${ENV_SHA}`)
    expect(text).toContain('unit tests: https://github.com/acme/widgets/actions/runs/11/job/1')
    for (const n of [101, 102, 103, 104, 105]) expect(text).toContain(`#${n} merged change ${n - 100} https://github.com/${REPO}/pull/${n}`)
    expect(calls.some((c) => c.includes('--limit') && c.includes('5'))).toBe(true)
    expect(text).toContain('Fix the failing checks on develop.')
  })

  it('still builds the brief when a gh read fails, and names the error', async () => {
    const text = await briefOf(ENV, fakeGitHub({ run: async () => { throw new Error('gh: HTTP 502 bad gateway') } }))
    expect(text).toContain('could not read the failing checks: gh: HTTP 502 bad gateway')
    expect(text).toContain('could not read the merged PRs: gh: HTTP 502 bad gateway')
  })

  it('names the zod issue, not "[", when gh returns a wrong-shaped body', async () => {
    const text = await briefOf(ENV, fakeGitHub({ run: async () => JSON.stringify({ check_runs: 'nope' }) }))
    const line = text.split('\n').find((l) => l.startsWith('Failing checks:')) ?? ''
    expect(line).toContain('could not read the failing checks: check_runs')
    expect(line).not.toContain(': [')
  })
})

// docketship#703: a story or epic held for a data finding presents Fix; the thread repairs the issue on the default fix worktree.
describe('the Fix brief of a story or epic held for a data finding', () => {
  it.each([
    ['story', `story:${REPO}#31`, `https://github.com/${REPO}/issues/31`],
    ['epic', `epic:${REPO}#40`, `https://github.com/${REPO}/issues/40`],
  ])('names the finding and the issue URL of a %s, with no worktree override', async (_kind, key, url) => {
    const text = await briefOf(key)
    expect(text).toContain('no epic')
    expect(text).toContain(url)
    expect(fixTarget(target(key))).toBeUndefined()
  })
})
