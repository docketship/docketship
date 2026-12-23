// docketship#2257 (reqts/hub-automation.md, story 5): the hub runs the GitHub class (auto-merge, close-claimed, settle-untyped, settle-stalled, and the marker, label and epic-id syncs and shared checks)
// while it holds `automation:owner:github`. The rules are the bridge's own `due()`; the effects run through an injected `gh` (the hub machine's login). Threads are a fake agent link that
// records each command; the store is one memory state store shared by the runners, as the bridges' store is shared with the hub. No test reaches `gh`, git or T3.
import { Conflict } from '@feathersjs/errors'
import { describe, expect, it } from 'vitest'
import { createAutomationWriter, createHubGithub, readSharedLedger, writableAutomationStore, type HeldThread } from '../../../packages/hub/src/index.ts'
import { readGithubSnapshot } from '../../../packages/hub/src/mirror-snapshot.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { MergeRefusedError } from '../../../src/github-writes/merge-pr.ts'
import { createGithubRunner, type GithubRunnerOptions } from '../../../packages/hub/src/automation-github.ts'
import type { AutomationAction, AutomationRecord, IssueFacts, LaunchRecord, LedgerSnapshot, PrSnapshot, ThreadFacts } from '../../../src/core/model.ts'
import { deriveRows } from '../../../src/core/derive.ts'
import { DEFAULT_REPO_POLICY, type RepoPolicy } from '../../../src/core/model.ts'
import { setOwner } from '../../../src/core/owner.ts'
import { createEffectClaims, type EffectClaims } from '../../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { createHubOwnerLeases } from '../../../packages/core/src/automation-owner.ts'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.ts'
import { waitReason } from '../../../src/core/automation.ts'
import { threadIdFor } from '../../../src/core/work.ts'
import { statusCommentText, storyMarkerOf } from '../../../src/producer/common/status-comment.ts'
import { FakeIssuesGithub } from '../../helpers/fake-issues-gh.ts'
import { testRowFeed } from '../../helpers/hub-row-feed.ts'
import { isMergeChecksRead, mergeChecksResponse } from '../../helpers/merge-checks-gh.ts'
import { blockerReadAnswer, type FakeBlocker } from '../../helpers/merge-blockers-gh.ts'
import { closedIssue, issue, iso, message, MIN, pr, PR_URL, REPO, run, STORY, T0, thread } from '../../helpers/runtime-fixtures.ts'

const clock = { at: T0 }
const HEAD = 'a'.repeat(40)
const PR_SUBJECT = `pr:${REPO}#7`
const EMPTY: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [] }

/** A held thread over the facts a derive reads; the fields the agent adds (title, machine) carry fixed values. */
const held = (t: ThreadFacts, stale = false): HeldThread => ({ ...t, openUserInput: null, title: 'Work story 5', projectId: null, worktreePath: null, scheduledTasks: [], modelSelection: null, machineId: 'beta', stale })

interface Rig {
  runner: ReturnType<typeof createGithubRunner>
  makeRunner(over?: Partial<GithubRunnerOptions>): ReturnType<typeof createGithubRunner>
  commands: string[]
  ghCalls: string[][]
  merges(): string[][]
  closes(): string[][]
  github: FakeIssuesGithub
  stored(): Promise<AutomationRecord[]>
  /** The hub's ledger poll: the runners' `ledger()` reads what the store holds now. */
  refresh(): Promise<void>
  readBacks: string[]
  postMerges: string[]
  rules: string[]
  recovered: { n: number }
  clock: { at: number }
}

async function rig(o: { repoPolicy?: Partial<RepoPolicy>; lease: boolean; issues?: IssueFacts[]; prs?: PrSnapshot[]; threads?: ThreadFacts[] | (() => ThreadFacts[]); launches?: LaunchRecord[]; stale?: boolean; seed?: AutomationRecord[]; claimsOf?: (real: EffectClaims) => EffectClaims; claimStoreOf?: (store: ReturnType<typeof createMemoryStateStore>) => ReturnType<typeof createMemoryStateStore>; serves?: boolean; holdsAt?: (call: number) => boolean; due?: GithubRunnerOptions['due']; graphs?: Graph[]; pending?: ReadonlySet<string>; epics?: boolean; closeFails?: boolean; ghAnswers?: (args: string[]) => string | undefined }): Promise<Rig> {
  clock.at = T0
  const state = createMemoryStateStore()
  const owner = createHubOwnerLeases({ store: state, holder: 'hub', classes: o.lease ? ['github'] : [], runners: new Set(['github']) })
  await owner.tick()
  const github = new FakeIssuesGithub()
  github.add({ repo: REPO, number: 5, state: 'open', stateReason: null, body: '## Done when\n\n- `test:` it works\n' })
  const ghCalls: string[][] = []
  const gh = {
    run: async (args: string[]) => {
      ghCalls.push([...args])
      const answered = o.ghAnswers?.(args)
      if (answered !== undefined) return { stdout: answered, stderr: '' }
      if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [] }), stderr: '' }
      if (isMergeChecksRead(args)) return { stdout: mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }]), stderr: '' }
      if (args[0] === 'repo' && args[1] === 'view') return { stdout: JSON.stringify({ defaultBranchRef: { name: 'develop' } }), stderr: '' }
      if (args[0] === 'pr' && args[1] === 'merge') return { stdout: '', stderr: '' }
      if (args[0] === 'issue' && args[1] === 'close') {
        if (o.closeFails === true) throw new Error('gh: rate limited')
        return { stdout: '', stderr: '' }
      }
      return github.gh.run(args)
    },
  }
  const automation = createAutomationWriter(writableAutomationStore(state))
  const commands: string[] = []
  const postMerges: string[] = []
  const rules: string[] = []
  const recovered = { n: 0 }
  const readBacks: string[] = []
  const records: AutomationRecord[] = [...(o.seed ?? [])]
  const threads = {
    list: async () => (typeof o.threads === 'function' ? o.threads() : (o.threads ?? [])).map((t) => held(t, o.stale === true)),
    command: async (threadId: string, verb: string, _text?: unknown, _model?: unknown, _candidates?: unknown, _pr?: unknown, rule?: string) => {
      commands.push(`${verb}:${threadId}`)
      if (rule !== undefined) rules.push(rule)
      return {}
    },
  }
  const issues = o.issues ?? [issue()]
  const graphs = o.graphs ?? []
  let ids = 0
  let holdCalls = 0
  const policyOf = () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' as const, ...o.repoPolicy } } })
  const makeRunner = (over: Partial<GithubRunnerOptions> = {}) =>
    createGithubRunner({
      rowFeed: testRowFeed({ github: () => ({ issues, prs: o.prs ?? [], envs: [], problem: null }), threads: () => (typeof o.threads === 'function' ? o.threads() : (o.threads ?? [])), ledger: () => ({ ...EMPTY, launches: o.launches ?? [], automation: records }), policy: over.policy ?? policyOf }, () => new Date(clock.at)),
      threads,
      github: () => ({ github: { issues, prs: o.prs ?? [], envs: [], problem: null }, graphs: graphs.map((graph) => ({ repo: graph.repo, graph })) }),
      ledger: () => ({ ...EMPTY, launches: o.launches ?? [], automation: records }),
      policy: policyOf,
      automation,
      claims: (o.claimsOf ?? ((real: EffectClaims) => real))(createEffectClaims({ store: (o.claimStoreOf ?? ((x) => x))(state), holder: `hub-${++ids}`, warn: () => undefined, now: () => new Date(clock.at) })),
      holds: async () => (await owner.holds('github')) && (o.holdsAt?.(++holdCalls) ?? true),
      gh,
      reviewed: { get: () => undefined, has: () => false, mark: () => undefined },
      repoFile: async () => null,
      readBack: async (repo, targets) => {
        readBacks.push(`${repo} ${targets.map((t) => `${t.kind}#${t.number}`).join(',')}`)
        return { failed: [] }
      },
      inputs: { ...(o.pending === undefined ? {} : { pendingRequests: () => o.pending as ReadonlySet<string> }), ...(o.epics === true ? { writableEpicIds: () => true } : {}), knownEpics: () => undefined, postMergeTrigger: async (action) => { postMerges.push(action.headSha) }, recoverStaleChecks: async () => { recovered.n += 1 } },
      serves: async (_threadId, kind) => o.serves !== false && kind === 'stop-wakes',
      ...(o.due === undefined ? {} : { due: o.due }),
      now: () => new Date(clock.at),
      newId: () => `cmd-${++ids}`,
      warn: () => undefined,
      ...over,
    })
  // Seeded records stand for the bridges' earlier records: they are in the shared store, but `stored()` reports only what the runners wrote.
  // A seeded record keeps its own command id, so the index entry and the snapshot copy name one record.
  const seedIds = new Set<string>()
  for (const [i, record] of (o.seed ?? []).entries()) {
    const id = record.commandId ?? `seed-${i}`
    seedIds.add(id)
    await automation.record(id, record)
  }
  const everything = async () => (await readSharedLedger(state, () => undefined)).automation
  const stored = async (): Promise<AutomationRecord[]> => (await everything()).filter(([id]) => !seedIds.has(id)).map(([, record]) => record)
  const refresh = async (): Promise<void> => { records.splice(0, records.length, ...(await everything()).map(([, record]) => record)) }
  return {
    runner: makeRunner(), makeRunner, commands, ghCalls, github, stored, refresh, readBacks, postMerges, rules, recovered, clock,
    merges: () => ghCalls.filter((c) => c[0] === 'pr' && c[1] === 'merge'),
    closes: () => ghCalls.filter((c) => c[0] === 'issue' && c[1] === 'close'),
  }
}

// docketship#3477: the newest check status at the head is one minute after the rig clock, so a `has checks failing` record the rig writes (at the clock) is older than it: the status turned green after the red attempts.
const GREEN_PR = (): PrSnapshot => pr({ checks: 'success', createdAt: iso(-7 * 60 * MIN), checksAt: iso(MIN) })
/** The same PR whose newest check status is older than the rig clock, so every `has checks failing` record the rig writes counts toward the cap. */
const GREEN_PR_STATUS_BEFORE_ATTEMPTS = (): PrSnapshot => ({ ...GREEN_PR(), checksAt: iso(-MIN) })
// docketship#3248: a thread with no launch record claims its story only on the story's own branch.
const DONE_CLAIM = (): ThreadFacts => ({ ...thread({ runs: [run('completed')], messages: [message('m1', 'Both Done-when items hold.\nYOU CAN SETTLE THIS ISSUE NOW.')] }), settledAt: iso(-MIN), branch: 'story/5-the-thing' })
const UNTYPED_ACTION: AutomationAction = { rule: 'settle-untyped', threadId: thread().threadId, subject: STORY }

const statusOf = (r: Rig): string | null => {
  const found = r.github.find(REPO, 5)
  const parsed = storyMarkerOf(found.body, (found.comments ?? []).map((c) => c.body))
  return parsed.kind === 'valid' ? parsed.rawStatus : null
}

describe('the hub runs the GitHub class (docketship#2257)', () => {
  describe('auto-merge', () => {
    describe('waits for done-check in a repo with autostart (docketship#4702)', () => {
      const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }
      const doneCheck = (value: string | null, at = iso(0), key = HEAD): AutomationRecord => ({ threadId: PR_SUBJECT, rule: 'done-check', key, value, at })
      const finished = (at = iso(0), key = HEAD, threadId = PR_SUBJECT): AutomationRecord => ({ threadId, rule: 'done-check-finished', key, value: null, at })
      const mergedWith = async (o: { prs?: PrSnapshot[]; seed?: AutomationRecord[]; repoPolicy?: Partial<RepoPolicy>; runner?: Partial<GithubRunnerOptions> }): Promise<number> => {
        const r = await rig({ lease: true, issues: [], prs: o.prs ?? [GREEN_PR()], repoPolicy: o.repoPolicy ?? AUTOSTART, ...(o.seed === undefined ? {} : { seed: o.seed }) })
        await r.makeRunner(o.runner ?? {}).pass()
        return r.merges().length
      }

      it('offers no auto-merge for a green head whose done-check has not started, still runs, or failed with no result', async () => {
        expect(await mergedWith({})).toBe(0)
        expect(await mergedWith({ seed: [doneCheck(null)] })).toBe(0)
        expect(await mergedWith({ seed: [doneCheck(null, iso(-MIN)), doneCheck('failed')] })).toBe(0)
        expect(await mergedWith({ seed: [doneCheck(null, iso(-MIN), 'b'.repeat(40)), finished(iso(0), 'b'.repeat(40))] })).toBe(0)
        expect(await mergedWith({ seed: [finished(iso(-2 * MIN)), doneCheck(null, iso(-MIN))] })).toBe(0)
      })

      it('offers the head once its done-check finished and posted no status', async () => {
        expect(await mergedWith({ seed: [doneCheck(null, iso(-MIN)), finished()] })).toBe(1)
        expect(await mergedWith({ seed: [doneCheck(null, iso(-MIN)), doneCheck('untrusted body')] })).toBe(1)
      })

      it('offers a head that carries a successful docketship/done-when status, with no finish record', async () => {
        const proven: PrSnapshot = { ...GREEN_PR(), checkContexts: [{ name: 'docketship/done-when', conclusion: null, state: 'SUCCESS' }] }
        expect(await mergedWith({ prs: [proven], seed: [doneCheck(null)] })).toBe(1)
      })

      // docketship#4701 reruns done-check at the same head after a body edit, and the head still carries the earlier run's status.
      it('holds a head with a successful status while a run that followed a reported one has no result', async () => {
        const proven: PrSnapshot = { ...GREEN_PR(), checkContexts: [{ name: 'docketship/done-when', conclusion: null, state: 'SUCCESS' }] }
        const rerun = [doneCheck(null, iso(-60 * MIN)), finished(iso(-59 * MIN))]
        expect(await mergedWith({ prs: [proven], seed: [...rerun, doneCheck(null, iso(-MIN))] })).toBe(0)
        expect(await mergedWith({ prs: [proven], seed: [...rerun, doneCheck(null, iso(-27 * MIN))] })).toBe(0)
        expect(await mergedWith({ prs: [proven], seed: [...rerun, doneCheck(null, iso(-2 * MIN)), finished(iso(-MIN))] })).toBe(1)
      })

      // docketship#4701: the lane and the rerun pick act in separate passes, so the lane waits from the edit, not from the rerun's start record.
      it('holds a head whose body edit earns a done-check rerun that has not started', async () => {
        const edited = (body: string): PrSnapshot => ({ ...GREEN_PR(), headRef: 'story/WIDGETS-1-widgets', body, bodyEdit: { at: iso(-MIN), editor: { login: 'dana-dev', isBot: false } } })
        const ran = [doneCheck(null, iso(-10 * MIN)), finished(iso(-9 * MIN))]
        expect(await mergedWith({ prs: [edited('Summary only.')], seed: ran })).toBe(0)
        expect(await mergedWith({ prs: [edited('Closes #1')], seed: ran })).toBe(1)
      })

      it('holds a repo the autostart allowlist names, and not a repo the allowlist leaves out', async () => {
        expect(await mergedWith({ repoPolicy: {}, runner: { autostartRepos: () => [REPO.toLowerCase()] } })).toBe(0)
        expect(await mergedWith({ runner: { autostartRepos: () => [] } })).toBe(1)
      })

      it('merges the next due PR of the repo while an older one waits for its done-check', async () => {
        const other: PrSnapshot = { ...GREEN_PR(), key: `pr:${REPO}#8`, number: 8, url: PR_URL.replace(/7$/, '8'), createdAt: iso(-6 * 60 * MIN) }
        const r = await rig({ lease: true, issues: [], prs: [GREEN_PR(), other], repoPolicy: AUTOSTART, seed: [finished(iso(0), HEAD, `pr:${REPO}#8`)] })
        await r.runner.pass()
        expect(r.merges().map((c) => c[2])).toEqual(['8'])
      })
    })

    // docketship#4801: a `blocked_by` link GitHub has and the hub's held copy does not list yet. The row reads `auto`, so only the read at merge time can hold the PR.
    describe('a blocked_by link the hub has not read yet (docketship#4801)', () => {
      const closing = (n: number) => ({ closingIssuesReferences: [{ url: `https://github.com/${REPO}/issues/${n}` }] })
      const viewOf = (args: string[]): string | undefined => (args[0] === 'pr' && args[1] === 'view' ? JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', ...closing(args[2] === '7' ? 5 : 6) }) : undefined)
      const answers = (blockers: Record<string, FakeBlocker[]>) => (args: string[]) => viewOf(args) ?? blockerReadAnswer(args, blockers)

      it('sends no merge call for a green PR whose closing issue is blocked on GitHub and not in the held copy, then merges once the blocker closes', async () => {
        const blockers: Record<string, FakeBlocker[]> = { [`${REPO}#5`]: [{ ref: `${REPO}#9` }] }
        const held = issue()
        expect(held.blockedBy).toEqual([])
        const r = await rig({ lease: true, issues: [held], prs: [GREEN_PR()], ghAnswers: answers(blockers) })
        await r.runner.pass()
        expect(r.ghCalls.some((c) => c[1] === `repos/${REPO}/issues/5/dependencies/blocked_by?per_page=100`)).toBe(true)
        expect(r.merges()).toEqual([])
        // A refusal GitHub clears on its own spends no sha.
        expect((await r.stored()).filter((x) => x.rule === 'auto-merge')).toEqual([])
        blockers[`${REPO}#5`] = [{ ref: `${REPO}#9`, state: 'closed' }]
        await r.refresh()
        await r.runner.pass()
        expect(r.merges().map((c) => c[2])).toEqual(['7'])
      })

      it('merges the next due PR of the repo in the same pass, so one blocked PR does not stop the lane', async () => {
        const other: PrSnapshot = { ...GREEN_PR(), key: `pr:${REPO}#8`, number: 8, url: PR_URL.replace(/7$/, '8'), createdAt: iso(-6 * 60 * MIN) }
        const r = await rig({ lease: true, issues: [], prs: [GREEN_PR(), other], ghAnswers: answers({ [`${REPO}#5`]: [{ ref: `${REPO}#9` }] }) })
        await r.runner.pass()
        expect(r.merges().map((c) => c[2])).toEqual(['8'])
      })
    })

    // docketship#4773: a green PR waits while an issue it closes has an open blocked_by link (acme/widgets#2233).
    describe('a closing story with a blocked_by link (docketship#4773)', () => {
      const BLOCKER = `${REPO}#9`
      const closing = (state: 'open' | 'closed') => [issue({ blockedBy: [{ ref: BLOCKER, state }] })]
      const closingPr = (): PrSnapshot => ({ ...GREEN_PR(), closes: [STORY] })
      const factsOf = (issues: IssueFacts[]) => deriveRows(
        { github: { issues, prs: [closingPr()], envs: [], problem: null }, t3: { threads: [], problem: null }, ledger: EMPTY, policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' } } } },
        new Date(T0),
      ).rows.find((row) => row.key === PR_SUBJECT)?.state.facts

      it('sends no merge while the blocker is open, and the PR row names the blocker', async () => {
        const r = await rig({ lease: true, issues: closing('open'), prs: [closingPr()] })
        await r.runner.pass()
        expect(r.merges()).toEqual([])
        expect(factsOf(closing('open'))).toEqual({ kind: 'needs-review', holds: [`blocked by ${BLOCKER}`] })
      })

      // docketship#4829: GitHub counts a blocker the App cannot read and leaves it out of the list.
      it('sends no merge while GitHub counts a blocker it does not list, and the PR row says so', async () => {
        const hidden = [issue({ unlistedBlockers: 1 })]
        const r = await rig({ lease: true, issues: hidden, prs: [closingPr()] })
        await r.runner.pass()
        expect(r.merges()).toEqual([])
        expect(factsOf(hidden)).toEqual({ kind: 'needs-review', holds: [`blocked by an issue GitHub does not list (it blocks ${STORY.replace(/^story:/, '')})`] })
      })

      it('merges once the blocker closes, and the PR row carries no hold', async () => {
        const r = await rig({ lease: true, issues: closing('closed'), prs: [closingPr()] })
        await r.runner.pass()
        expect(r.merges().map((c) => c[2])).toEqual(['7'])
        expect(factsOf(closing('closed'))).toMatchObject({ kind: 'auto' })
      })
    })

    // docketship#4566: the lane runs the repo's pre-merge command before it merges; a refusal sends no merge call and writes no record, so a later pass asks again.
    it('runs the pre-merge hook with the PR, its base and its head before the merge call', async () => {
      const r = await rig({ lease: true, issues: [], prs: [GREEN_PR()] })
      const order: string[] = []
      const runner = r.makeRunner({ preMerge: async (run) => { order.push(`pre-merge ${run.repo}#${run.number} ${run.base} ${run.headSha}`); order.push(`merges so far: ${r.merges().length}`) } })
      await runner.pass()
      expect(order).toEqual([`pre-merge ${REPO}#7 develop ${HEAD}`, 'merges so far: 0'])
      expect(r.merges()).toHaveLength(1)
    })

    it('sends no merge call and writes no record when the pre-merge hook refuses, then merges once a later pass finds it passing', async () => {
      const r = await rig({ lease: true, issues: [], prs: [GREEN_PR()] })
      let passing = false
      const runner = r.makeRunner({ preMerge: async () => { if (!passing) throw new MergeRefusedError('pre_merge: `scripts/merge-audit.sh 7` failed (exit 1) for #7\nno audit entry', { retryable: true }) } })
      await runner.pass()
      expect(r.merges()).toEqual([])
      expect(await r.stored()).toEqual([])
      passing = true
      await r.refresh()
      await runner.pass()
      expect(r.merges()).toHaveLength(1)
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'auto-merge', key: HEAD })])
    })

    it('merges a green PR once at its head sha while the hub holds the github lease, and reads the PR back', async () => {
      const r = await rig({ lease: true, issues: [], prs: [GREEN_PR()] })
      await r.runner.pass()
      expect(r.merges()).toEqual([['pr', 'merge', '7', '--repo', REPO, '--squash', '--match-head-commit', HEAD]])
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'auto-merge', threadId: PR_SUBJECT, key: HEAD })])
      expect(r.readBacks).toEqual([`${REPO} pr#7`])
      await r.runner.pass()
      expect(r.merges()).toHaveLength(1)
    })

    it('runs the post-merge trigger once after the merge lands, and recoverStaleChecks on each pass while the hub holds the lease', async () => {
      const r = await rig({ lease: true, issues: [], prs: [GREEN_PR()] })
      await r.runner.pass()
      expect(r.postMerges).toEqual([HEAD])
      await r.runner.pass()
      expect(r.postMerges).toHaveLength(1)
      expect(r.recovered.n).toBe(2)
      const idle = await rig({ lease: false, issues: [], prs: [GREEN_PR()] })
      await idle.runner.pass()
      expect(idle.recovered.n).toBe(0)
    })

    // 2026-11-09: #2695 closed at 21:54Z although PR #2732 (branch story/PKGROOT-2695-...) had opened at 21:51Z; the saturated hub had not applied the PR's delivery,
    // so the snapshot named no PR. The close now asks GitHub for the repo's open PRs first.
    it.each([
      ['a head branch naming the story', { number: 7, headRefName: 'story/EPIC-5-the-thing', body: '' }],
      ['a "Closes #5" body', { number: 7, headRefName: 'fix/thing', body: 'Closes #5' }],
    ])('leaves the story open when GitHub lists an open PR with %s that the snapshot lacks', async (_name, pr) => {
      const r = await rig({ lease: true, threads: [DONE_CLAIM()], ghAnswers: (args) => (args[0] === 'pr' && args[1] === 'list' ? JSON.stringify([pr]) : undefined) })
      await r.runner.pass()
      expect(r.closes()).toEqual([])
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'close-claimed', value: expect.stringContaining('open PR #7') })])
    })

    // docketship#346: a PR on the story branch whose body says `Refs #5` leaves the story open on GitHub, so it does not hold the close.
    it('closes the story when the only open PR on its branch names it on a Refs line', async () => {
      const r = await rig({ lease: true, threads: [DONE_CLAIM()], ghAnswers: (args) => (args[0] === 'pr' && args[1] === 'list' ? JSON.stringify([{ number: 7, headRefName: 'story/EPIC-5-the-thing', body: 'Refs #5' }]) : undefined) })
      await r.runner.pass()
      expect(r.closes()).toEqual([['issue', 'close', '5', '--repo', REPO, '--reason', 'completed']])
    })

    it('closes the story when GitHub lists no open PR for it', async () => {
      const r = await rig({ lease: true, threads: [DONE_CLAIM()], ghAnswers: (args) => (args[0] === 'pr' && args[1] === 'list' ? JSON.stringify([{ number: 8, headRefName: 'story/EPIC-50-other', body: 'Closes #50' }]) : undefined) })
      await r.runner.pass()
      expect(r.closes()).toEqual([['issue', 'close', '5', '--repo', REPO, '--reason', 'completed']])
    })

    it('does nothing while the hub does not hold the github lease', async () => {
      const r = await rig({ lease: false, issues: [], prs: [GREEN_PR()] })
      await r.runner.pass()
      expect(r.ghCalls).toEqual([])
      expect(await r.stored()).toEqual([])
    })

    it('stops before the next effect when the lease lapses mid-pass', async () => {
      const r = await rig({ lease: true, issues: [], prs: [GREEN_PR()] })
      let holding = true
      const lapsing = r.makeRunner({ holds: async () => { const was = holding; holding = false; return was } })
      await lapsing.pass()
      expect(r.merges()).toEqual([])
    })

    it('merges once across a second runner over the same store, with or without a ledger poll in between', async () => {
      const r = await rig({ lease: true, issues: [], prs: [GREEN_PR()] })
      await r.runner.pass()
      await r.makeRunner().pass()
      expect(r.merges()).toHaveLength(1)
      await r.refresh()
      await r.makeRunner().pass()
      expect(r.merges()).toHaveLength(1)
    })

    it('records a spent sha with the refusal reason when GitHub refuses the merge', async () => {
      const r = await rig({ lease: true, issues: [], prs: [GREEN_PR()] })
      const refusing = r.makeRunner({ gh: { run: async (args) => (args[0] === 'pr' && args[1] === 'view' ? { stdout: JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'CONFLICTING', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [] }), stderr: '' } : { stdout: '', stderr: '' }) } })
      await refusing.pass()
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'auto-merge', key: HEAD, value: expect.stringContaining('merge conflict') })])
    })

    // docketship#4545: a retryable refusal frees the claim and writes no record, so the merge-stalled check read no blocker while the lane retried each minute; the runner reports each one.
    it('reports a merge GitHub refused as retryable to onMergeRefused, with the head sha and the reason, and writes no record', async () => {
      const r = await rig({ lease: true, issues: [], prs: [GREEN_PR()], ghAnswers: (args) => (isMergeChecksRead(args) ? mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: null }]) : undefined) })
      const refusals: Array<[string, string, string]> = []
      await r.makeRunner({ onMergeRefused: (subject, headSha, reason) => void refusals.push([subject, headSha, reason]) }).pass()
      expect(r.merges()).toEqual([])
      expect(await r.stored()).toEqual([])
      expect(refusals).toEqual([[PR_SUBJECT, HEAD, '#7 has checks still running']])
    })

    // docketship#2869: a merge that failed on red checks frees its claim, so the same sha merges once its checks read green.
    describe('a merge that failed on red checks', () => {
      const redThenGreen = (r: Rig) => r.makeRunner({ gh: { run: async (args) => (isMergeChecksRead(args) ? { stdout: mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' }]), stderr: '' } : args[0] === 'pr' && args[1] === 'view' ? { stdout: JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [] }), stderr: '' } : { stdout: '', stderr: '' }) } })

      it('merges at the same sha on a later pass once the checks read green', async () => {
        const r = await rig({ lease: true, issues: [], prs: [GREEN_PR()] })
        await redThenGreen(r).pass()
        expect(r.merges()).toEqual([])
        expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'auto-merge', key: HEAD, value: expect.stringContaining('has checks failing') })])
        await r.refresh()
        await r.makeRunner().pass()
        expect(r.merges()).toHaveLength(1)
        expect(await r.stored()).toEqual([expect.objectContaining({ value: expect.stringContaining('has checks failing') }), expect.objectContaining({ rule: 'auto-merge', key: HEAD, value: null })])
      })

      it('stops after three failures at the same sha while no check status is newer than them', async () => {
        const r = await rig({ lease: true, issues: [], prs: [GREEN_PR_STATUS_BEFORE_ATTEMPTS()] })
        for (let i = 0; i < 5; i++) {
          await redThenGreen(r).pass()
          await r.refresh()
        }
        expect(await r.stored()).toHaveLength(3)
      })

      // docketship#3477: the checks at the same sha turn green after the third red attempt (done-when reruns post a new status, no new commit).
      it('merges at the same sha once its checks read green after three red attempts', async () => {
        const r = await rig({ lease: true, issues: [], prs: [GREEN_PR()] })
        for (let i = 0; i < 3; i++) {
          await redThenGreen(r).pass()
          await r.refresh()
        }
        expect(await r.stored()).toHaveLength(3)
        await r.makeRunner().pass()
        expect(r.merges()).toHaveLength(1)
      })
    })

    // docketship#3477: the row of a PR whose sha three red attempts spent offers Merge with the refusal reason beside it; a newer check status at the sha turns the row back to auto.
    describe('the row of a PR whose sha three red attempts spent', () => {
      const rowAfterThreeRed = async (prSnapshot: PrSnapshot) => {
        const r = await rig({ lease: true, issues: [], prs: [prSnapshot] })
        for (let i = 0; i < 3; i++) {
          await r.makeRunner({ gh: { run: async (args) => (isMergeChecksRead(args) ? { stdout: mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' }]), stderr: '' } : args[0] === 'pr' && args[1] === 'view' ? { stdout: JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [] }), stderr: '' } : { stdout: '', stderr: '' }) } }).pass()
          await r.refresh()
        }
        const automation = (await r.stored()).map((record) => ({ ...record, at: iso(0) }))
        const derived = deriveRows({ github: { issues: [], prs: [prSnapshot], envs: [], problem: null }, t3: { threads: [], problem: null }, ledger: { ...EMPTY, automation }, policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' as const } } } }, new Date(T0))
        return derived.rows.find((row) => row.key === PR_SUBJECT)
      }

      it('reads needs-review with a Merge action and the refusal reason while no check status is newer than the attempts', async () => {
        const row = await rowAfterThreeRed(GREEN_PR_STATUS_BEFORE_ATTEMPTS())
        expect(row?.state.facts).toMatchObject({ kind: 'needs-review', holds: [expect.stringContaining('merge refused: #7 has checks failing')] })
        expect(row?.presentation.actions.find((a) => a.op === 'merge')).toMatchObject({ op: 'merge', confirm: expect.stringContaining('merge refused: #7 has checks failing') })
      })

      it('reads auto again once a check status at the sha is newer than the attempts', async () => {
        const row = await rowAfterThreeRed(GREEN_PR())
        expect(row?.state.facts.kind).toBe('auto')
      })
    })

    it('offers the sha again on the next pass after the claim store was down for the first one', async () => {
      let calls = 0
      const r = await rig({ lease: true, issues: [], prs: [GREEN_PR()], claimsOf: (real) => ({ ...real, claim: async (effect) => (++calls === 1 ? { claimed: false, reason: 'store-down', detail: 'the store is down' } : real.claim(effect)) }) })
      await r.runner.pass()
      expect(r.merges()).toEqual([])
      await r.runner.pass()
      expect(r.merges()).toHaveLength(1)
    })

    it('records a merge on a later pass once an earlier pass lost the lease mid-merge', async () => {
      // hold calls: 1 pass start, 2 perform, 3 the gate before `pr view`; the lease lapses at the gate.
      let lapse = true
      const r = await rig({ lease: true, issues: [], prs: [GREEN_PR()], holdsAt: (call) => !(lapse && call === 3) })
      await r.runner.pass()
      lapse = false
      expect(r.merges()).toEqual([])
      expect(await r.stored()).toEqual([])
      await r.runner.pass()
      expect(r.merges()).toHaveLength(1)
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'auto-merge', key: HEAD })])
    })
    // A claim whose release failed (or a held one) must not stop the lane: one merge per repo per pass, but a held candidate does not use it.
    describe('a candidate whose merge claim is held', () => {
      const HEAD8 = 'b'.repeat(40)
      const headOf = (n: number): string => (n === 7 ? HEAD : HEAD8)
      const numberOf = (args: string[]): number => Number(args[0] === 'pr' ? args[2] : args.find((x) => x.startsWith('number='))?.slice('number='.length))
      const twoGreen = (): PrSnapshot[] => [
        pr({ checks: 'success', createdAt: iso(-7 * 60 * MIN) }),
        pr({ key: `pr:${REPO}#8`, number: 8, headSha: HEAD8, headRef: 'story/6', checks: 'success', createdAt: iso(-6 * 60 * MIN) }),
      ]
      const answers = (args: string[]): string | undefined => {
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: headOf(numberOf(args)), baseRefName: 'develop', closingIssuesReferences: [] })
        if (isMergeChecksRead(args)) return mergeChecksResponse(headOf(numberOf(args)), [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }])
        return undefined
      }
      const holdsPr7 = (real: EffectClaims): EffectClaims => ({ ...real, claim: async (effect) => (effect.kind === 'merge' && effect.instance.startsWith(`${REPO.toLowerCase()}#7:`) ? { claimed: false, reason: 'held', detail: `effect:${effect.instance} is already claimed` } : real.claim(effect)) })

      it('merges the next candidate in the same pass, and only one PR of the repo', async () => {
        const r = await rig({ lease: true, issues: [], prs: twoGreen(), claimsOf: holdsPr7, ghAnswers: answers })
        await r.runner.pass()
        expect(r.merges()).toEqual([['pr', 'merge', '8', '--repo', REPO, '--squash', '--match-head-commit', HEAD8]])
        expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'auto-merge', threadId: `pr:${REPO}#8`, key: HEAD8 })])
      })

      it('merges only the first candidate when its claim is free', async () => {
        const r = await rig({ lease: true, issues: [], prs: twoGreen(), ghAnswers: answers })
        await r.runner.pass()
        expect(r.merges().map((c) => c[2])).toEqual(['7'])
      })

      it('uses the repo\'s merge for one PR when every candidate is held', async () => {
        const r = await rig({ lease: true, issues: [], prs: twoGreen(), claimsOf: (real) => ({ ...real, claim: async (effect) => (effect.kind === 'merge' ? { claimed: false, reason: 'held', detail: 'held' } : real.claim(effect)) }), ghAnswers: answers })
        await r.runner.pass()
        expect(r.merges()).toEqual([])
      })
    })

    it('frees a claim whose release failed on the next pass, so the sha merges once the store answers', async () => {
      // hold calls: 1 pass start, 2 perform, 3 the gate before `pr view`; the lease lapses at the gate and the release then fails.
      let lapse = true
      const store = { releasesFail: true }
      const r = await rig({
        lease: true, issues: [], prs: [GREEN_PR()], holdsAt: (call) => !(lapse && call === 3),
        claimStoreOf: (real) => ({ ...real, releaseFenced: async (key, epoch) => { if (store.releasesFail) throw new Error("Stream isn't writeable and enableOfflineQueue options is false"); return real.releaseFenced(key, epoch) } }),
      })
      await r.runner.pass()
      lapse = false
      expect(r.merges()).toEqual([])
      await r.runner.pass()
      expect(r.merges()).toEqual([])
      store.releasesFail = false
      await r.runner.pass()
      expect(r.merges()).toHaveLength(1)
    })
  })

  describe('close-claimed', () => {
    it('closes the story of a settled done claim once, and records it', async () => {
      const r = await rig({ lease: true, threads: [DONE_CLAIM()] })
      await r.runner.pass()
      expect(r.closes()).toEqual([['issue', 'close', '5', '--repo', REPO, '--reason', 'completed']])
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'close-claimed', threadId: DONE_CLAIM().threadId, value: null })])
      expect(r.readBacks).toEqual([`${REPO} issue#5`])
      await r.runner.pass()
      await r.refresh()
      await r.makeRunner().pass()
      expect(r.closes()).toHaveLength(1)
    })

    /** The hub's own snapshot (issue facts and PR snapshots) after `deliveries` reach its mirror: story #5 is open and its Done-when thread has settled claiming done. */
    const hubSnapshotAfter = async (deliveries: unknown[]) => {
      const state = createMemoryStateStore()
      const mirror = createStateStoreMirrorStore({ store: state })
      const story: MirrorIssue = { number: 5, title: 'Story 5', state: 'open', stateReason: null, body: '## Done when\n\n- `test:` it works\n', url: `https://github.com/${REPO}/issues/5`, updatedAt: iso(-60 * MIN), createdAt: iso(-10 * 24 * 60 * MIN), labels: [{ name: 'story' }], comments: [], parent: { number: 4, state: 'open', labels: ['epic'] } }
      const epic: MirrorIssue = { number: 4, title: 'Epic 4', state: 'open', stateReason: null, body: 'An epic.', url: `https://github.com/${REPO}/issues/4`, updatedAt: iso(-60 * MIN), createdAt: iso(-10 * 24 * 60 * MIN), labels: [{ name: 'epic' }], comments: [], subIssues: [{ number: 5, title: 'Story 5', state: 'open', body: story.body, labels: ['story'] }] }
      await mirror.saveIssues(REPO, [epic, story], [4, 5], [])
      await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
      const hub = createHubGithub({ store: state, repos: [REPO] })
      for (const delivery of deliveries) expect(await hub.applyDelivery(delivery)).toEqual({ applied: true, backfilled: false })
      return (await readGithubSnapshot(hub, {}, new Date(T0))).github
    }
    /** A `pull_request` `opened` delivery as the relay frames it: the PR is new to the mirror and no PR read follows. */
    const openedFrame = (body: string, headRef = 'fix/thing') => ({
      type: 'delivery', id: 'd-opened', repo: REPO, event: 'pull_request', pr: 7, updatedAt: iso(-2 * MIN),
      state: { action: 'opened', pull_request: { number: 7, title: 'feat: five', state: 'open', draft: false, head: { sha: HEAD, ref: headRef }, base: { ref: 'develop' }, updated_at: iso(-2 * MIN), labels: [], body, html_url: PR_URL } },
    })

    it('closes the story of a settled done claim when no PR names it (control for the opened-PR case)', async () => {
      const github = await hubSnapshotAfter([])
      const r = await rig({ lease: true, threads: [DONE_CLAIM()], issues: github.issues, prs: github.prs })
      await r.runner.pass()
      expect(r.closes()).toEqual([['issue', 'close', '5', '--repo', REPO, '--reason', 'completed']])
    })

    it('leaves the story open when a PR that just opened by webhook says "Closes #5", with no PR read (the story reads in-review)', async () => {
      const github = await hubSnapshotAfter([openedFrame('Closes #5\n\nA short note.')])
      expect(github.prs.find((p) => p.number === 7)?.closes).toEqual([STORY])
      const rows = deriveRows({ github, t3: { threads: [DONE_CLAIM()], problem: null }, ledger: EMPTY, policy: { repos: {} } }, new Date(T0)).rows
      expect(rows.find((row) => row.key === STORY)?.state.facts.kind).toBe('in-review')
      const r = await rig({ lease: true, threads: [DONE_CLAIM()], issues: github.issues, prs: github.prs })
      await r.runner.pass()
      expect(r.closes()).toEqual([])
      expect(await r.stored()).toEqual([])
    })

    it('does nothing while the hub does not hold the github lease', async () => {
      const r = await rig({ lease: false, threads: [DONE_CLAIM()] })
      await r.runner.pass()
      expect(r.closes()).toEqual([])
      expect(await r.stored()).toEqual([])
    })

    it('records a failed close with its error, so the next pass does not retry it', async () => {
      const r = await rig({ lease: true, threads: [DONE_CLAIM()], closeFails: true })
      await r.runner.pass()
      await r.runner.pass()
      expect(r.closes()).toHaveLength(1)
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'close-claimed', value: 'gh: rate limited' })])
    })

    it('frees the claim and records nothing when the lease lapses during the close, so the next owner closes once', async () => {
      // hold calls: 1 pass start, 2 perform, 3 the gate before `gh issue close`.
      let lapse = true
      const r = await rig({ lease: true, threads: [DONE_CLAIM()], holdsAt: (call) => !(lapse && call === 3) })
      await r.runner.pass()
      lapse = false
      expect(r.closes()).toEqual([])
      expect(await r.stored()).toEqual([])
      await r.runner.pass()
      expect(r.closes()).toHaveLength(1)
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'close-claimed', value: null })])
    })
  })

  describe('settle-untyped and settle-stalled, on the real due()', () => {
    const THREAD_ID = thread().threadId
    // An untyped ending that one nudge already followed, two and a half hours ago: the deadline passed, so `due()` offers settle-untyped.
    const UNTYPED_THREAD = (): ThreadFacts => thread({ messages: [message('m1', 'No ending.', { createdAt: iso(-180 * MIN) })] })
    const NUDGE: AutomationRecord = { threadId: THREAD_ID, rule: 'nudge', key: null, value: null, at: iso(-150 * MIN), messageId: 'n1', status: 'sent' }
    // A run that ended without a reply to the user's last message.
    const STALLED_THREAD = (): ThreadFacts => thread({ runs: [run('failed')], messages: [message('user-last', 'Continue where you left off.', { role: 'user', createdAt: iso(-MIN) })] })
    const untyped = (extra: Parameters<typeof rig>[0] = { lease: true }) => rig({ pending: new Set(), threads: [UNTYPED_THREAD()], seed: [NUDGE], ...extra })
    const stalled = (extra: Parameters<typeof rig>[0] = { lease: true }) => rig({ pending: new Set(), threads: [STALLED_THREAD()], ...extra })

    it('writes the needs-review marker, then settles the thread once, for an untyped ending', async () => {
      const r = await untyped()
      await r.runner.pass()
      expect(statusOf(r)).toBe('needs-review')
      expect(r.commands).toEqual([`settle:${THREAD_ID}`, `stop-wakes:${THREAD_ID}`])
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'settle-untyped', threadId: THREAD_ID, status: 'sent', payload: { action: UNTYPED_ACTION, claim: expect.anything() } })])
      await r.refresh()
      await r.makeRunner().pass()
      expect(r.commands).toHaveLength(2)
    })

    it('writes the needs-review marker, then settles the thread once, for a run that stalled before replying', async () => {
      const r = await stalled()
      await r.runner.pass()
      expect(statusOf(r)).toBe('needs-review')
      expect(r.commands).toEqual([`settle:${THREAD_ID}`, `stop-wakes:${THREAD_ID}`])
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'settle-stalled', key: 'user-last:1', status: 'sent' })])
    })

    it('sends the hub\'s rule on each settle command', async () => {
      const u = await untyped()
      await u.runner.pass()
      expect(u.rules).toEqual(['settle-untyped'])
      const st = await stalled()
      await st.runner.pass()
      expect(st.rules).toEqual(['settle-stalled'])
    })

    it('sends stop-wakes after the settle only to an agent that serves it', async () => {
      const serving = await stalled()
      await serving.runner.pass()
      expect(serving.commands).toEqual([`settle:${THREAD_ID}`, `stop-wakes:${THREAD_ID}`])
      const plain = await stalled({ lease: true, serves: false })
      await plain.runner.pass()
      expect(plain.commands).toEqual([`settle:${THREAD_ID}`])
    })

    it('writes no marker and sends no settle while the hub does not hold the github lease', async () => {
      const r = await stalled({ lease: false })
      await r.runner.pass()
      expect(statusOf(r)).toBeNull()
      expect(r.commands).toEqual([])
      expect(await r.stored()).toEqual([])
    })

    it('leaves both rules alone when the hub has no source for pending runtime requests, as the shadow does', async () => {
      const r = await stalled({ lease: true, pending: undefined })
      const noSource = r.makeRunner({ inputs: { knownEpics: () => undefined, postMergeTrigger: async () => undefined, recoverStaleChecks: async () => undefined } })
      await noSource.pass()
      expect(statusOf(r)).toBeNull()
      expect(r.commands).toEqual([])
    })

    it('leaves a thread with a pending runtime request alone', async () => {
      const r = await stalled({ lease: true, pending: new Set([THREAD_ID]) })
      await r.runner.pass()
      expect(statusOf(r)).toBeNull()
      expect(r.commands).toEqual([])
    })

    it('leaves a stale thread alone: its agent is not connected, so the facts may be old', async () => {
      const r = await stalled({ lease: true, stale: true })
      await r.runner.pass()
      expect(statusOf(r)).toBeNull()
      expect(r.commands).toEqual([])
    })

    it('sends no settle when the thread settled between the pass start and the send', async () => {
      let reads = 0
      const r = await stalled({ lease: true, threads: () => (++reads === 1 ? [STALLED_THREAD()] : [{ ...STALLED_THREAD(), settledAt: iso(0) }]) })
      await r.runner.pass()
      expect(r.commands).toEqual([])
      expect(await r.stored()).toEqual([])
    })

    it('sends no settle and writes no pending record when the lease lapses after the marker write', async () => {
      const r = await stalled()
      const flipping = r.makeRunner({ holds: async () => r.github.writes.length === 0, gh: { run: (args) => r.github.gh.run(args) } })
      await flipping.pass()
      expect(r.github.writes.length).toBeGreaterThan(0)
      expect(r.commands).toEqual([])
      expect(await r.stored()).toEqual([])
    })

    describe('a settle command that fails', () => {
      const flaky = async (vary = false) => {
        const r = await untyped()
        let fail = true
        let failures = 0
        const sends: string[] = []
        const runner = r.makeRunner({ threads: { list: async () => [held(UNTYPED_THREAD())], command: async (id, verb) => { if (fail) throw new Error(vary ? `agent offline ${(failures += 1)}` : 'agent offline'); if (verb === 'settle') sends.push(id); return {} } } })
        return { r, runner, sends, recover: () => { fail = false } }
      }

      it('keeps its record pending, since due() counts a dropped settle-untyped record as spent, and sends it again after the bridge backoff', async () => {
        const { r, runner, sends, recover } = await flaky()
        await runner.pass()
        expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'settle-untyped', status: 'pending', attempts: 1 })])
        await r.refresh()
        recover()
        await runner.pass()
        expect(sends).toEqual([])
        r.clock.at += 60_000 + 1
        await r.refresh()
        await runner.pass()
        expect(sends).toEqual([THREAD_ID])
        expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'settle-untyped', status: 'sent' })])
        await r.refresh()
        r.clock.at += 3_600_000
        await runner.pass()
        expect(sends).toHaveLength(1)
      })

      it('(#3232) drops the record on the first attempt when the agent refuses the settle with a conflict naming a pin, and never sends it again', async () => {
        const r = await untyped()
        const attempts: string[] = []
        const runner = r.makeRunner({ threads: { list: async () => [held(UNTYPED_THREAD())], command: async (id, verb) => { if (verb === 'settle') attempts.push(id); throw new Conflict(`thread ${id} is pinned`) } } })
        await runner.pass()
        expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'settle-untyped', status: 'dropped', attempts: 1 })])
        for (let again = 0; again < 6; again += 1) {
          await r.refresh()
          r.clock.at += 31 * 60_000
          await runner.pass()
        }
        expect(attempts).toEqual([THREAD_ID])
      })

      // docketship#4273: a second failure with the first one's error text drops the record.
      it('drops the record after a second failed send with the same error', async () => {
        const { r, runner, sends } = await flaky()
        for (let attempt = 0; attempt < 4; attempt += 1) {
          await runner.pass()
          await r.refresh()
          r.clock.at += 31 * 60_000
        }
        expect(sends).toEqual([])
        expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'settle-untyped', status: 'dropped', attempts: 2 })])
      })

      it('drops the record after five failed sends with different errors, as the bridge does', async () => {
        const { r, runner, sends } = await flaky(true)
        for (let attempt = 0; attempt < 6; attempt += 1) {
          await runner.pass()
          await r.refresh()
          r.clock.at += 31 * 60_000
        }
        expect(sends).toEqual([])
        expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'settle-untyped', status: 'dropped', attempts: 5 })])
      })

      it('sends a settle a bridge left pending, with the bridge\'s payload, once the hub holds the class', async () => {
        const r = await untyped()
        const pending: AutomationRecord = { threadId: THREAD_ID, rule: 'settle-untyped', key: null, value: null, at: iso(-10 * MIN), messageId: null, status: 'pending', attempts: 1, attemptedAt: iso(-10 * MIN), commandId: 'bridge-cmd', payload: { action: UNTYPED_ACTION } }
        const seeded = await rig({ lease: true, pending: new Set(), threads: [UNTYPED_THREAD()], seed: [NUDGE, pending] })
        await seeded.runner.pass()
        expect(seeded.commands).toEqual([`settle:${THREAD_ID}`, `stop-wakes:${THREAD_ID}`])
        expect(r.commands).toEqual([])
      })
    })
  })

  describe('the label, marker and epic-id syncs', () => {
    const closedActive: GraphIssue = {
      number: 5, title: 'Story 5', state: 'CLOSED', stateReason: 'COMPLETED', body: '## Done when\n\n- `test:` it works\n\n<!-- conductor: {"status":"active"} -->\n', url: `https://github.com/${REPO}/issues/5`,
      updatedAt: new Date(T0 - 30 * MIN).toISOString(), closedAt: new Date(T0 - 30 * MIN).toISOString(), createdAt: iso(-10 * 24 * 60 * MIN), labels: [], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
    }
    const graph: Graph = { repo: REPO, defaultBranch: 'develop', issues: [closedActive] }

    it('rewrites the marker of an issue closed with an active marker to done, once', async () => {
      const r = await rig({ lease: true, issues: [closedIssue()], graphs: [graph] })
      r.github.find(REPO, 5).state = 'closed'
      r.github.find(REPO, 5).stateReason = 'completed'
      r.github.find(REPO, 5).body = closedActive.body
      await r.runner.pass()
      expect(statusOf(r)).toBe('done')
      await r.runner.pass()
      await r.makeRunner().pass()
      expect(r.github.statusComments(REPO, 5)).toHaveLength(1)
    })

    it('writes no marker while the hub does not hold the github lease', async () => {
      const r = await rig({ lease: false, issues: [closedIssue()], graphs: [graph] })
      r.github.find(REPO, 5).state = 'closed'
      r.github.find(REPO, 5).stateReason = 'completed'
      r.github.find(REPO, 5).body = closedActive.body
      await r.runner.pass()
      expect(r.github.writes).toEqual([])
      expect(r.ghCalls).toEqual([])
    })

    const labeled: GraphIssue = {
      ...closedActive, number: 6, title: 'Story 6', state: 'OPEN', stateReason: null, closedAt: undefined, labels: ['needs-decision'], url: `https://github.com/${REPO}/issues/6`,
      body: '## Parked\n\n- Which store?\n  - Answer: Postgres.\n\n## Done when\n\n- `test:` it works\n',
    }
    const labelGraph: Graph = { repo: REPO, defaultBranch: 'develop', issues: [labeled] }
    const liveLabeled = (args: string[]): string | undefined =>
      args[0] === 'api' && args[1] === `repos/${REPO}/issues/6` && !args.includes('DELETE') ? JSON.stringify({ body: labeled.body, state: 'open', labels: labeled.labels, updated_at: labeled.updatedAt }) : undefined
    const labelDeletes = (r: Rig): string[][] => r.ghCalls.filter((c) => c.includes('DELETE'))

    it('removes needs-decision once every Parked bullet is answered, through the hub login, while the hub holds the github lease', async () => {
      const r = await rig({ lease: true, graphs: [labelGraph], ghAnswers: liveLabeled })
      await r.runner.pass()
      expect(labelDeletes(r)).toEqual([['api', `repos/${REPO}/issues/6/labels/needs-decision`, '-X', 'DELETE']])
      await r.runner.pass()
      expect(labelDeletes(r)).toHaveLength(1)
    })

    it('removes no label while the hub does not hold the github lease', async () => {
      const r = await rig({ lease: false, graphs: [labelGraph], ghAnswers: liveLabeled })
      await r.runner.pass()
      expect(labelDeletes(r)).toEqual([])
      expect(r.ghCalls).toEqual([])
    })

    const epicIssue: GraphIssue = { ...closedActive, number: 9, title: 'EPIC: a reusable GitHub mirror component', state: 'OPEN', stateReason: null, closedAt: undefined, labels: ['epic'], body: '## Done when\n\n- `test:` it works\n', url: `https://github.com/${REPO}/issues/9` }
    const epicGraph: Graph = { repo: REPO, defaultBranch: 'develop', issues: [epicIssue] }
    const epicBody = (r: Rig): string => r.github.find(REPO, 9).body
    const withEpic = async (o: { lease: boolean; epics?: boolean }): Promise<Rig> => {
      const r = await rig({ ...o, graphs: [epicGraph] })
      r.github.add({ repo: REPO, number: 9, state: 'open', stateReason: null, body: epicIssue.body })
      return r
    }

    it('stores the derived id: line in an epic of a write_epic_ids repo once, while the hub holds the github lease', async () => {
      const r = await withEpic({ lease: true, epics: true })
      await r.runner.pass()
      expect(epicBody(r)).toContain('id: MIRROR')
      expect(epicBody(r)).toContain('## Done when')
      const patches = r.github.writes.filter((c) => c.includes('PATCH')).length
      await r.runner.pass()
      expect(r.github.writes.filter((c) => c.includes('PATCH')).length).toBe(patches)
    })

    it('writes no id: line while the hub does not hold the github lease', async () => {
      const r = await withEpic({ lease: false, epics: true })
      await r.runner.pass()
      expect(epicBody(r)).not.toContain('id:')
      expect(r.github.writes).toEqual([])
    })

    it('writes no id: line in a repo whose registry entry does not set write_epic_ids', async () => {
      const r = await withEpic({ lease: true })
      await r.runner.pass()
      expect(epicBody(r)).not.toContain('id:')
    })
  })

  describe('wait restarts', () => {
    const reason = waitReason({ kind: 'until', date: '2026-10-01' }, 'tid')
    const confirmedAt = iso(-30 * MIN)
    const waiting = (): IssueFacts => issue({ marker: { status: 'blocked', rawStatus: 'blocked', reason, until: null, confirmedAt } })

    it('marks a story ready once its UNTIL date has passed, while the hub holds the github lease', async () => {
      const r = await rig({ lease: true, issues: [waiting()] })
      r.github.find(REPO, 5).comments = [{ id: 1, body: statusCommentText({ status: 'blocked', reason, confirmedAt }) }]
      await r.runner.pass()
      expect(statusOf(r)).toBe('ready')
    })

    it('leaves the story blocked while the hub does not hold the github lease', async () => {
      const r = await rig({ lease: false, issues: [waiting()] })
      r.github.find(REPO, 5).comments = [{ id: 1, body: statusCommentText({ status: 'blocked', reason, confirmedAt }) }]
      await r.runner.pass()
      expect(statusOf(r)).toBe('blocked')
    })
  })

  // docketship#4857: no epic closes without a verify run that passed. The passing verify thread ends on a line for the owner and still holds the epic row.
  describe('close-epic', () => {
    const EPIC = `epic:${REPO}#10`
    const VERIFY = threadIdFor(EPIC, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
    const PASSED = 'Every item holds.\nWAITING ON OWNER: epic verification passed (docketship closes the epic unless a hold keeps it for the owner)'
    const child = (n: number, over: Partial<IssueFacts> = {}): IssueFacts => issue({ key: `story:${REPO}#${n}`, number: n, title: `Story ${n}`, url: `https://github.com/${REPO}/issues/${n}`, state: 'closed', stateReason: 'completed', closedAt: iso(-(30 - n) * MIN), epic: EPIC, ...over })
    const epicOf = (children: IssueFacts[], over: Partial<IssueFacts> = {}): IssueFacts =>
      issue({ key: EPIC, number: 10, kind: 'epic', title: 'EPIC: mirror', url: `https://github.com/${REPO}/issues/10`, children: children.map((c) => ({ ref: `${REPO}#${c.number}`, state: c.state })), ...over })
    const finished = (): IssueFacts[] => [child(5), child(6)]
    const closeOf = (r: Rig): string[][] => r.closes().filter((c) => c[2] === '10')
    const verifyLaunch = (at: number): LaunchRecord => ({ threadId: VERIFY, subjectKey: EPIC, kind: 'verify', commandId: null, attempts: 1, branch: null, createdAt: iso(at), attemptedAt: iso(at), sentAt: iso(at), step: 'thread', errorCode: null, errorText: null, dismissedAt: null })
    /** A rig whose verify thread, launched `at`, ended on `line`. */
    const verified = (issues: IssueFacts[], over: Partial<Parameters<typeof rig>[0]> = {}, line = PASSED, at = -5 * MIN): Promise<Rig> =>
      rig({ lease: true, issues, threads: [thread({ threadId: VERIFY, messages: [message('m1', line)] })], launches: [verifyLaunch(at)], ...over })

    it('closes a verified epic with one comment listing its stories, and never closes it twice', async () => {
      const children = finished()
      const r = await verified([...children, epicOf(children)])
      await r.runner.pass()
      const closes = closeOf(r)
      expect(closes).toHaveLength(1)
      const close = closes[0] ?? []
      expect(close.slice(0, 6)).toEqual(['issue', 'close', '10', '--repo', REPO, '--reason'])
      expect(close[6]).toBe('completed')
      expect(close[7]).toBe('--comment')
      const comment = close[8] ?? ''
      expect(comment).toContain(`${REPO}#5`)
      expect(comment).toContain(`${REPO}#6`)
      expect(comment).toMatch(/verification run passed/i)
      expect(comment).toMatch(/reopen/i)
      expect(await r.stored()).toContainEqual(expect.objectContaining({ rule: 'close-epic', threadId: EPIC, value: null }))
      expect(r.readBacks).toContain(`${REPO} issue#10`)
      // The same snapshot still reads the epic open: the record alone stops the second close, with or without a ledger poll.
      await r.runner.pass()
      await r.refresh()
      await r.makeRunner().pass()
      expect(closeOf(r)).toHaveLength(1)
    })

    it('closes no epic that no verify run passed, though every story is closed', async () => {
      const children = finished()
      const r = await rig({ lease: true, issues: [...children, epicOf(children)] })
      await r.runner.pass()
      expect(closeOf(r)).toEqual([])
      expect(await r.stored()).toEqual([])
    })

    it('leaves the epic open when the verify thread asks the owner something else', async () => {
      const children = finished()
      const r = await verified([...children, epicOf(children)], {}, 'WAITING ON OWNER: close #10, or name what else Claude should stop')
      await r.runner.pass()
      expect(closeOf(r)).toEqual([])
    })

    it('says so in the comment and closes as not planned when every story was closed as not planned', async () => {
      const children = [child(5, { stateReason: 'not_planned' }), child(6, { stateReason: 'not_planned' })]
      const r = await verified([...children, epicOf(children)])
      await r.runner.pass()
      const close = closeOf(r)[0] ?? []
      expect(close[6]).toBe('not planned')
      expect(close[8]).toMatch(/not planned/i)
    })

    it('closes as completed and marks the not-planned stories in the comment when only some were closed as not planned', async () => {
      const children = [child(5), child(6, { stateReason: 'not_planned' })]
      const r = await verified([...children, epicOf(children)])
      await r.runner.pass()
      const close = closeOf(r)[0] ?? []
      expect(close[6]).toBe('completed')
      expect(close[8]).toMatch(/#6.*not planned/i)
    })

    it('leaves an epic with an open story alone', async () => {
      const children = [child(5), child(6, { state: 'open', stateReason: null, closedAt: null })]
      const r = await verified([...children, epicOf(children)])
      await r.runner.pass()
      expect(closeOf(r)).toEqual([])
    })

    it('leaves an epic with an approval label alone, and its row names the hold', async () => {
      const children = finished()
      const epic = epicOf(children, { labels: ['risk/security'] })
      const r = await verified([...children, epic])
      await r.runner.pass()
      expect(closeOf(r)).toEqual([])
      const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' as const } } }
      const { rows } = deriveRows({ github: { issues: [...children, epic], prs: [], envs: [], problem: null }, t3: { threads: [], problem: null }, ledger: EMPTY, policy }, new Date(T0))
      expect(rows.find((row) => row.key === EPIC)?.presentation.label).toBe('All stories closed; held for James: the epic carries the approval label risk/security')
    })

    it('leaves an epic with a merge_hold label alone', async () => {
      const children = finished()
      const r = await verified([...children, epicOf(children, { labels: ['hold-for-review'] })], { repoPolicy: { mergeHold: { hold: [], holdPaths: [], labels: ['hold-for-review'] } } })
      await r.runner.pass()
      expect(closeOf(r)).toEqual([])
    })

    it('leaves an epic of a high-risk scope alone', async () => {
      const children = finished()
      const r = await verified([...children, epicOf(children)], { repoPolicy: { risk: 'high' } })
      await r.runner.pass()
      expect(closeOf(r)).toEqual([])
    })

    it('leaves an epic alone when its marker reads active, confirmed after the last story closed (a verify that did not pass)', async () => {
      const children = finished()
      const marker = { status: 'active' as const, rawStatus: 'active', reason: null, until: null, confirmedAt: iso(-2 * MIN) }
      const r = await verified([...children, epicOf(children, { marker })])
      await r.runner.pass()
      expect(closeOf(r)).toEqual([])
    })

    it('leaves an epic alone when a story closed after its passing verify run launched', async () => {
      const children = [child(5), child(6, { closedAt: iso(-MIN) })]
      const r = await verified([...children, epicOf(children)], {}, PASSED, -20 * MIN)
      await r.runner.pass()
      expect(closeOf(r)).toEqual([])
    })

    it('closes nothing while the hub does not hold the github lease', async () => {
      const children = finished()
      const r = await verified([...children, epicOf(children)], { lease: false })
      await r.runner.pass()
      expect(r.ghCalls).toEqual([])
      expect(await r.stored()).toEqual([])
    })

    it('writes a failed-close record and does not retry when GitHub refuses the close', async () => {
      const children = finished()
      const r = await verified([...children, epicOf(children)], { closeFails: true })
      await r.runner.pass()
      await r.refresh()
      await r.runner.pass()
      expect(closeOf(r)).toHaveLength(1)
      expect(await r.stored()).toContainEqual(expect.objectContaining({ rule: 'close-epic', threadId: EPIC, value: 'gh: rate limited' }))
    })
  })

  // docketship#4857: an open PR whose stories another merged PR closed is closed as superseded. The rule reads the snapshot; the runner reads GitHub before it closes.
  describe('close-superseded (docketship#4857)', () => {
    interface Live { prState?: string; story?: { state: string; stateReason: string | null }; refs?: Array<{ number: number; state: string }>; closeFails?: boolean }
    const answers = (live: Live) => (args: string[]): string | undefined => {
      const refs = live.refs ?? [{ number: 9, state: 'MERGED' }, { number: 7, state: 'OPEN' }]
      if (args[0] === 'issue' && args[1] === 'view' && args.includes('closedByPullRequestsReferences')) return JSON.stringify({ closedByPullRequestsReferences: refs.map((ref) => ({ number: ref.number, repository: { name: 'app', owner: { login: 'acme' } } })) })
      if (args[0] === 'issue' && args[1] === 'view' && args.includes('state,stateReason')) return JSON.stringify(live.story ?? { state: 'CLOSED', stateReason: 'COMPLETED' })
      if (args[0] === 'pr' && args[1] === 'view' && args.at(-1) === 'state') return JSON.stringify({ state: args[2] === '7' ? (live.prState ?? 'OPEN') : (refs.find((ref) => String(ref.number) === args[2])?.state ?? 'OPEN') })
      if (args[0] === 'pr' && args[1] === 'close') {
        if (live.closeFails === true) throw new Error('gh: rate limited')
        return ''
      }
      return undefined
    }
    const supersededRig = (live: Live = {}, over: Partial<PrSnapshot> = {}, repoPolicy: Partial<RepoPolicy> = {}): Promise<Rig> =>
      rig({ lease: true, issues: [closedIssue()], prs: [pr({ checks: 'success', closes: [STORY], ...over })], ghAnswers: answers(live), repoPolicy })
    const prCloses = (r: Rig): string[][] => r.ghCalls.filter((c) => c[0] === 'pr' && c[1] === 'close')

    it('closes the open PR with a comment naming the merged PR, and never closes it twice', async () => {
      const r = await supersededRig()
      await r.runner.pass()
      expect(prCloses(r)).toHaveLength(1)
      const close = prCloses(r)[0] ?? []
      expect(close.slice(0, 6)).toEqual(['pr', 'close', '7', '--repo', REPO, '--comment'])
      expect(close[6]).toContain(`${REPO}#9`)
      expect(close[6]).toContain(`${REPO}#5`)
      expect(close[6]).toMatch(/superseded/i)
      expect(close[6]).toMatch(/reopen/i)
      expect(await r.stored()).toContainEqual(expect.objectContaining({ rule: 'close-superseded', threadId: PR_SUBJECT, value: null }))
      expect(r.readBacks).toContain(`${REPO} pr#7`)
      await r.refresh()
      await r.makeRunner().pass()
      expect(prCloses(r)).toHaveLength(1)
    })

    it.each<[string, Live, RegExp]>([
      ['no merged PR closes the story', { refs: [{ number: 7, state: 'OPEN' }] }, /no merged PR closes acme\/app#5/],
      ['the other PR closed unmerged', { refs: [{ number: 9, state: 'CLOSED' }, { number: 7, state: 'OPEN' }] }, /no merged PR closes/],
      ['GitHub reads the story open again', { story: { state: 'OPEN', stateReason: 'REOPENED' } }, /acme\/app#5 is not closed as completed/],
      ['GitHub reads the story closed as not planned', { story: { state: 'CLOSED', stateReason: 'NOT_PLANNED' } }, /not closed as completed/],
      ['the PR is no longer open', { prState: 'CLOSED' }, /not open/],
      ['GitHub refuses the close', { closeFails: true }, /rate limited/],
    ])('keeps the card and records why when %s', async (_name, live, why) => {
      const r = await supersededRig(live)
      await r.runner.pass()
      expect(prCloses(r)).toHaveLength(live.closeFails === true ? 1 : 0)
      expect(await r.stored()).toContainEqual(expect.objectContaining({ rule: 'close-superseded', threadId: PR_SUBJECT, value: expect.stringMatching(why) }))
    })

    it('leaves a PR a merge_hold list matches alone', async () => {
      const r = await supersededRig({}, { files: ['infra/main.ts'] }, { mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] } })
      await r.runner.pass()
      expect(prCloses(r)).toEqual([])
      expect(await r.stored()).toEqual([])
    })

    it('closes nothing while the hub does not hold the github lease', async () => {
      const r = await rig({ lease: false, issues: [closedIssue()], prs: [pr({ closes: [STORY] })], ghAnswers: answers({}) })
      await r.runner.pass()
      expect(r.ghCalls).toEqual([])
    })
  })

  // reqts/reviewer-nudge-72h.md: one comment per PR once it waited 72 hours on a requested reviewer.
  describe('reviewer-nudge', () => {
    const H = 60 * MIN
    const COMMENT = '@alice, this PR has waited 3 days for your review and is ready for it.'
    /** A PR held for review (the `needs-review` label) whose reviewer was asked `hours` before the rig clock. */
    const waiting = (hours: number, over: Partial<PrSnapshot> = {}): PrSnapshot => pr({ checks: 'success', labels: ['needs-review'], author: 'carol', requestedReviewers: ['alice'], reviewRequestedAt: iso(-hours * H), createdAt: iso(-(hours + 5) * H), checksAt: iso(-(hours + 4) * H), ...over })
    const policyWith = (over: Partial<RepoPolicy>) => () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' as const, ...over } } })
    const comments = (r: Rig): string[][] => r.ghCalls.filter((c) => c[0] === 'pr' && c[1] === 'comment')
    const asOwner = <T>(login: string, run: () => Promise<T>): Promise<T> => {
      const before = setOwner({ login, name: login })
      return run().finally(() => { setOwner(before) })
    }

    it('posts nothing at 71 hours and one comment at 72 hours, naming the reviewer and the days waited', () => asOwner('acme', async () => {
      const prs = [waiting(71)]
      const r = await rig({ lease: true, issues: [], prs })
      await r.runner.pass()
      expect(comments(r)).toEqual([])
      r.clock.at = T0 + 61 * MIN
      await r.runner.pass()
      expect(comments(r)).toEqual([['pr', 'comment', '7', '--repo', REPO, '--body', COMMENT]])
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'reviewer-nudge', threadId: PR_SUBJECT, value: null })])
      expect(r.readBacks).toContain(`${REPO} pr#7`)
    }))

    it('posts once: not again after a runner restart or a new head sha', () => asOwner('acme', async () => {
      const prs = [waiting(72)]
      const r = await rig({ lease: true, issues: [], prs })
      await r.runner.pass()
      expect(comments(r)).toHaveLength(1)
      await r.runner.pass()
      await r.refresh()
      await r.makeRunner().pass()
      prs[0] = waiting(72, { headSha: 'b'.repeat(40) })
      await r.makeRunner().pass()
      expect(comments(r)).toHaveLength(1)
    }))

    it('posts nothing when the policy forbids it', () => asOwner('acme', async () => {
      for (const over of [{ risk: 'some' as const }, { autoMerge: false }, { reviewerNudge: false }]) {
        const r = await rig({ lease: true, issues: [], prs: [waiting(80)] })
        await r.makeRunner({ policy: policyWith(over) }).pass()
        expect(comments(r)).toEqual([])
      }
    }))

    it('posts nothing on a repo the owner and the Acme orgs do not own', () => asOwner('somebody-else', async () => {
      const r = await rig({ lease: true, issues: [], prs: [waiting(80)] })
      await r.runner.pass()
      expect(comments(r)).toEqual([])
    }))

    it('never names the owner or the PR author, and posts nothing when no one else is asked', () => asOwner('acme', async () => {
      const r = await rig({ lease: true, issues: [], prs: [waiting(80, { requestedReviewers: ['acme', 'carol', 'alice'] })] })
      await r.runner.pass()
      expect(comments(r).map((c) => c[6])).toEqual(['@alice, this PR has waited 3 days for your review and is ready for it.'])
      const none = await rig({ lease: true, issues: [], prs: [waiting(80, { requestedReviewers: ['acme'] })] })
      await none.runner.pass()
      expect(comments(none)).toEqual([])
    }))

    it('posts nothing for a PR with no review request time', () => asOwner('acme', async () => {
      const { reviewRequestedAt: _drop, ...bare } = waiting(80)
      const r = await rig({ lease: true, issues: [], prs: [bare as PrSnapshot] })
      await r.runner.pass()
      expect(comments(r)).toEqual([])
    }))

    it('posts nothing while the hub does not hold the github lease', () => asOwner('acme', async () => {
      const r = await rig({ lease: false, issues: [], prs: [waiting(80)] })
      await r.runner.pass()
      expect(comments(r)).toEqual([])
    }))
  })

  describe('the shared checks', () => {
    const red =(number: number): PrSnapshot => pr({ key: `pr:${REPO}#${number}`, number, url: `https://github.com/${REPO}/pull/${number}`, headRef: `story/${number}`, headSha: String(number).repeat(40).slice(0, 40), checks: 'failure' })

    it('reads the required checks of a repo whose open PRs all fail while the hub holds the github lease', async () => {
      const r = await rig({ lease: true, issues: [], prs: [red(8), red(9)] })
      await r.runner.pass()
      expect(r.ghCalls.some((c) => c.join(' ').includes('/pulls?state=open'))).toBe(true)
    })

    it('reads nothing while the hub does not hold the github lease', async () => {
      const r = await rig({ lease: false, issues: [], prs: [red(8), red(9)] })
      await r.runner.pass()
      expect(r.ghCalls).toEqual([])
    })
  })
})
