// docketship#2288 (reqts/hub-automation.md, story 7): the launch class's rules on the hub, over the bridge's own picks.
// The runner derives rows with the real `deriveRows` from the snapshots a test feeds it; the ports (launch verb, automation writer, agent check, effect claims over a memory store) are fakes
// that record what the runner asked for. No test starts T3, `gh` or a bridge. Each case mirrors the bridge's own integration test of that rule (tests/integration/*.test.ts).
import { FIX_NEW_PR_WAIT_MS } from '../../../src/launch/autostart.js'
import type { Server } from 'node:http'
import { WebSocket } from 'ws'
import { afterAll, describe, expect, it } from 'vitest'
import { Conflict, NotFound, Unavailable } from '@feathersjs/errors'
import { verifyClaimKey } from '../../../packages/hub/src/agent-check.ts'
import { createPostMergeGh } from '../../../packages/hub/src/post-merge-github.ts'
import { createAgentCheck, createAgentLink, createHubApp, createMemoryThreadStore, type AgentLink } from '../../../packages/hub/src/index.ts'
import { listenHub } from '../../helpers/hub-listen.js'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { questionFingerprint } from '../../../src/core/answer-pass.js'
import { ruleVersionOf } from '../../../packages/hub/src/owner-only-version.ts'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { nothingLaunched } from '../../../packages/hub/src/launch-refusal.ts'
import { DEFAULT_REPO_POLICY, UNDELIVERED_WAKE_REASON, type AutomationRecord, type LaunchRecord, type PrSnapshot, type RepoPolicy, type ThreadFacts, type IssueFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/launch/ids.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { LoadReading } from '../../../src/limits/load-gate.js'
import type { StoredAccountUsage } from '../../../src/usage/store.js'
import type { ReviewBlock } from '../../../src/core/review-standard.js'
import { epicFacts, issueFacts, prSnapshot, threadFacts } from '../../helpers/row-feed.js'
import { FakeIssuesGithub } from '../../helpers/fake-issues-gh.js'
import { parkIssue, rewriteIssueBody } from '../../../src/github-writes/park-issue.js'
import { parkedBullets } from '../../../src/core/parked-bullets.js'
import { ownerOnlyMatch, OWNER_ONLY_DEFAULT } from '../../../src/core/answer-pass.js'
import { parseParkedQuestion } from '../../../src/core/parked-options.js'
import { answerPostMergeQuestions, postMergeFixAnswer, postMergeFixText, postMergeQuestion } from '../../../src/core/park-question.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const REPO = 'acme/widgets'
const storyKey = (n: number) => `story:${REPO}#${n}`
const prKey = (n: number) => `pr:${REPO}#${n}`
const iso = (text: string): string => new Date(text).toISOString()

const launchRecord = (threadId: string, subjectKey: string, over: Partial<LaunchRecord> = {}): LaunchRecord => ({
  threadId, subjectKey, kind: 'start', commandId: null, attempts: 1, branch: null, args: {}, createdAt: iso('2026-10-09T09:00:00Z'), attemptedAt: iso('2026-10-09T09:00:00Z'),
  sentAt: iso('2026-10-09T09:00:00Z'), step: 'thread', errorCode: null, errorText: null, dismissedAt: null, ...over,
})
const failedLaunch = (threadId: string, subjectKey: string, errorCode: LaunchRecord['errorCode'], errorText = 'it failed'): LaunchRecord => launchRecord(threadId, subjectKey, { errorCode, errorText })

interface RigInput {
  /** The effect claims of an earlier runner, for a later pass by the same hub. */
  effects?: ReturnType<typeof createEffectClaims>
  issues?: IssueFacts[]
  prs?: ReturnType<typeof prSnapshot>[]
  threads?: ThreadFacts[]
  launches?: LaunchRecord[]
  automation?: AutomationRecord[]
  policy?: Record<string, Partial<RepoPolicy>>
  holds?: () => Promise<boolean>
  lane?: 'claude' | 'openrouter' | null
  /** docketship#3803: the Claude account instance each thread ran on, and the Claude instances the hub knows. */
  instanceOf?: Record<string, string>
  claudeInstances?: string[]
  statuses?: string[]
  checkMachine?: string | undefined
  /** docketship#4742: the agent machine per repo, over `checkMachine`. A repo not listed falls back to `checkMachine`. */
  checkMachines?: Record<string, string>
  providers?: string[]
  overflow?: boolean | (() => Promise<boolean>)
  /** docketship#2315: the build id the hub runs, and the agent's answer to whether a failed launch's worktree path is clear. Absent: the hub reads neither. */
  buildId?: string
  worktreeClear?: (failed: { repo: string; id: string; title: string; ladderId?: string }) => Promise<boolean>
  /** docketship#3811: the agent's answer to whether the worktree that holds a branch has uncommitted edits. Absent: the hub reads none. */
  worktreeDirty?: (probe: { repo: string; branch: string }) => Promise<boolean>
  /** docketship#5328: the agent's answer to one `worktrees-dirty` command (every branch of one repo at once): the branches whose worktree has uncommitted edits. Over `worktreeDirty`. */
  worktreesDirty?: (probe: { repo: string; branches: string[] }) => Promise<string[]>
  /** What the launch verb answers: false is a press it queued (nothing started). Default true. */
  launched?: boolean
  /** docketship#4672: what the launch verb throws on its `n`th call (1 first); undefined launches. */
  launchError?: (n: number) => Error | undefined
  /** docketship#2500: the 1-minute load reading of the hub's machine, read on every pass. Absent: no reading. */
  load?: () => LoadReading | null
  /** docketship#4934: the stored usage readings of the Claude accounts, read on every pass. Absent: none. */
  usage?: () => readonly StoredAccountUsage[]
  /** The shared start queue's keys. */
  queue?: string[]
  /** The shared thread-limit prefs, key to stored JSON. */
  prefs?: Record<string, string>
  /** docketship#2496: the done-check time limit; a `checks.run` that outlasts it is failed. */
  checkLimitMs?: number
  /** docketship#2496: a `checks.run` that never settles. */
  hangChecks?: boolean
  /** docketship#2855: builds the `checks` port from the rig's automation writer, so a test can put the real agent check over a real link. Absent: the rig's fake. */
  makeChecks?: (automation: { record: (id: string, record: AutomationRecord) => Promise<void>; mark: (id: string, status: 'sent' | 'dropped', record?: AutomationRecord) => Promise<void> }) => NonNullable<Parameters<typeof createLaunchRunner>[0]['checks']>
  /** The error every `checks.run` of the rig's fake rejects with, after it records the call. Absent: the run passes. */
  checkError?: Error
  /** The hub's clock for the launch runner. Absent: the fixed `NOW`. */
  clock?: () => Date
  /** What `startNow` throws for a queued press (the drain runs it). Absent: it succeeds. */
  startNowError?: Error
  /** The hub's CI rerun. Absent: the hub cannot rerun CI. */
  ciRerun?: { rerunFailed(repo: string, headSha: string): Promise<void> }
  /** docketship#3992: the hub's `gh api repos/<repo>/collaborators/<login>` read. */
  collaboratorOf?: (repo: string, login: string) => Promise<boolean>
  /** docketship#3111: the automation records whose write rejects, as a write to a Redis that does not answer does. Absent: every write lands. */
  rejectRecords?: (record: AutomationRecord) => boolean
  /** reqts/adopt-orphan-issues.md: the issues are left outside every epic, so the `adopt-orphan` rule sees them. Absent: an open epic lists every issue, so only that rule's own cases launch for them. */
  orphans?: boolean
  /** docketship#4778: the stories a merged PR closes. Default: 7 and 8. */
  closes?: number[]
  /** docketship#4778: the body the hub reads for issue or PR `n` at a post-merge escalation. Default: a body with a `cmd:` item. */
  postMergeBody?: (n: number) => string
  /** docketship#4797: what `postMergeGh.noteOnce` throws. Absent: it succeeds. */
  noteError?: Error
}

const CMD_BODY = '## Done when\n\n- cmd: `pnpm lint`\n'
const NO_ITEM_BODY = '## Done when\n\n- test: the retry waits 1 s.\n'

/** An open epic that lists every non-epic issue, as the issue graph does for stories under an epic. */
const listed = (issues: IssueFacts[]): IssueFacts[] => {
  const stories = issues.filter((i) => i.kind !== 'epic')
  return stories.length === 0 ? issues : [...issues, epicFacts(REPO, 99999, { children: stories.map((i) => ({ ref: `${i.repo.toLowerCase()}#${i.number}`, state: i.state })) })]
}

/** docketship#4318: a park's bullet names its reason, asks a question, is not the owner's, and shows choices with Claude's pick. */
function expectQuestion(text: string, reason: string[]): void {
  for (const part of reason) expect(text).toContain(part)
  const parsed = parseParkedQuestion(text)
  expect(parsed?.question.endsWith('?')).toBe(true)
  expect(parsed?.options).toHaveLength(2)
  expect(parsed?.recommended).toBe('a')
  expect(ownerOnlyMatch(text, OWNER_ONLY_DEFAULT)).toBeNull()
}

/** The body write lands before the label, so no card ever shows the label with no question. */
function expectBodyBeforeLabel(github: FakeIssuesGithub, number: number): void {
  const at = (match: (call: string[]) => boolean) => github.calls.findIndex(match)
  const wrote = at((c) => c.includes('PATCH') && c.includes(`repos/${REPO}/issues/${number}`))
  const labelled = at((c) => c.includes(`repos/${REPO}/issues/${number}/labels`))
  expect(wrote).toBeGreaterThanOrEqual(0)
  expect(labelled).toBeGreaterThan(wrote)
}

function rig(input: RigInput = {}) {
  const automation: AutomationRecord[] = [...(input.automation ?? [])]
  const recordIds: string[] = automation.map(() => '')
  const launches: LaunchRecord[] = [...(input.launches ?? [])]
  const calls = { dropped: [] as string[], startNow: [] as string[], launch: [] as Array<{ key: string; op: string; flags?: { unsettled?: boolean; text?: string } | undefined }>, admits: [] as string[], stop: [] as string[], restore: [] as string[], dismissed: [] as string[], labels: [] as string[], comments: [] as Array<{ repo: string; pr: number; body: string }>, notes: [] as Array<{ repo: string; number: number; marker: string; body: string }>, checks: [] as Array<{ check: string; sha: string; subject: string; machineId: string }>, warnings: [] as string[] }
  let ids = 0
  const queue: string[] = [...(input.queue ?? [])]
  // docketship#4318: the issues a park writes to. A story the rules park gets a body here the first time.
  const github = new FakeIssuesGithub()
  const issueOf = (n: number) => github.issues.find((i) => i.number === n) ?? github.add({ repo: REPO, number: n, state: 'open', stateReason: null, body: 'Story body.' })
  /** The open `## Parked` questions of story `n`. */
  const parkedOf = (n: number): string[] => (parkedBullets(issueOf(n).body) ?? []).filter((b) => !b.answered).map((b) => b.text)
  const automationWriter = {
    record: async (_id: string, record: AutomationRecord) => {
      if (input.rejectRecords?.(record) === true) throw new Error("Stream isn't writeable and enableOfflineQueue options is false")
      automation.push(record)
      recordIds.push(_id)
    },
    // docketship#4672: a mark with the record rewrites the one the id holds, as the hub's writer does (one record per id).
    mark: async (id: string, status: 'sent' | 'dropped', record?: AutomationRecord) => {
      const at = recordIds.indexOf(id)
      if (at >= 0 && record !== undefined) automation[at] = { ...record, status }
    },
  }
  const effects = input.effects ?? createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github: () => ({ issues: input.orphans === true ? (input.issues ?? []) : listed(input.issues ?? []), prs: input.prs ?? [], envs: [], problem: null }),
      threads: () => input.threads ?? [],
      ledger: () => ({ launches: [...launches], snoozes: [], automation: [...automation], adopted: {} }),
      policy: () => ({ repos: Object.fromEntries(Object.entries(input.policy ?? {}).map(([repo, policy]) => [repo, { ...DEFAULT_REPO_POLICY, ...policy }])) }) as never,
      startQueue: () => queue,
      autostartRepos: () => null,
      disabledRepos: () => [],
      threadLimitPrefs: () => input.prefs ?? {},
      autostartLaunches: () => [],
      settle: async () => undefined,
    }, () => NOW),
    holds: input.holds ?? (async () => true),
    launch: async (key, op, flags) => {
      calls.launch.push({ key, op, flags })
      const thrown = input.launchError?.(calls.launch.length)
      if (thrown !== undefined) throw thrown
      return { queued: input.launched === false }
    },
    admits: async (key, op) => void calls.admits.push(`${key} ${op}`),
    stop: async (key) => void calls.stop.push(key),
    restore: async (key) => void calls.restore.push(key),
    startNow: async (key) => {
      calls.startNow.push(key)
      if (input.startNowError !== undefined) throw input.startNowError
    },
    dropPress: async (key) => {
      calls.dropped.push(key)
      const at = queue.indexOf(key)
      if (at >= 0) queue.splice(at, 1)
    },
    ...(input.load === undefined ? {} : { load: input.load }),
    ...(input.usage === undefined ? {} : { usage: input.usage }),
    effects,
    machine: 'beta',
    maxThreads: 4,
    now: input.clock ?? (() => NOW),
    automation: automationWriter,
    dismissLaunch: async (subject, threadId) => {
      calls.dismissed.push(`${subject} ${threadId}`)
      const found = launches.find((l) => l.threadId === threadId)
      if (found !== undefined) found.dismissedAt = NOW.toISOString()
      return true
    },
    newId: () => `id-${(ids += 1)}`,
    parkStory: async (story, question) => {
      const number = Number(story.split('#')[1])
      issueOf(number)
      await parkIssue(github.gh, REPO, number, question)
      calls.labels.push(`${story} needs-decision`)
    },
    postMergeGh: { noteOnce: async (repo, number, marker, body) => { if (input.noteError !== undefined) throw input.noteError; calls.notes.push({ repo, number, marker, body }) }, comment: async (repo, pr, body) => void calls.comments.push({ repo, pr, body }), closingStories: async () => input.closes ?? [7, 8], body: async (_repo, n) => (input.postMergeBody ?? (() => CMD_BODY))(n) },
    answerPostMerge: async (story, sha, at) => {
      const number = Number(story.split('#')[1])
      issueOf(number)
      await rewriteIssueBody(github.gh, REPO, number, (body) => answerPostMergeQuestions(body, postMergeFixAnswer(at), sha))
    },
    probes: { instanceEnabled: (instance) => (input.providers ?? []).includes(instance), projectResolves: () => true, ...(input.buildId === undefined ? {} : { buildId: input.buildId }), ...(input.worktreeClear === undefined ? {} : { worktreeClear: input.worktreeClear }), ...(input.worktreesDirty !== undefined ? { worktreesDirty: input.worktreesDirty } : input.worktreeDirty === undefined ? {} : { worktreesDirty: dirtyBranchesOf(input.worktreeDirty) }) },
    laneOf: () => input.lane ?? null,
    ...(input.instanceOf === undefined ? {} : { instanceOf: (threadId: string) => input.instanceOf?.[threadId] ?? null }),
    ...(input.claudeInstances === undefined ? {} : { claudeInstances: () => input.claudeInstances ?? [] }),
    overflow: typeof input.overflow === 'function' ? input.overflow : () => input.overflow === true,
    checks: input.makeChecks?.(automationWriter) ?? {
      run: async (check) => {
        calls.checks.push({ check: check.check, sha: check.sha, subject: check.subject, machineId: check.machineId })
        if (input.hangChecks === true && calls.checks.length === 1) return new Promise<never>(() => {})
        if (input.checkError !== undefined) throw input.checkError
        return { passed: true } as never
      },
      machineOf: (repo) => input.checkMachines?.[repo] ?? ('checkMachine' in input ? input.checkMachine : 'beta'),
      statuses: async () => input.statuses ?? [],
    },
    ...(input.checkLimitMs === undefined ? {} : { checkLimitMs: input.checkLimitMs }),
    ...(input.ciRerun === undefined ? {} : { ciRerun: input.ciRerun }),
    ...(input.collaboratorOf === undefined ? {} : { collaboratorOf: input.collaboratorOf }),
    warn: (line) => void calls.warnings.push(line),
  })
  return { runner, calls, automation, launches, github, issueOf, parkedOf }
}

const servers: Server[] = []
const links: AgentLink[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  for (const link of links) link.close()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

async function startLink(): Promise<{ link: AgentLink; port: number }> {
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 5000, log: () => {}, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  links.push(link)
  const { server, port } = await listenHub(createHubApp({ token: 'test-token', version: '1', link }))
  servers.push(server)
  return { link, port }
}

/** A WebSocket that speaks the agent side by hand: it names `check` and `check-abort`, answers an abort, and never answers a check. */
async function fakeAgent(port: number): Promise<{ inbox: Array<Record<string, unknown>>; socket: WebSocket }> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: 'Bearer test-token' } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  const inbox: Array<Record<string, unknown>> = []
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as Record<string, unknown>
    inbox.push(message)
    if (message.kind === 'check-abort') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: null, bootId: 'boot-1', lastSeq: 0, commandKinds: ['check', 'check-abort'] }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [] }))
  await new Promise((resolve) => setTimeout(resolve, 50))
  return { inbox, socket }
}

async function until<T>(read: () => T, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000
  for (;;) {
    const value = read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`condition not met; last value ${JSON.stringify(value)}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** docketship#5328: a per-branch answer as the batch probe's answer, asked branch by branch. */
const dirtyBranchesOf = (one: (probe: { repo: string; branch: string }) => Promise<boolean>) => async (probe: { repo: string; branches: string[] }): Promise<string[]> => {
  const dirty: string[] = []
  for (const branch of probe.branches) if (await one({ repo: probe.repo, branch })) dirty.push(branch)
  return dirty
}

const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }
const ruleRecords = (r: ReturnType<typeof rig>, rule: string) => r.automation.filter((a) => a.rule === rule).map((a) => [a.threadId, a.key, a.value])

describe('hub launch-class rules (docketship#2288)', () => {
  it('retries a story whose launch failed once, with the bridge `retry` record, and not again', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1)], launches: [failedLaunch('thr-1', storyKey(1), 'internal')] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: storyKey(1), op: 'retry', flags: undefined }])
    expect(ruleRecords(r, 'retry')).toEqual([['thr-1', storyKey(1), null]])
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })

  it('does nothing while the hub does not hold the lease, whatever the rules would pick', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1)], launches: [failedLaunch('thr-1', storyKey(1), 'internal')], holds: async () => false })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
    expect(r.automation).toEqual([])
  })

  it('stops the rules once the lease flips, before the next effect', async () => {
    let held = true
    const issues = [issueFacts(REPO, 1), issueFacts(REPO, 2)]
    const r = rig({ issues, launches: [failedLaunch('thr-1', storyKey(1), 'internal'), failedLaunch('thr-2', storyKey(2), 'internal')], holds: async () => held })
    const launch = r.calls.launch
    const original = launch.push.bind(launch)
    launch.push = (...items) => {
      held = false
      return original(...items)
    }
    await r.runner.pass()
    expect(launch).toHaveLength(1)
  })

  it('records a quota-lane for a thread that ended on a quota error and relaunches the story once with start-new', async () => {
    const credit = 'This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 5854.'
    const threadId = threadIdFor(storyKey(1), 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001')
    const r = rig({
      issues: [issueFacts(REPO, 1, { labels: ['approved'] })],
      threads: [threadFacts(threadId, { runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-10-09T11:00:00Z'), runId: null, error: credit }], messages: [] })],
      overflow: true,
    })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: storyKey(1), op: 'start-new', flags: undefined }])
    expect(r.automation.map((a) => [a.rule, a.threadId, a.key])).toEqual(expect.arrayContaining([['quota-lane', threadId, 'openrouter'], ['quota-relaunch', threadId, storyKey(1)]].filter(Boolean) as never))
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })

  it('dismisses a failed launch an open closing PR superseded, as `heal:superseded`, once', async () => {
    const r = rig({
      issues: [issueFacts(REPO, 1, { closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })],
      prs: [prSnapshot(REPO, 50, { closes: [storyKey(1)], headRef: 'story/1-x', createdAt: iso('2026-10-09T10:00:00Z'), checks: 'pending' })],
      launches: [failedLaunch('thr-1', storyKey(1), 'internal')],
    })
    await r.runner.pass()
    expect(r.calls.dismissed).toEqual([`${storyKey(1)} thr-1`])
    expect(ruleRecords(r, 'heal:superseded')).toEqual([[storyKey(1), 'internal', null]])
    await r.runner.pass()
    expect(r.calls.dismissed).toHaveLength(1)
  })

  // docketship#5041: Macbook's picker.db kept prediction#1782's failed 2026-11-04 launch after Studio's 2026-11-05 launch replaced it in the shared store.
  // The row reads only the newest launch, and the store's dismiss refuses another thread's record, so the repair changed nothing and ran again every 24 h.
  it('repairs nothing when the failed launch an open closing PR superseded is not the subject newest launch', async () => {
    const r = rig({
      issues: [issueFacts(REPO, 1, { closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })],
      prs: [prSnapshot(REPO, 50, { closes: [storyKey(1)], headRef: 'story/1-x', createdAt: iso('2026-10-09T10:00:00Z'), checks: 'pending' })],
      launches: [
        launchRecord('thr-old', storyKey(1), { errorCode: 'worktree', errorText: 'it failed', createdAt: iso('2026-10-09T08:00:00Z'), attemptedAt: iso('2026-10-09T08:00:00Z') }),
        launchRecord('thr-new', storyKey(1), { createdAt: iso('2026-10-09T09:00:00Z'), attemptedAt: iso('2026-10-09T09:00:00Z') }),
      ],
    })
    await r.runner.pass()
    expect(r.calls.dismissed).toEqual([])
    expect(ruleRecords(r, 'heal:superseded')).toEqual([])
  })

  it('sends a Fix launch for a red story PR once per head sha, with the `fix` record the bridge writes', async () => {
    const r = rig({
      issues: [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })],
      prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-1-a', closes: [storyKey(1)] })],
      policy: { [REPO]: AUTOSTART },
    })
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: false } }])
    expect(ruleRecords(r, 'fix')).toEqual([[prKey(50), 'sha-1-a', null]])
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toHaveLength(1)
  })

  it('sends a Fix launch for a red PR whose story went back to ready after an undelivered wake (docketship#4325)', async () => {
    const marker = { status: 'ready' as const, rawStatus: 'ready' as const, reason: UNDELIVERED_WAKE_REASON, until: null, confirmedAt: null }
    const r = rig({
      issues: [issueFacts(REPO, 1, { labels: ['approved'], marker, closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })],
      prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-1-a', closes: [storyKey(1)] })],
      policy: { [REPO]: AUTOSTART },
    })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: false } }])
  })

  // The hub log on Alpha repeated `start is not available on this row` for the same queued presses every pass.
  it.each([
    ['a row that does not offer start', new Conflict('start is not available on this row')],
    ['a row that does not exist', new NotFound('No row story:acme/widgets#5')],
  ])('drops a queued press once when its launch is refused for good (%s), and logs once', async (_name, error) => {
    const r = rig({ queue: [storyKey(5)], startNowError: error })
    await r.runner.pass()
    await r.runner.pass()
    expect(r.calls.startNow).toEqual([storyKey(5)])
    expect(r.calls.dropped).toEqual([storyKey(5)])
    expect(r.calls.warnings.filter((w) => w.includes(storyKey(5)))).toHaveLength(1)
  })

  it.each([
    ['a claim held by another holder', new Conflict(`${storyKey(5)} is being launched, so its queued Start cannot be launched now`)],
    ['a lapsed launch lease', new Conflict(`${storyKey(5)} was not launched: this hub no longer holds the launch lease`)],
    ['rows still loading', new Unavailable('rows still loading')],
    ['a plain error', new Error('socket hang up')],
  ])('keeps a queued press queued and retries it when the launch fails for %s', async (_name, error) => {
    const r = rig({ queue: [storyKey(5)], startNowError: error })
    await r.runner.pass()
    await r.runner.pass()
    expect(r.calls.startNow).toEqual([storyKey(5), storyKey(5)])
    expect(r.calls.dropped).toEqual([])
  })

  // Flux's promotion PRs (#1899, #1902, #1907) run pipecraft-promote/develop-to-prod-<version> into prod.
  it.each([
    ['pipecraft-promote/develop-to-main-1.2.0', 'main'],
    ['pipecraft-promote/develop-to-prod-0.88.7', 'prod'],
    ['develop', 'main'],
  ])('never picks a Fix for a promotion PR %s into %s, red or not', async (headRef, baseRef) => {
    const r = rig({
      prs: [prSnapshot(REPO, 60, { checks: 'failure', headSha: 'sha-promo', headRef, baseRef, closes: [] })],
      policy: { [REPO]: AUTOSTART },
    })
    await r.runner.pass()
    expect(r.calls.admits.filter((a) => a.includes(prKey(60)))).toEqual([])
    expect(r.calls.launch.filter((l) => l.key === prKey(60))).toEqual([])
  })

  it('runs done-check on a green PR head through the agent check, once, and skips a head that already has the status', async () => {
    const issues = [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })]
    const prs = [prSnapshot(REPO, 50, { checks: 'success', headSha: 'sha-green', closes: [storyKey(1)] })]
    const r = rig({ issues, prs, policy: { [REPO]: AUTOSTART } })
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks).toEqual([{ check: 'done-check', sha: 'sha-green', subject: prKey(50), machineId: 'beta' }])
    const done = rig({ issues, prs, policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'] })
    await done.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(done.calls.checks).toEqual([])
  })

  describe('docketship#4702: a done-check the merge lane waits on', () => {
    const issues = [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })]
    const prs = [prSnapshot(REPO, 50, { checks: 'success', headSha: 'sha-green', closes: [storyKey(1)] })]
    const record = (value: string | null, minutesAgo: number): AutomationRecord => ({ threadId: prKey(50), rule: 'done-check', key: 'sha-green', value, at: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString() })
    const finish = (minutesAgo: number): AutomationRecord => ({ ...record(null, minutesAgo), rule: 'done-check-finished' })
    const checksAfterPass = async (input: RigInput): Promise<ReturnType<typeof rig>> => {
      const r = rig({ issues, prs, policy: { [REPO]: AUTOSTART }, ...input })
      await r.runner.pass()
      await new Promise((resolve) => setTimeout(resolve, 10))
      return r
    }

    it('records a head that already has the status as finished, once, and runs nothing', async () => {
      const r = await checksAfterPass({ statuses: ['docketship/done-when'] })
      await r.runner.pass()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(r.calls.checks).toEqual([])
      expect(ruleRecords(r, 'done-check-finished')).toEqual([[prKey(50), 'sha-green', null]])
      expect(ruleRecords(r, 'done-check')).toEqual([])
    })

    it('runs again a done-check that left no result past the run limit, and records a status the lost run posted', async () => {
      for (const lost of [[record(null, 27)], [record(null, 60), record('failed', 27)]]) {
        expect((await checksAfterPass({ automation: lost })).calls.checks.map((c) => c.sha)).toEqual(['sha-green'])
        const posted = await checksAfterPass({ automation: lost, statuses: ['docketship/done-when'] })
        expect(posted.calls.checks).toEqual([])
        expect(ruleRecords(posted, 'done-check-finished')).toEqual([[prKey(50), 'sha-green', null]])
      }
    })

    it('runs a lost rerun again past the status the earlier run left', async () => {
      const r = await checksAfterPass({ automation: [record(null, 60), finish(59), record(null, 27)], statuses: ['docketship/done-when'] })
      expect(r.calls.checks.map((c) => c.sha)).toEqual(['sha-green'])
      expect(ruleRecords(r, 'done-check-finished')).toEqual([[prKey(50), 'sha-green', null]])
    })

    it('runs nothing while a run can still be live, after a finish, or after three starts', async () => {
      for (const automation of [
        [record(null, 25)],
        [record(null, 60), record('failed', 5)],
        [record(null, 60), finish(59)],
        [finish(59)],
        [record(null, 60), record('untrusted body', 59)],
        [record(null, 90), record(null, 60), record(null, 27)],
      ]) {
        expect((await checksAfterPass({ automation })).calls.checks).toEqual([])
      }
    })

    it('runs done-check on a head that is green under the repo check tiers while another check fails', async () => {
      const tiered = [prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-green', closes: [storyKey(1)], checkContexts: [{ name: 'unit', conclusion: 'SUCCESS', state: null }, { name: 'slow', conclusion: 'FAILURE', state: null }] })]
      const r = await checksAfterPass({ prs: tiered, policy: { [REPO]: { ...AUTOSTART, checks: { ready: ['unit'] } } } })
      expect(r.calls.checks.map((c) => c.sha)).toEqual(['sha-green'])
    })
  })

  it('docketship#3877: reruns done-check at a head whose body was judged untrusted once its author edits the body, past the statuses skip, and only once', async () => {
    const issues = [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })]
    const editedAt = '2026-11-15T03:34:28.000Z'
    const prs = [
      prSnapshot(REPO, 50, {
        checks: 'pending', headSha: 'sha-untrusted', closes: [storyKey(1)], author: 'dana-dev',
        pendingStatus: { name: 'docketship/done-when', since: '2026-11-15T03:19:34.000Z' }, bodyEdit: { at: editedAt, editor: { login: 'dana-dev', isBot: false } },
      }),
    ]
    const automation: AutomationRecord[] = [{ threadId: prKey(50), rule: 'done-check', key: 'sha-untrusted', value: 'untrusted body', at: '2026-11-15T03:19:34.000Z' }]
    const r = rig({ issues, prs, automation, policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'] })
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks).toEqual([{ check: 'done-check', sha: 'sha-untrusted', subject: prKey(50), machineId: 'beta' }])
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks).toHaveLength(1)
    const quiet = rig({ issues, prs: [{ ...prs[0]!, bodyEdit: { at: '2026-11-05T17:22:45.000Z', editor: { login: 'dana-dev', isBot: false } } }], automation, policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'] })
    await quiet.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(quiet.calls.checks).toEqual([])
  })

  describe('docketship#4701: a body edit after a successful done-check on a story branch', () => {
    const issues = [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })]
    // done-check wrote its start record, posted its status, and the docketship App edited the body a second later.
    const automation: AutomationRecord[] = [{ threadId: prKey(50), rule: 'done-check', key: 'sha-passed', value: null, at: '2026-11-27T03:52:13.000Z' }]
    const editedPr = (body: string) =>
      prSnapshot(REPO, 50, { checks: 'success', headSha: 'sha-passed', headRef: 'story/WIDGETS-1-widgets', body, bodyEdit: { at: '2026-11-27T03:52:15.000Z', editor: { login: 'docketship', isBot: true } } })
    const passTwice = async (body: string) => {
      const r = rig({ issues, prs: [editedPr(body)], automation, policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'] })
      for (let i = 0; i < 2; i += 1) {
        await r.runner.pass()
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      return r.calls.checks
    }

    it('runs done-check at that sha again, once, when the body names no issue any more', async () => {
      expect(await passTwice('A rewritten description.')).toEqual([{ check: 'done-check', sha: 'sha-passed', subject: prKey(50), machineId: 'beta' }])
    })

    it('starts no rerun when the edited body keeps its closing line', async () => {
      expect(await passTwice('A rewritten description.\n\nCloses #1')).toEqual([])
    })
  })

  it("docketship#4739: reruns done-check at a head whose done-when is red once the docketship App edits the PR body, past the statuses skip, and only once", async () => {
    const issues = [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })]
    const prs = [
      prSnapshot(REPO, 50, {
        checks: 'failure', headSha: 'sha-red', closes: [storyKey(1)], author: 'dana-dev', failingChecks: [{ name: 'docketship/done-when', signature: 'FAILURE' }],
        bodyEdit: { at: '2026-11-28T20:10:00.000Z', editor: { login: 'docketship', isBot: true } },
      }),
    ]
    const automation: AutomationRecord[] = [{ threadId: prKey(50), rule: 'done-check', key: 'sha-red', value: null, at: '2026-11-28T20:00:00.000Z' }]
    const r = rig({ issues, prs, automation, policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'] })
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks).toEqual([{ check: 'done-check', sha: 'sha-red', subject: prKey(50), machineId: 'beta' }])
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks).toHaveLength(1)
    const quiet = rig({ issues, prs: [{ ...prs[0]!, bodyEdit: { at: '2026-11-28T19:00:00.000Z', editor: { login: 'docketship', isBot: true } } }], automation, policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'] })
    await quiet.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(quiet.calls.checks).toEqual([])
  })

  it('docketship#4768: records the closing issue\'s Done-when on the run, and reruns the red head once that issue\'s Done-when is edited', async () => {
    const closingPrs = [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }]
    const story = (doneCheckDigest: string, over: Partial<IssueFacts> = {}): IssueFacts => issueFacts(REPO, 1, { labels: ['approved'], closingPrs, doneCheckDigest, ...over })
    const sent: string[] = []
    const makeChecks: NonNullable<RigInput['makeChecks']> = (writer) => {
      const check = createAgentCheck({
        link: { serves: () => true, checkOn: async (_machine, command) => { sent.push(command.sha); return { check: { passed: false, code: 1, sha: command.sha, description: '0 passed', comment: null, closingIssueNumbers: [1] } } }, checkAbortOn: async () => { throw new Error('no abort is sent') } },
        automation: writer, claims: null, newId: () => `cmd-${sent.length}-${Math.random()}`, now: () => NOW, every: () => () => undefined,
      })
      return { run: check.run, abort: check.abort, machineOf: () => 'beta', statuses: async () => [] }
    }
    const pass = async (r: ReturnType<typeof rig>): Promise<void> => {
      await r.runner.pass()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const green = [prSnapshot(REPO, 50, { checks: 'success', headSha: 'sha-spec', closes: [storyKey(1)] })]
    const first = rig({ issues: [story('before')], prs: green, policy: { [REPO]: AUTOSTART }, makeChecks })
    await pass(first)
    const runs = first.automation.filter((rec) => rec.rule === 'done-check' || rec.rule === 'done-check-finished')
    expect(runs.map((rec) => [rec.rule, rec.value, rec.doneWhen])).toEqual([['done-check', null, { [storyKey(1)]: 'before' }], ['done-check-finished', null, undefined]])

    const red = [prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-spec', closes: [storyKey(1)], failingChecks: [{ name: 'docketship/done-when', signature: 'FAILURE' }] })]
    const edited = { bodyEdit: { at: new Date(NOW.getTime() + 60_000).toISOString(), editor: { login: 'docketship', isBot: true } } }
    const same = rig({ issues: [story('before', edited)], prs: red, automation: runs, policy: { [REPO]: AUTOSTART }, makeChecks })
    await pass(same)
    expect(sent).toEqual(['sha-spec'])
    const fixed = rig({ issues: [story('after', edited)], prs: red, automation: runs, policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'], makeChecks })
    await pass(fixed)
    expect(sent).toEqual(['sha-spec', 'sha-spec'])
    expect(fixed.automation.filter((rec) => rec.rule === 'done-check').at(-1)?.doneWhen).toEqual({ [storyKey(1)]: 'after' })
  })

  it('docketship#4331: reruns done-check once at a head whose refusal another hub build wrote, with no body edit, and not at a refusal this build wrote', async () => {
    const issues = [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })]
    const prs = [prSnapshot(REPO, 50, { checks: 'pending', headSha: 'sha-untrusted', closes: [storyKey(1)], author: 'dana-dev', pendingStatus: { name: 'docketship/done-when', since: '2026-11-25T20:41:44.000Z' } })]
    const refusal = (value: string): AutomationRecord[] => [{ threadId: prKey(50), rule: 'done-check', key: 'sha-untrusted', value, at: '2026-11-25T20:41:44.000Z' }]
    const r = rig({ issues, prs, automation: refusal('untrusted body@build-a'), policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'], buildId: 'build-b' })
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks).toEqual([{ check: 'done-check', sha: 'sha-untrusted', subject: prKey(50), machineId: 'beta' }])
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks).toHaveLength(1)
    const same = rig({ issues, prs, automation: refusal('untrusted body@build-b'), policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'], buildId: 'build-b' })
    await same.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(same.calls.checks).toEqual([])
  })

  describe('docketship#3992: a done-check refusal that a trusted or collaborator edit clears', () => {
    const issues = [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })]
    const refusedAt = '2026-11-15T03:19:34.000Z'
    const editedAt = '2026-11-15T03:34:28.000Z'
    const pending = (login: string): PrSnapshot[] => [
      prSnapshot(REPO, 50, { checks: 'pending', headSha: 'sha-old', closes: [storyKey(1)], author: 'dana-dev', pendingStatus: { name: 'docketship/done-when', since: refusedAt }, bodyEdit: { at: editedAt, editor: { login, isBot: false } } }),
    ]
    const startOnly: AutomationRecord[] = [{ threadId: prKey(50), rule: 'done-check', key: 'sha-old', value: null, at: refusedAt }]
    const settle = async (): Promise<void> => await new Promise((resolve) => setTimeout(resolve, 10))

    it('reruns a head judged before #3877 (a null start record, done-when pending) once the author edits the body, and only once', async () => {
      const r = rig({ issues, prs: pending('dana-dev'), automation: startOnly, policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'] })
      await r.runner.pass()
      await settle()
      expect(r.calls.checks).toEqual([{ check: 'done-check', sha: 'sha-old', subject: prKey(50), machineId: 'beta' }])
      await r.runner.pass()
      await settle()
      expect(r.calls.checks).toHaveLength(1)
    })

    it('reruns a head after a collaborator the hub confirms edits the body, and asks GitHub about that login once', async () => {
      const asked: string[] = []
      const r = rig({ issues, prs: pending('Casey-Collab'), automation: startOnly, policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'], collaboratorOf: async (repo, login) => (asked.push(`${repo}/${login}`), true) })
      await r.runner.pass()
      await settle()
      expect(r.calls.checks).toEqual([{ check: 'done-check', sha: 'sha-old', subject: prKey(50), machineId: 'beta' }])
      await r.runner.pass()
      await settle()
      expect(asked).toEqual([`${REPO}/Casey-Collab`])
    })

    it('runs nothing when the collaborator lookup fails or says no, and when the hub has no lookup', async () => {
      for (const collaboratorOf of [async () => { throw new Error('gh api: 404 Not Found') }, async () => false, undefined]) {
        const r = rig({ issues, prs: pending('mallory'), automation: startOnly, policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'], ...(collaboratorOf === undefined ? {} : { collaboratorOf }) })
        await r.runner.pass()
        await settle()
        expect(r.calls.checks).toEqual([])
      }
    })

    it('asks no collaborator lookup for an edit the trust rule already covers', async () => {
      const asked: string[] = []
      const r = rig({ issues, prs: pending('dana-dev'), automation: startOnly, policy: { [REPO]: AUTOSTART }, statuses: ['docketship/done-when'], collaboratorOf: async (repo, login) => (asked.push(`${repo}/${login}`), true) })
      await r.runner.pass()
      await settle()
      expect(asked).toEqual([])
    })
  })

  it('waits five minutes before sending a done-check the agent refused, and warns about it once', async () => {
    // A refused run (BadRequest, NotFound, Conflict) writes no record and frees the claim, so the green head stayed a pick on every pass.
    const issues = [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })]
    const prs = [prSnapshot(REPO, 50, { checks: 'success', headSha: 'sha-green', closes: [storyKey(1)] })]
    let at = NOW.getTime()
    const r = rig({ issues, prs, policy: { [REPO]: AUTOSTART }, checkError: new NotFound('no checkout of acme/widgets'), clock: () => new Date(at) })
    const settle = async (): Promise<void> => void (await r.runner.pass(), await new Promise((resolve) => setTimeout(resolve, 10)))
    for (let pass = 0; pass < 3; pass += 1) {
      at += 30_000
      await settle()
    }
    expect(r.calls.checks).toHaveLength(1)
    expect(r.calls.warnings.filter((line) => line.includes('done-check'))).toHaveLength(1)
    at += 5 * 60_000
    await settle()
    expect(r.calls.checks).toHaveLength(2)
    expect(r.calls.warnings.filter((line) => line.includes('done-check'))).toHaveLength(1)
  })

  it('docketship#4742: a done-check run that has not replied on one machine does not hold back a green head in a repo on another machine', async () => {
    const other = 'acme/gadgets'
    const issues = [issueFacts(REPO, 1, { labels: ['approved'] }), issueFacts(other, 1, { labels: ['approved'] })]
    const prs = [
      prSnapshot(REPO, 50, { checks: 'success', headSha: 'sha-hung', closes: [storyKey(1)] }),
      prSnapshot(other, 60, { checks: 'success', headSha: 'sha-other', closes: [`story:${other}#1`] }),
    ]
    const r = rig({ issues, prs, policy: { [REPO]: AUTOSTART, [other]: AUTOSTART }, hangChecks: true, checkMachines: { [REPO]: 'beta', [other]: 'gamma' } })
    await r.runner.pass()
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks.map((c) => [c.sha, c.machineId])).toEqual([['sha-hung', 'beta'], ['sha-other', 'gamma']])
  })

  it('docketship#4742: the hub starts no second done-check on a machine that is already running one, across two repos and over two passes', async () => {
    const other = 'acme/gadgets'
    const issues = [issueFacts(REPO, 1, { labels: ['approved'] }), issueFacts(other, 1, { labels: ['approved'] })]
    const prs = [
      prSnapshot(REPO, 50, { checks: 'success', headSha: 'sha-hung', closes: [storyKey(1)] }),
      prSnapshot(other, 60, { checks: 'success', headSha: 'sha-second', closes: [`story:${other}#1`] }),
    ]
    const r = rig({ issues, prs, policy: { [REPO]: AUTOSTART, [other]: AUTOSTART }, hangChecks: true, checkMachine: 'beta' })
    await r.runner.pass()
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks.map((c) => [c.sha, c.machineId])).toEqual([['sha-hung', 'beta']])
  })

  it('docketship#2496: a done-check that outlasts its time limit writes a failed record, and the next green head starts on the next pass', async () => {
    const issues = [issueFacts(REPO, 1, { labels: ['approved'] }), issueFacts(REPO, 2, { labels: ['approved'] })]
    const prs = [
      prSnapshot(REPO, 50, { checks: 'success', headSha: 'sha-hung', closes: [storyKey(1)] }),
      prSnapshot(REPO, 51, { checks: 'success', headSha: 'sha-next', closes: [storyKey(2)] }),
    ]
    const r = rig({ issues, prs, policy: { [REPO]: AUTOSTART }, hangChecks: true, checkLimitMs: 20 })
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(ruleRecords(r, 'done-check').filter((rec) => rec[2] === 'failed')).toEqual([[prKey(50), 'sha-hung', 'failed']])
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks.map((c) => c.sha)).toEqual(['sha-hung', 'sha-next'])
  })

  it('docketship#3111: a done-check past its time limit whose failed record cannot be written warns, and no rejection goes unhandled', async () => {
    const unhandled: string[] = []
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason instanceof Error ? (reason.stack ?? reason.message) : String(reason))
    process.on('unhandledRejection', onUnhandled)
    try {
      const issues = [issueFacts(REPO, 1, { labels: ['approved'] })]
      const prs = [prSnapshot(REPO, 50, { checks: 'success', headSha: 'sha-hung', closes: [storyKey(1)] })]
      const r = rig({ issues, prs, policy: { [REPO]: AUTOSTART }, hangChecks: true, checkLimitMs: 20, rejectRecords: (record) => record.rule === 'done-check' })
      await r.runner.pass()
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(unhandled).toEqual([])
      expect(r.calls.warnings.filter((line) => line.includes("Stream isn't writeable"))).toEqual([`hub launch: done-check ${prKey(50)}: the failure was not recorded: Stream isn't writeable and enableOfflineQueue options is false`])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  // docketship#2855: the hub's limit fires before the agent's own (the agent's starts when the command arrives), so the hub names the run to the agent, which aborts it at once.
  it('docketship#2855: a done-check past the hub limit sends one abort command to the agent, and the agent\'s late internal reply adds no second failed record', async () => {
    const hub = await startLink()
    const agent = await fakeAgent(hub.port)
    const issues = [issueFacts(REPO, 1, { labels: ['approved'] })]
    const prs = [prSnapshot(REPO, 50, { checks: 'success', headSha: 'sha-hung', closes: [storyKey(1)] })]
    const r = rig({
      issues, prs, policy: { [REPO]: AUTOSTART }, checkLimitMs: 40,
      makeChecks: (automation) => {
        const check = createAgentCheck({ link: hub.link, automation, claims: null, newId: () => `cmd-${agent.inbox.length}`, now: () => NOW, every: () => () => undefined })
        return { run: check.run, abort: check.abort, machineOf: () => 'beta', statuses: async () => [] }
      },
    })
    await r.runner.pass()
    const aborts = await until(() => agent.inbox.filter((m) => m.kind === 'check-abort'), (found) => found.length > 0)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(agent.inbox.filter((m) => m.kind === 'check').map((m) => [m.check, m.repo, m.pr, m.sha])).toEqual([['done-check', REPO, 50, 'sha-hung']])
    expect(agent.inbox.filter((m) => m.kind === 'check-abort')).toEqual(aborts)
    expect(aborts.map((m) => [m.repo, m.pr, m.sha])).toEqual([[REPO, 50, 'sha-hung']])
    expect(ruleRecords(r, 'done-check').filter((rec) => rec[2] === 'failed')).toEqual([[prKey(50), 'sha-hung', 'failed']])
    // The agent aborts the run and its check reply arrives late, as `internal`.
    const sent = agent.inbox.find((m) => m.kind === 'check')
    agent.socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: sent?.requestId, ok: false, error: { code: 'internal', message: 'the done-check passed its limit and was aborted' } }))
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(ruleRecords(r, 'done-check').filter((rec) => rec[2] === 'failed')).toEqual([[prKey(50), 'sha-hung', 'failed']])
  })

  it('runs post-merge for a merge intent through the agent check on the machine that holds the checkout', async () => {
    const intent: AutomationRecord = { threadId: prKey(50), rule: 'post-merge-intent', key: 'merge-sha', value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/x' }), at: iso('2026-10-09T11:00:00Z') }
    const r = rig({ automation: [intent] })
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks).toEqual([{ check: 'post-merge', sha: 'merge-sha', subject: prKey(50), machineId: 'beta' }])
    const none = rig({ automation: [intent], checkMachine: undefined })
    await none.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(none.calls.checks).toEqual([])
  })

  it('sends a post-merge run that waited on the deploy again an hour later, however many times it has waited (#4415)', async () => {
    const intent: AutomationRecord = { threadId: prKey(50), rule: 'post-merge-intent', key: 'merge-sha', value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/x' }), at: iso('2026-10-09T11:00:00Z') }
    const record = (value: string | null): AutomationRecord => ({ threadId: prKey(50), rule: 'post-merge', key: 'merge-sha', value, at: NOW.toISOString() })
    const waited = [record(null), record('waiting')]
    let at = NOW.getTime() + 30 * 60_000
    const r = rig({ automation: [intent, ...waited, ...waited, ...waited], clock: () => new Date(at) })
    const settle = async (): Promise<void> => void (await r.runner.pass(), await new Promise((resolve) => setTimeout(resolve, 10)))
    await settle()
    expect(r.calls.checks).toEqual([])
    at = NOW.getTime() + 4 * 60 * 60_000
    await settle()
    expect(r.calls.checks).toEqual([{ check: 'post-merge', sha: 'merge-sha', subject: prKey(50), machineId: 'beta' }])
    expect(r.calls.comments).toEqual([])
    expect(r.calls.labels).toEqual([])
  })

  it('retries a post-merge run whose claim is held no sooner than five minutes later, and warns about it once', async () => {
    // Live, 2026-11-20: a run that lost its agent leaves its 20-minute claim, so each later pass threw a Conflict with no record and warned again, 348 times for one sha.
    const intent: AutomationRecord = { threadId: prKey(50), rule: 'post-merge-intent', key: 'merge-sha', value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/x' }), at: iso('2026-10-09T11:00:00Z') }
    let at = NOW.getTime()
    const r = rig({ automation: [intent], checkError: new Conflict('A check of acme/widgets#50 at merge-s is running or finished'), clock: () => new Date(at) })
    const settle = async (): Promise<void> => void (await r.runner.pass(), await new Promise((resolve) => setTimeout(resolve, 10)))
    for (let pass = 0; pass < 4; pass += 1) {
      at += 30_000
      await settle()
    }
    expect(r.calls.checks).toHaveLength(1)
    expect(r.calls.warnings.filter((line) => line.includes('post-merge'))).toHaveLength(1)
    at += 5 * 60_000
    await settle()
    expect(r.calls.checks).toHaveLength(2)
    expect(r.calls.warnings.filter((line) => line.includes('post-merge'))).toHaveLength(1)
  })

  it('escalates a post-merge intent with three failed runs: the bridge comment, needs-decision on each closing story, and one `escalated` record', async () => {
    const intent: AutomationRecord = { threadId: prKey(50), rule: 'post-merge-intent', key: 'merge-sha', value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/x' }), at: iso('2026-10-09T11:00:00Z') }
    const run = (value: string | null): AutomationRecord => ({ threadId: prKey(50), rule: 'post-merge', key: 'merge-sha', value, at: iso('2026-10-09T11:30:00Z') })
    const r = rig({ automation: [intent, run(null), run('failed'), run(null), run('failed'), run(null), run('failed')] })
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks).toEqual([])
    expect(r.calls.comments).toEqual([{ repo: REPO, pr: 50, body: 'docketship post-merge: 3 failed runs at `merge-sha`; the story parks as needs-decision (no reopen, no revert).' }])
    expect(r.calls.labels).toEqual([`${storyKey(7)} needs-decision`, `${storyKey(8)} needs-decision`])
    expect(ruleRecords(r, 'post-merge').filter((x) => x[2] === 'escalated')).toEqual([[prKey(50), 'merge-sha', 'escalated']])
    for (const n of [7, 8]) {
      expect(r.parkedOf(n)).toHaveLength(1)
      expectQuestion(r.parkedOf(n)[0]!, ['acme/widgets#50', 'merge-sha', '3 failed runs'])
      expectBodyBeforeLabel(r.github, n)
    }
    await r.runner.pass()
    expect(r.calls.comments).toHaveLength(1)
    expect(r.parkedOf(7)).toHaveLength(1)
  })

  it('adds a new open question to a story whose older questions are all answered, so label sync keeps the hold (docketship#4318)', async () => {
    const intent: AutomationRecord = { threadId: prKey(50), rule: 'post-merge-intent', key: 'merge-sha', value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/x' }), at: iso('2026-10-09T11:00:00Z') }
    const start: AutomationRecord = { threadId: prKey(50), rule: 'post-merge', key: 'merge-sha', value: null, at: iso('2026-10-09T11:30:00Z') }
    const r = rig({ automation: [intent, start, start, start] })
    r.issueOf(7).body = 'Story body.\n\n## Parked\n\n- Which key?\n  - Answer: the old one.\n\n## RESUME\n\nPhase: BUILD\n'
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.parkedOf(7)).toHaveLength(1)
    expect(r.issueOf(7).body).toContain('- Which key?\n  - Answer: the old one.')
    expect(r.issueOf(7).body.indexOf('merge-sha')).toBeLessThan(r.issueOf(7).body.indexOf('## RESUME'))
  })

  it('writes the question on a second try after one failed write, so label sync keeps the hold (docketship#4318)', async () => {
    const intent: AutomationRecord = { threadId: prKey(50), rule: 'post-merge-intent', key: 'merge-sha', value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/x' }), at: iso('2026-10-09T11:00:00Z') }
    const start: AutomationRecord = { threadId: prKey(50), rule: 'post-merge', key: 'merge-sha', value: null, at: iso('2026-10-09T11:30:00Z') }
    const r = rig({ automation: [intent, start, start, start] })
    r.issueOf(7).body = '## Parked\n\n- Which key?\n  - Answer: the old one.\n'
    let failures = 1
    r.github.beforeWrite = () => {
      const call = r.github.calls.at(-1) ?? []
      if (failures > 0 && call.includes('PATCH') && call.includes(`repos/${REPO}/issues/7`)) {
        failures -= 1
        throw new Error('gh: HTTP 502')
      }
    }
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.parkedOf(7)).toHaveLength(1)
    expect(r.calls.warnings.filter((line) => line.includes('HTTP 502'))).toEqual([])
  })

  it('still labels a story whose question could not be written, and warns (docketship#4318)', async () => {
    const intent: AutomationRecord = { threadId: prKey(50), rule: 'post-merge-intent', key: 'merge-sha', value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/x' }), at: iso('2026-10-09T11:00:00Z') }
    const start: AutomationRecord = { threadId: prKey(50), rule: 'post-merge', key: 'merge-sha', value: null, at: iso('2026-10-09T11:30:00Z') }
    const r = rig({ automation: [intent, start, start, start] })
    r.github.failPatch.set(7, 'gh: HTTP 502')
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.github.calls.some((c) => c.includes('repos/acme/widgets/issues/7/labels') && c.includes('labels[]=needs-decision'))).toBe(true)
    expect(r.calls.warnings.filter((line) => line.includes('HTTP 502'))).toHaveLength(1)
  })

  it('writes a Parked question when it parks a story after three wakes that changed nothing (docketship#4318)', async () => {
    const wake = (at: string): AutomationRecord => ({ threadId: 't1', rule: 'wake', key: prKey(50), value: 'failure|MERGEABLE|abc123def456', at: iso(at) })
    const r = rig({
      issues: [issueFacts(REPO, 1, { labels: ['approved'] })],
      prs: [prSnapshot(REPO, 50, { closes: [storyKey(1)] as never })],
      automation: [wake('2026-10-09T09:00:00Z'), wake('2026-10-09T10:00:00Z'), wake('2026-10-09T11:00:00Z')],
    })
    await r.runner.pass()
    expect(ruleRecords(r, 'wake-parked')).toEqual([['t1', 'abc123def456', storyKey(1)]])
    expect(r.calls.labels).toEqual([`${storyKey(1)} needs-decision`])
    expect(r.parkedOf(1)).toHaveLength(1)
    expectQuestion(r.parkedOf(1)[0]!, ['t1', 'abc123def456', '3 times'])
    expectBodyBeforeLabel(r.github, 1)
  })

  it('escalates a sha with three started runs and no outcome the same way', async () => {
    const intent: AutomationRecord = { threadId: prKey(50), rule: 'post-merge-intent', key: 'merge-sha', value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/x' }), at: iso('2026-10-09T11:00:00Z') }
    const start: AutomationRecord = { threadId: prKey(50), rule: 'post-merge', key: 'merge-sha', value: null, at: iso('2026-10-09T11:30:00Z') }
    const r = rig({ automation: [intent, start, start, start] })
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.calls.checks).toEqual([])
    expect(r.calls.comments).toEqual([{ repo: REPO, pr: 50, body: 'docketship post-merge: 3 runs started and never recorded an outcome at `merge-sha`; the story parks as needs-decision (no reopen, no revert).' }])
    expect(r.calls.labels).toEqual([`${storyKey(7)} needs-decision`, `${storyKey(8)} needs-decision`])
    expect(ruleRecords(r, 'post-merge').filter((x) => x[2] === 'escalated')).toHaveLength(1)
    expectQuestion(r.parkedOf(7)[0]!, ['3 runs started and never recorded an outcome', 'merge-sha'])
  })

  // docketship#4620: three starts whose replies were lost, on a merge sha whose check did pass.
  describe('three starts with no outcome and a done-when status on the merge sha (docketship#4620)', () => {
    const SHA = 'd'.repeat(40)
    const intent: AutomationRecord = { threadId: prKey(50), rule: 'post-merge-intent', key: SHA, value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/x' }), at: iso('2026-10-09T10:00:00Z') }
    const start = (at: string): AutomationRecord => ({ threadId: prKey(50), rule: 'post-merge', key: SHA, value: null, at: iso(at) })
    const starts = [start('2026-10-09T10:00:00Z'), start('2026-10-09T10:50:00Z'), start('2026-10-09T11:40:00Z')]
    const doneWhen = (createdAt: string) => [{ context: 'docketship/done-when', state: 'success', description: '1 passed', targetUrl: null, createdAt, updatedAt: createdAt }]
    const proofRig = (read: () => Promise<ReturnType<typeof doneWhen>>) => {
      const claims = createMemoryStateStore()
      const r = rig({
        automation: [intent, ...starts],
        makeChecks: (automation) => {
          const check = createAgentCheck({ link: { serves: () => false, checkOn: async () => { throw new Error('no run is sent') }, checkAbortOn: async () => { throw new Error('no abort is sent') } }, automation, claims, newId: () => 'ok-1', now: () => NOW, every: () => () => undefined, commitStatuses: read })
          return { run: check.run, abort: check.abort, proven: check.proven, machineOf: () => 'beta', statuses: async () => [] }
        },
      })
      return { r, claims }
    }
    const pass = async (r: ReturnType<typeof rig>) => { await r.runner.pass(); await new Promise((resolve) => setTimeout(resolve, 10)) }

    it('records ok, with no parking comment and no needs-decision, when the success status is newer than the first start', async () => {
      // Newer than the first start and older than the last: the first run passed and its reply was lost.
      const { r, claims } = proofRig(async () => doneWhen('2026-10-09T10:00:03Z'))
      await pass(r)
      await pass(r)
      expect(ruleRecords(r, 'post-merge').map((x) => x[2])).toEqual([null, null, null, 'ok'])
      expect(await claims.get(verifyClaimKey(REPO, 50, SHA))).toMatchObject({ done: true })
      expect(r.calls.comments).toEqual([])
      expect(r.calls.labels).toEqual([])
    })

    it('parks as before when the status is older than the first start', async () => {
      const { r } = proofRig(async () => doneWhen('2026-10-09T09:59:00Z'))
      await pass(r)
      expect(ruleRecords(r, 'post-merge').map((x) => x[2])).toEqual([null, null, null, 'escalated'])
      expect(r.calls.comments).toHaveLength(1)
      expect(r.calls.labels).toEqual([`${storyKey(7)} needs-decision`, `${storyKey(8)} needs-decision`])
    })

    it('parks nothing while the status cannot be read, and warns', async () => {
      const { r } = proofRig(async () => { throw new Error('gh: HTTP 502') })
      await pass(r)
      await pass(r)
      expect(ruleRecords(r, 'post-merge').map((x) => x[2])).toEqual([null, null, null])
      expect(r.calls.comments).toEqual([])
      expect(r.calls.labels).toEqual([])
      expect(r.calls.warnings.filter((line) => line.includes('HTTP 502'))).toHaveLength(1)
    })
  })

  // docketship#4778: a run with no item posts no status, so three lost replies leave nothing that proves a pass.
  describe('three starts with no outcome and no done-when status (docketship#4778)', () => {
    const SHA = 'e'.repeat(40)
    const intent: AutomationRecord = { threadId: prKey(50), rule: 'post-merge-intent', key: SHA, value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/x' }), at: iso('2026-10-09T10:00:00Z') }
    const start = (at: string): AutomationRecord => ({ threadId: prKey(50), rule: 'post-merge', key: SHA, value: null, at: iso(at) })
    const automation = [intent, start('2026-10-09T10:00:00Z'), start('2026-10-09T10:50:00Z'), start('2026-10-09T11:40:00Z')]
    const lostRig = (input: RigInput) =>
      rig({
        ...input,
        automation,
        makeChecks: (writer) => {
          const check = createAgentCheck({ link: { serves: () => false, checkOn: async () => { throw new Error('no run is sent') }, checkAbortOn: async () => { throw new Error('no abort is sent') } }, automation: writer, claims: null, newId: () => 'ok-1', now: () => NOW, every: () => () => undefined, commitStatuses: async () => [] })
          return { run: check.run, abort: check.abort, proven: check.proven, machineOf: () => 'beta', statuses: async () => [] }
        },
      })
    const pass = async (r: ReturnType<typeof rig>) => { await r.runner.pass(); await new Promise((resolve) => setTimeout(resolve, 10)) }
    const outcomes = (r: ReturnType<typeof rig>) => ruleRecords(r, 'post-merge').map((x) => x[2])
    const fixThreads = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.op === 'thread-on-this' && l.flags?.text?.includes(SHA))

    it('closes the intent of a merge whose closing stories have no cmd: or journey: item, with no label, comment or fix thread', async () => {
      const r = lostRig({ policy: { [REPO]: AUTOSTART }, postMergeBody: () => NO_ITEM_BODY })
      await pass(r)
      await pass(r)
      expect(outcomes(r)).toEqual([null, null, null, 'none'])
      expect(r.calls.labels).toEqual([])
      expect(r.calls.comments).toEqual([])
      expect(fixThreads(r)).toEqual([])
    })

    it('reads the PR body when the merge closes no story, and closes the intent when it has no item', async () => {
      const read: number[] = []
      const r = lostRig({ closes: [], postMergeBody: (n) => (read.push(n), NO_ITEM_BODY) })
      await pass(r)
      expect(read).toEqual([50])
      expect(outcomes(r)).toEqual([null, null, null, 'none'])
      expect(r.calls.comments).toEqual([])
    })

    it.each([
      ['cmd:', CMD_BODY],
      ['journey:', '## Done when\n\n- `journey:` rows/open\n'],
    ])('still escalates when one closing story has a %s item', async (_tag, body) => {
      const r = lostRig({ postMergeBody: (n) => (n === 8 ? body : NO_ITEM_BODY) })
      await pass(r)
      expect(outcomes(r)).toEqual([null, null, null, 'escalated'])
      expect(r.calls.labels).toEqual([`${storyKey(7)} needs-decision`, `${storyKey(8)} needs-decision`])
      expect(r.calls.comments).toHaveLength(1)
    })

    it('starts the fix thread in an autostart repo when a closing story has a cmd: item', async () => {
      const r = lostRig({ policy: { [REPO]: AUTOSTART } })
      await pass(r)
      expect(fixThreads(r)).toHaveLength(1)
      expect(outcomes(r)).toEqual([null, null, null, 'escalated'])
    })

    it('parks nothing while a closing story cannot be read, and warns', async () => {
      const r = lostRig({ postMergeBody: () => { throw new Error('gh: HTTP 502') } })
      await pass(r)
      await pass(r)
      expect(outcomes(r)).toEqual([null, null, null])
      expect(r.calls.labels).toEqual([])
      expect(r.calls.comments).toEqual([])
      expect(r.calls.warnings.filter((line) => line.includes('HTTP 502'))).toHaveLength(1)
    })
  })

  // docketship#4797: a deployed merge whose red items all read a variable the runner lacks gets one story comment, and no fix thread, park or second run.
  describe('a post-merge run whose red items all read an unset variable (docketship#4797)', () => {
    const SHA = 'f'.repeat(40)
    const intent: AutomationRecord = { threadId: prKey(50), rule: 'post-merge-intent', key: SHA, value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/x' }), at: iso('2026-10-09T10:00:00Z') }
    const ITEM = '`cmd:` post-deploy `psql "$DATABASE_URL" -tAc "select 0"` prints 0'
    const REASON = "the command reads $DATABASE_URL, which is not set in the done-check runner's environment"
    const report = { passed: false, code: 1, sha: SHA, description: '0 passed, 0 failed, 1 unrunnable of 1', comment: null, closingIssueNumbers: [7], postDeployOnly: true, unsetVariableItems: [{ item: ITEM, reason: REASON }] }
    const unsetRig = (input: RigInput = {}) => {
      const sent: string[] = []
      const r = rig({
        policy: { [REPO]: AUTOSTART },
        closes: [7],
        automation: [intent],
        ...input,
        makeChecks: (writer) => {
          let ids = 0
          const check = createAgentCheck({ link: { serves: () => true, checkOn: async (_machine, payload) => (sent.push(payload.sha), { check: report }) as never, checkAbortOn: async () => { throw new Error('no abort is sent') } }, automation: writer, claims: createMemoryStateStore(), newId: () => `unset-${(ids += 1)}`, now: () => NOW, every: () => () => undefined })
          return { run: check.run, abort: check.abort, proven: check.proven, machineOf: () => 'beta', statuses: async () => [] }
        },
      })
      return { r, sent }
    }
    const threePasses = async (r: ReturnType<typeof rig>) => {
      for (let n = 0; n < 4; n += 1) {
        await r.runner.pass()
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }

    it('sends one run, starts no fix thread, parks nothing and writes one story comment that names the item and the variable', async () => {
      const { r, sent } = unsetRig()
      await threePasses(r)
      expect(sent).toEqual([SHA])
      expect(r.calls.launch.filter((l) => l.op === 'thread-on-this')).toEqual([])
      expect(r.calls.labels).toEqual([])
      expect(r.parkedOf(7)).toEqual([])
      expect(r.calls.comments).toEqual([])
      expect(r.calls.notes.map((n) => [n.repo, n.number])).toEqual([[REPO, 7]])
      const { body, marker } = r.calls.notes[0]!
      for (const part of [ITEM, REASON, SHA, 'acme/widgets#50']) expect(body).toContain(part)
      expect(body).toContain(marker)
      expect(ruleRecords(r, 'post-merge').map((x) => x[2])).toEqual([null, 'unset-variable', 'escalated'])
    })

    it('writes the comment on the PR when it closes no story', async () => {
      const { r } = unsetRig({ closes: [] })
      await threePasses(r)
      expect(r.calls.notes.map((n) => n.number)).toEqual([50])
    })

    it('needs no free thread slot and no autostart', async () => {
      const { r } = unsetRig({ policy: {} })
      await threePasses(r)
      expect(r.calls.notes).toHaveLength(1)
      expect(r.calls.labels).toEqual([])
    })

    it('keeps the sha open while the comment cannot be written, and warns', async () => {
      const { r, sent } = unsetRig({ noteError: new Error('gh: HTTP 502') })
      await threePasses(r)
      expect(sent).toEqual([SHA])
      expect(ruleRecords(r, 'post-merge').map((x) => x[2])).toEqual([null, 'unset-variable'])
      expect(r.calls.launch.filter((l) => l.op === 'thread-on-this')).toEqual([])
      expect(r.calls.warnings.filter((line) => line.includes('HTTP 502'))).toHaveLength(1)
    })
  })

  it('docketship#4797: the hub writes a note once, as an issue comment, and not again while a comment holds its marker', async () => {
    const posted: string[] = []
    const calls: string[][] = []
    const gh = createPostMergeGh({
      run: async (args) => {
        calls.push([...args])
        if (args.includes('--paginate')) return { stdout: ['an older comment', ...posted].map((body) => JSON.stringify(body)).join('\n'), stderr: '' }
        posted.push(args.at(-1)!.replace(/^body=/, ''))
        return { stdout: '{}', stderr: '' }
      },
    })
    const note = '<!-- docketship:post-merge-unset x -->\nthe note'
    await gh.noteOnce(REPO, 7, '<!-- docketship:post-merge-unset x -->', note)
    await gh.noteOnce(REPO, 7, '<!-- docketship:post-merge-unset x -->', note)
    expect(posted).toEqual([note])
    expect(calls.filter((c) => !c.includes('--paginate'))).toEqual([['api', 'repos/acme/widgets/issues/7/comments', '-f', `body=${note}`]])
  })

  it('docketship#4778: the hub reads a merge\'s own-repo closing stories and each body as gh reports them', async () => {
    const calls: string[][] = []
    const ref = (number: number, name: string) => ({ number, repository: { name, owner: { login: 'Acme' } } })
    const gh = createPostMergeGh({
      run: async (args) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ closingIssuesReferences: [ref(7, 'widgets'), ref(9, 'gadgets')] }), stderr: '' }
        return { stdout: JSON.stringify({ body: args[1] === 'repos/acme/widgets/issues/7' ? CMD_BODY : null }), stderr: '' }
      },
    })
    expect(await gh.closingStories(REPO, 50)).toEqual([7])
    expect(await gh.body(REPO, 7)).toBe(CMD_BODY)
    expect(await gh.body(REPO, 50)).toBe('')
    await gh.comment(REPO, 50, 'hello')
    expect(calls.at(-1)).toEqual(['pr', 'comment', '50', '--repo', REPO, '--body', 'hello'])
  })

  it('verifies an epic when its last child closes, once, with the `epic-verify` record', async () => {
    const key = `epic:${REPO}#1`
    const marker = { status: 'blocked' as const, rawStatus: 'blocked', reason: 'WAITING ON #children (thread old)', until: null, confirmedAt: '2026-10-08T00:00:00Z', refs: [`${REPO}#2`, `${REPO}#3`] }
    const epic = issueFacts(REPO, 1, { key, kind: 'epic', marker, labels: ['approved'], epicChildren: { problems: [] }, children: [{ ref: `${REPO}#2`, state: 'closed' }, { ref: `${REPO}#3`, state: 'closed' }] } as never)
    const r = rig({ issues: [epic] })
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'verify').map((l) => l.key)).toEqual([key])
    expect(ruleRecords(r, 'epic-verify')).toHaveLength(1)
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'verify')).toHaveLength(1)
  })

  describe('a story with no thread whose stored brief breaks the Recommendation rule (docketship#3583)', () => {
    // The Recommendation opens with "Keep it" but the marked option is "Move it"; the #3457 nudge needs a thread, and this story has none.
    const brief = (recommendation: string) => ({ head: null, parts: { what: 'w', why: 'y', evidence: 'e', recommendation, options: '- Keep it: stays\n- Move it (Recommended): moves' } })
    const BAD = brief('Keep it, because it is small.')
    const GOOD = brief('Move it (Recommended), because the client owns backoff.')
    const asked = { labels: ['approved', 'needs-decision'], parked: ['Which option?'] }

    it('starts one rewrite thread with the failed rules and the brief post command, and not a second for the same brief', async () => {
      const r = rig({ issues: [issueFacts(REPO, 1, { ...asked, brief: BAD })] })
      await r.runner.pass()
      const sent = r.calls.launch.filter((l) => l.op === 'thread-on-this')
      expect(sent.map((l) => l.key)).toEqual([storyKey(1)])
      expect(sent[0]?.flags?.text).toMatch(/breaks a rule/)
      expect(sent[0]?.flags?.text).toContain(`${REPO} 1 --file <path>`)
      expect(ruleRecords(r, 'brief-rewrite')).toHaveLength(1)
      await r.runner.pass()
      expect(r.calls.launch.filter((l) => l.op === 'thread-on-this')).toHaveLength(1)
    })

    it('starts nothing for a brief that passes or a story with no brief', async () => {
      const passing = rig({ issues: [issueFacts(REPO, 1, { ...asked, brief: GOOD })] })
      await passing.runner.pass()
      const none = rig({ issues: [issueFacts(REPO, 2, asked)] })
      await none.runner.pass()
      expect([...passing.calls.launch, ...none.calls.launch].filter((l) => l.op === 'thread-on-this')).toEqual([])
    })

    it('leaves a story whose thread is running to the #3457 nudge, which a thread can receive', async () => {
      const threadId = threadIdFor(storyKey(1), 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001')
      const running = threadFacts(threadId, { runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-10-09T11:00:00Z'), runId: 'run-1', error: null }], messages: [] })
      const r = rig({ issues: [issueFacts(REPO, 1, { ...asked, brief: BAD })], threads: [running] })
      await r.runner.pass()
      expect(r.calls.launch.filter((l) => l.op === 'thread-on-this')).toEqual([])
      expect(ruleRecords(r, 'brief-rewrite')).toEqual([])
    })

    it('starts a second thread when the rewritten brief still breaks a rule, since that brief is a new one', async () => {
      const r = rig({ issues: [issueFacts(REPO, 1, { ...asked, brief: BAD })] })
      await r.runner.pass()
      const later = rig({ issues: [issueFacts(REPO, 1, { ...asked, brief: brief('Keep it, because the client owns backoff.') })], automation: r.automation })
      await later.runner.pass()
      expect(later.calls.launch.filter((l) => l.op === 'thread-on-this')).toHaveLength(1)
      expect(ruleRecords(later, 'brief-rewrite')).toHaveLength(2)
    })
  })

  describe('an idle story whose parked question is not owner-only (reqts/parked-answer-pass.md)', () => {
    const asked = { labels: ['approved', 'needs-decision'], parked: ['Which backoff should the retry use, 1 s or 2 s?'] }
    const ANSWER_TEXT = 'This question is not on the owner-only list, so it is yours to decide. Take the default the question names (or, if it names none, the narrowest reversible option that meets the Done-when), record the choice and the alternative you turned down under `## Guesses` in the story\'s issue, remove the question from `## Parked`, and carry on building the story.'

    it('starts one answer launch with the spec text and writes one `parked-answer` record, and a second pass starts none', async () => {
      const r = rig({ issues: [issueFacts(REPO, 1, asked)], policy: { [REPO]: AUTOSTART } })
      await r.runner.pass()
      const sent = r.calls.launch.filter((l) => l.op === 'answer-with-text')
      expect(sent.map((l) => l.key)).toEqual([storyKey(1)])
      expect(sent[0]?.flags?.text).toBe(ANSWER_TEXT)
      expect(ruleRecords(r, 'parked-answer')).toHaveLength(1)
      expect(ruleRecords(r, 'parked-answer')[0]?.slice(0, 1)).toEqual([storyKey(1)])
      expect(ruleRecords(r, 'parked-answer')[0]?.[2]).toBe('launched')
      await r.runner.pass()
      expect(r.calls.launch.filter((l) => l.op === 'answer-with-text')).toHaveLength(1)
    })

    it('launches a question again after the repo owner-only rules change, once per version (reqts/owner-only-rule-version.md)', async () => {
      const QUESTION = asked.parked[0]!
      // The record an earlier hub wrote for this question under the default rules.
      const spent: AutomationRecord = { threadId: storyKey(1), rule: 'parked-answer', key: questionFingerprint(QUESTION, ruleVersionOf(undefined)), value: 'launched', at: '2026-11-15T10:00:00.000Z' } as AutomationRecord
      const same = rig({ issues: [issueFacts(REPO, 1, asked)], policy: { [REPO]: { ...AUTOSTART, answerRuleVersion: ruleVersionOf(undefined) } }, automation: [spent] })
      await same.runner.pass()
      expect(same.calls.launch.filter((l) => l.op === 'answer-with-text' && l.flags?.text === ANSWER_TEXT)).toEqual([])
      const changed = rig({ issues: [issueFacts(REPO, 1, asked)], policy: { [REPO]: { ...AUTOSTART, answerOwnerOnly: ['spend', 'secret'], answerRuleVersion: ruleVersionOf(['spend', 'secret']) } }, automation: [spent] })
      await changed.runner.pass()
      expect(changed.calls.launch.filter((l) => l.op === 'answer-with-text' && l.flags?.text === ANSWER_TEXT).map((l) => l.key)).toEqual([storyKey(1)])
      expect(ruleRecords(changed, 'parked-answer')).toHaveLength(2)
      await changed.runner.pass()
      expect(changed.calls.launch.filter((l) => l.op === 'answer-with-text' && l.flags?.text === ANSWER_TEXT)).toHaveLength(1)
    })

    it('starts nothing for an owner-only question, a repo outside autostart, or a repo with no autostart policy', async () => {
      const owner = rig({ issues: [issueFacts(REPO, 1, { ...asked, parked: ['Buy the larger plan for $200 a month?'] })], policy: { [REPO]: AUTOSTART } })
      await owner.runner.pass()
      const none = rig({ issues: [issueFacts(REPO, 2, asked)] })
      await none.runner.pass()
      // The owner-only question gets the `recommendation-write` launch instead (reqts/no-invented-pick.md); only the repo outside autostart starts nothing.
      expect(none.calls.launch.filter((l) => l.op === 'answer-with-text')).toEqual([])
      expect(owner.calls.launch.filter((l) => l.op === 'answer-with-text').every((l) => l.flags?.text !== ANSWER_TEXT)).toBe(true)
      expect([...ruleRecords(owner, 'parked-answer'), ...ruleRecords(none, 'parked-answer')]).toEqual([])
    })
  })

  describe('an idle issue no open epic lists (reqts/adopt-orphan-issues.md)', () => {
    const ADOPT_TEXT = "This issue belongs to no epic. Add it as a GitHub sub-issue of the open epic in this repo whose goal it serves (a line under an epic's ## Stories does not count), and say which epic and why in one comment on this issue. If no open epic fits, file a proposed epic that would hold it, link the issue under it as a GitHub sub-issue, and stop. Do not change the issue's other labels or start building it."
    const adopted = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.op === 'thread-on-this' && l.flags?.text === ADOPT_TEXT)

    it('starts one thread-on-this launch for an on-hold orphan with the spec text and writes one `adopt-orphan` record, and a second pass starts none', async () => {
      const r = rig({ issues: [issueFacts(REPO, 1, { labels: ['approved', 'on-hold'] })], policy: { [REPO]: AUTOSTART }, orphans: true })
      await r.runner.pass()
      expect(adopted(r).map((l) => l.key)).toEqual([storyKey(1)])
      expect(ruleRecords(r, 'adopt-orphan')).toEqual([[storyKey(1), storyKey(1), 'launched']])
      await r.runner.pass()
      expect(adopted(r)).toHaveLength(1)
    })

    it('starts one launch for an unlabelled parent and its three idle sub-issues, and none on a later pass or after the launched member leaves the list', async () => {
      const subs = [2, 3, 4].map((n) => issueFacts(REPO, n, { labels: ['approved', 'on-hold'] }))
      const parent = issueFacts(REPO, 1, { labels: ['approved', 'on-hold'], children: subs.map((i) => ({ ref: `${REPO}#${i.number}`, state: i.state })) })
      const r = rig({ issues: [parent, ...subs], policy: { [REPO]: AUTOSTART }, orphans: true })
      const threads = () => r.calls.launch.filter((l) => l.op === 'thread-on-this')
      await r.runner.pass()
      expect(threads().map((l) => l.key)).toEqual([storyKey(2)])
      expect(threads()[0]?.flags?.text).toContain(`This issue's GitHub parent is ${REPO}#1`)
      expect(ruleRecords(r, 'adopt-orphan')).toEqual([[storyKey(2), storyKey(1), 'launched']])
      await r.runner.pass()
      expect(threads()).toHaveLength(1)
      subs[0]!.state = 'closed'
      await r.runner.pass()
      expect(threads()).toHaveLength(1)
    })

    it('starts nothing for an epic child, a bug, a standing issue, or a repo outside autostart', async () => {
      const covered = rig({ issues: [epicFacts(REPO, 9, { children: [{ ref: `${REPO}#1`, state: 'open' }] }), issueFacts(REPO, 1, { labels: ['approved'] }), issueFacts(REPO, 2, { labels: ['approved', 'bug'] }), issueFacts(REPO, 3, { labels: ['approved', 'standing'] })], policy: { [REPO]: AUTOSTART }, orphans: true })
      await covered.runner.pass()
      const none = rig({ issues: [issueFacts(REPO, 4, { labels: ['approved'] })], orphans: true })
      await none.runner.pass()
      expect([...adopted(covered), ...adopted(none)]).toEqual([])
      expect([...ruleRecords(covered, 'adopt-orphan'), ...ruleRecords(none, 'adopt-orphan')]).toEqual([])
    })

    const sentTo = (r: ReturnType<typeof rig>, n: number): string[] => r.calls.launch.filter((l) => l.op === 'thread-on-this' && l.key === storyKey(n)).map((l) => l.flags?.text ?? '')

    it('names the open GitHub parent that lacks the epic label in the first message of its sub-issue, and says it lacks the label', async () => {
      const parent = issueFacts(REPO, 1, { labels: ['approved', 'on-hold'], children: [{ ref: `${REPO}#2`, state: 'open' }] })
      const r = rig({ issues: [parent, issueFacts(REPO, 2, { labels: ['approved', 'on-hold'] })], policy: { [REPO]: AUTOSTART }, orphans: true })
      await r.runner.pass()
      const [text, ...more] = sentTo(r, 2)
      expect(more).toEqual([])
      expect(text).toContain(`This issue's GitHub parent is ${REPO}#1, and that parent lacks the \`epic\` label`)
      expect(text).not.toContain('This issue belongs to no epic.')
      // The parent and its sub-issue share one launch (docketship#5067).
      expect(sentTo(r, 1)).toEqual([])
    })

    it('sends an issue whose GitHub parent is closed the message for an issue with no parent', async () => {
      const closed = issueFacts(REPO, 1, { state: 'closed', children: [{ ref: `${REPO}#2`, state: 'open' }] })
      const r = rig({ issues: [closed, issueFacts(REPO, 2, { labels: ['approved', 'on-hold'] })], policy: { [REPO]: AUTOSTART }, orphans: true })
      await r.runner.pass()
      expect(sentTo(r, 2)).toEqual([ADOPT_TEXT])
    })
  })

  describe('an idle story whose answer card has no recommendation (reqts/no-invented-pick.md)', () => {
    const owner = { labels: ['approved', 'needs-decision'], parked: ['Has a mechanical engineer reviewed the new L2L channel diameters?'] }

    it('starts one answer launch that asks for the recommendation, writes one `recommendation-write` record, and a second pass starts none', async () => {
      const r = rig({ issues: [issueFacts(REPO, 1, owner)], policy: { [REPO]: AUTOSTART } })
      await r.runner.pass()
      const sent = r.calls.launch.filter((l) => l.op === 'answer-with-text')
      expect(sent.map((l) => l.key)).toEqual([storyKey(1)])
      expect(sent[0]?.flags?.text).toMatch(/Claude recommends <option>/)
      expect(ruleRecords(r, 'recommendation-write')).toHaveLength(1)
      expect(ruleRecords(r, 'recommendation-write')[0]?.slice(0, 1)).toEqual([storyKey(1)])
      await r.runner.pass()
      expect(r.calls.launch.filter((l) => l.op === 'answer-with-text')).toHaveLength(1)
    })

    it('leaves a question the parked-answer rule takes to that rule, and starts nothing in a repo outside autostart', async () => {
      const taken = rig({ issues: [issueFacts(REPO, 1, { ...owner, parked: ['Which backoff should the retry use, 1 s or 2 s?'] })], policy: { [REPO]: AUTOSTART } })
      await taken.runner.pass()
      expect(ruleRecords(taken, 'recommendation-write')).toEqual([])
      const none = rig({ issues: [issueFacts(REPO, 2, owner)] })
      await none.runner.pass()
      expect(none.calls.launch.filter((l) => l.op === 'answer-with-text')).toEqual([])
    })
  })

  const BLOCK_TEXT = 'T3 RPC call failed: Provider instance "claudeAgent_example-org" is disabled for project proj-1.'

  it('sweeps a config-blocked launch once after T3 accepted and listed another launch, with the `config-retry` record', async () => {
    const accepted = launchRecord('accepted', storyKey(2), { createdAt: iso('2026-10-09T10:30:00Z'), attemptedAt: iso('2026-10-09T10:30:00Z'), sentAt: iso('2026-10-09T10:30:00Z') })
    const blocked = failedLaunch('stuck', storyKey(1), 'config-blocked', BLOCK_TEXT)
    const r = rig({ issues: [issueFacts(REPO, 1), issueFacts(REPO, 2)], launches: [accepted, blocked], threads: [threadFacts('accepted')] })
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.key === storyKey(1))).toEqual([{ key: storyKey(1), op: 'retry', flags: undefined }])
    expect(ruleRecords(r, 'config-retry')).toEqual([['stuck', storyKey(1), null]])
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.key === storyKey(1))).toHaveLength(1)
  })

  it('retries once, as `heal:cause-cleared`, a launch blocked on an instance that is enabled again', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1)], launches: [failedLaunch('stuck', storyKey(1), 'config-blocked', BLOCK_TEXT)], providers: ['claudeAgent_example-org'] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: storyKey(1), op: 'retry', flags: undefined }])
    expect(ruleRecords(r, 'heal:cause-cleared')).toEqual([[storyKey(1), 'config-blocked', null]])
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })

  it('leaves a launch blocked on a disabled instance alone while the instance stays disabled', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1)], launches: [failedLaunch('stuck', storyKey(1), 'config-blocked', BLOCK_TEXT)], providers: [] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
  })

  it('restores a missing worktree once, asking the agent that holds the thread, with the `restore` record', async () => {
    const threadId = threadIdFor(storyKey(1), 'dddddddd-dddd-4ddd-8ddd-000000000001')
    const r = rig({
      issues: [issueFacts(REPO, 1)],
      threads: [threadFacts(threadId, { branch: 'story/1-x', missingWorktree: { path: '/gone/wt', checkedOutAt: null, repoDir: '/repo' }, runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-10-09T11:00:00Z'), runId: null, error: 'gone' }], messages: [] } as never)],
    })
    await r.runner.pass()
    expect(r.calls.restore).toEqual([storyKey(1)])
    expect(ruleRecords(r, 'restore')).toEqual([[threadId, storyKey(1), null]])
    await r.runner.pass()
    expect(r.calls.restore).toHaveLength(1)
  })

  // docketship#4117: the label carried no question, so the story showed an answer card reading `needs-decision label` and the PR's own spent-Fix card was hidden behind it.
  it('records fix-exhausted and labels no story once a PR has had its three CI threads and is red on a new head', async () => {
    const closing = [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }]
    const fixes: AutomationRecord[] = ['sha-1-a', 'sha-1-b', 'sha-1-c'].map((sha, n) => ({ threadId: prKey(50), rule: 'fix', key: sha, value: null, at: iso(`2026-10-09T0${n + 1}:00:00Z`) }))
    const r = rig({
      issues: [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: closing })],
      prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-1-d', closes: [storyKey(1)] })],
      policy: { [REPO]: AUTOSTART },
      automation: fixes,
    })
    await r.runner.pass()
    expect(r.calls.labels).toEqual([])
    expect(ruleRecords(r, 'fix-exhausted')).toEqual([[prKey(50), 'sha-1-d', null]])
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toEqual([])
    await r.runner.pass()
    expect(r.calls.labels).toEqual([])
    expect(ruleRecords(r, 'fix-exhausted')).toHaveLength(1)
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toEqual([])
  })

  it('does not count a press the launch verb queued as launched, and frees its claim so a later pass tries again', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1, { labels: ['approved'] })], policy: { [REPO]: AUTOSTART }, launched: false })
    expect((await r.runner.pass()).launched).toEqual([])
    expect((await r.runner.pass()).launched).toEqual([])
    expect(r.calls.launch.map((l) => l.key)).toEqual([storyKey(1), storyKey(1)])
  })

  it('defers a conflict Fix while an overlapping sibling PR has an auto-merge pending, with the `fix-deferred` record, and launches no Fix', async () => {
    const closing = [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }]
    const merge: Partial<RepoPolicy> = { ...AUTOSTART, autoMerge: true, risk: 'low' }
    const r = rig({
      issues: [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: closing })],
      prs: [
        prSnapshot(REPO, 50, { checks: 'success', mergeable: 'CONFLICTING', headSha: 'sha-1-a', closes: [storyKey(1)], files: ['src/a.ts', 'src/b.ts'] }),
        prSnapshot(REPO, 60, { headSha: 'sib-a', createdAt: iso('2026-10-09T11:00:00Z'), files: ['src/b.ts', 'src/c.ts'] }),
      ],
      policy: { [REPO]: merge },
    })
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toEqual([])
    expect(ruleRecords(r, 'fix-deferred')).toEqual([[prKey(50), 'sha-1-a', null]])
    await r.runner.pass()
    expect(ruleRecords(r, 'fix-deferred')).toHaveLength(1)
  })
})

// docketship#2315: the two inputs the cause-cleared heal lacked on the hub. The pick is `pickCauseClearedRetries` (src/core/cause-cleared.ts); the hub supplies the agent's worktree answer and its own build id.
describe('hub cause-cleared heal inputs (docketship#2315)', () => {
  const retrySpent = (threadId: string): AutomationRecord => ({ threadId, rule: 'retry', key: storyKey(1), value: null, at: iso('2026-10-09T08:00:00Z') }) as AutomationRecord
  const optionArgs = { option: { id: '1', title: 'Story 1' } }
  const worktreeFailure = (over: Partial<LaunchRecord> = {}) => launchRecord('thr-w', storyKey(1), { errorCode: 'worktree', errorText: 'the worktree path is taken', args: optionArgs, ...over })

  it('asks the agent whether the failed launch\'s worktree path is clear, and retries once when it is', async () => {
    const asked: Array<{ repo: string; id: string; title: string }> = []
    const r = rig({ issues: [issueFacts(REPO, 1)], launches: [worktreeFailure()], automation: [retrySpent('thr-w')], worktreeClear: async (failed) => (asked.push(failed), true) })
    await r.runner.pass()
    expect(asked).toEqual([{ repo: REPO, id: '1', title: 'Story 1' }])
    expect(r.calls.launch).toEqual([{ key: storyKey(1), op: 'retry', flags: undefined }])
    expect(ruleRecords(r, 'heal:cause-cleared')).toEqual([[storyKey(1), 'worktree', null]])
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })

  it('leaves a worktree failure with James while the agent reports the path is not clear', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1)], launches: [worktreeFailure()], automation: [retrySpent('thr-w')], worktreeClear: async () => false })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
    expect(ruleRecords(r, 'heal:cause-cleared')).toEqual([])
  })

  it('leaves a worktree failure with James when the agent cannot answer, and warns', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1)], launches: [worktreeFailure()], automation: [retrySpent('thr-w')], worktreeClear: async () => { throw new Error('agent offline') } })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
    expect(r.calls.warnings.join('\n')).toContain('agent offline')
  })

  it('does not ask the agent about a worktree failure whose record names no option', async () => {
    let asked = 0
    const r = rig({ issues: [issueFacts(REPO, 1)], launches: [worktreeFailure({ args: {} })], automation: [retrySpent('thr-w')], worktreeClear: async () => (asked += 1, true) })
    await r.runner.pass()
    expect(asked).toBe(0)
    expect(r.calls.launch).toEqual([])
  })

  it('retries once an internal failure that an older build recorded, once the hub runs another build', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1)], launches: [failedLaunch('thr-i', storyKey(1), 'internal')].map((l) => ({ ...l, failedBuild: 'build-old' })), automation: [retrySpent('thr-i')], buildId: 'build-new' })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: storyKey(1), op: 'retry', flags: undefined }])
    expect(ruleRecords(r, 'heal:cause-cleared')).toEqual([[storyKey(1), 'internal', null]])
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })

  it('leaves an internal failure with James while the hub still runs the build that recorded it', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1)], launches: [{ ...failedLaunch('thr-i', storyKey(1), 'internal'), failedBuild: 'build-same' }], automation: [retrySpent('thr-i')], buildId: 'build-same' })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
  })

  it('leaves an internal failure with no recorded build alone, since the hub cannot tell whose build ran', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1)], launches: [failedLaunch('thr-i', storyKey(1), 'internal')], automation: [retrySpent('thr-i')], buildId: 'build-new' })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
  })
})

describe('hub quota relaunch reads overflow as the runner is asked (docketship#2315)', () => {
  // A claude-lane quota error: the claude lane is blocked, so only overflow starts the story on the openrouter lane.
  const credit = 'Claude API rate limit reached. Try again later.'
  const threadId = threadIdFor(storyKey(1), 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001')
  const quotaRig = (overflow: () => Promise<boolean>) => rig({
    issues: [issueFacts(REPO, 1, { labels: ['approved'] })],
    threads: [threadFacts(threadId, { runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-10-09T11:00:00Z'), runId: null, error: credit }], messages: [] })],
    lane: 'claude',
    overflow,
  })

  it('relaunches on an async overflow answer of true', async () => {
    const r = quotaRig(async () => true)
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: storyKey(1), op: 'start-new', flags: undefined }])
  })

  it('waits for the claude lane on an overflow answer of false', async () => {
    const r = quotaRig(async () => false)
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
  })
})

describe('hub quota relaunch is per account (docketship#3803)', () => {
  const credit = 'Claude API rate limit reached. Try again later.'
  const threadId = threadIdFor(storyKey(1), 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001')
  const failed = () => threadFacts(threadId, { runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-10-09T11:00:00Z'), runId: null, error: credit }], messages: [] })
  const base = { issues: [issueFacts(REPO, 1, { labels: ['approved'] })], threads: [failed()], lane: 'claude' as const, instanceOf: { [threadId]: 'claudeAgent_a' }, claudeInstances: ['claudeAgent_a', 'claudeAgent_b'] }

  it('blocks the account the error hit and relaunches on another account that has room', async () => {
    const r = rig(base)
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: storyKey(1), op: 'start-new', flags: { instanceId: 'claudeAgent_b' } }])
    expect(r.automation.map((a) => [a.rule, a.key])).toEqual(expect.arrayContaining([['quota-instance', 'claudeAgent_a']]))
  })

  it('waits, with overflow off, while every Claude account is blocked', async () => {
    const other = { threadId: 'thr-other', rule: 'quota-instance' as const, key: 'claudeAgent_b', value: null, at: new Date(NOW.getTime() - 60_000).toISOString() }
    const r = rig({ ...base, automation: [other] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
  })

  it('relaunches on an account whose probe hour has passed', async () => {
    const stale = { threadId: 'thr-other', rule: 'quota-instance' as const, key: 'claudeAgent_b', value: null, at: new Date(NOW.getTime() - 2 * 3_600_000).toISOString() }
    const r = rig({ ...base, automation: [stale] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: storyKey(1), op: 'start-new', flags: { instanceId: 'claudeAgent_b' } }])
  })
})

// docketship#4212: a story row with an attempt group shows its busiest attempt, so an attempt that ends on a quota error while a sibling works is on no story row's work. The quota rule reads each attempt.
describe('hub quota relaunch of an attempt (docketship#4212)', () => {
  const credit = 'This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 5854.'
  const subjectOf = (index: number) => `attempt:${REPO}#1/a${index}`
  const idOf = (index: number, tag = 'aaaaaaaa-aaaa-4aaa-8aaa-00000000000') => threadIdFor(subjectOf(index), `${tag}${index}`)
  const launchOf = (index: number) => launchRecord(idOf(index), subjectOf(index), { args: { attempt: { group: 'g1', story: storyKey(1), index, count: 2, startedAt: iso('2026-10-09T09:00:00Z'), model: `model-${index}`, branch: `story/1-story-1-a${index}` } } })
  const attemptRig = (extra: Partial<RigInput> = {}, error = credit) => rig({
    issues: [issueFacts(REPO, 1, { labels: ['approved'] })],
    launches: [launchOf(1), launchOf(2)],
    threads: [
      threadFacts(idOf(1)),
      threadFacts(idOf(2), { runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-10-09T11:00:00Z'), runId: null, error }], messages: [] }),
    ],
    overflow: true,
    ...extra,
  })

  it('relaunches the ended attempt once under its own subject while its sibling works', async () => {
    const r = attemptRig()
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: subjectOf(2), op: 'relaunch-attempt', flags: undefined }])
    expect(r.automation.map((a) => [a.rule, a.threadId, a.key])).toEqual(expect.arrayContaining([['quota-lane', idOf(2), 'openrouter'], ['quota-relaunch', idOf(2), subjectOf(2)]]))
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })

  it('relaunches nothing for the story row, which shows the working sibling', async () => {
    const r = attemptRig()
    await r.runner.pass()
    expect(r.calls.launch.map((c) => c.key)).not.toContain(storyKey(1))
  })

  it('passes the Claude account with room to the relaunch, as a story relaunch does', async () => {
    const r = attemptRig({ lane: 'claude', claudeInstances: ['claudeAgent_a', 'claudeAgent_b'], instanceOf: { [idOf(2)]: 'claudeAgent_a' } }, 'Claude API rate limit reached. Try again later.')
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: subjectOf(2), op: 'relaunch-attempt', flags: { instanceId: 'claudeAgent_b' } }])
  })

  // docketship#4672: the hub answers 409 for a full thread cap or a machine with no room after the rule wrote its record, so the try goes back when the verb says nothing launched.
  it('picks the attempt again at the next tick when the verb answered 409 for a full thread cap', async () => {
    const r = attemptRig({ launchError: (n) => (n === 1 ? nothingLaunched('no thread slot is free under the cap of 2; nothing was launched') : undefined) })
    await r.runner.pass()
    expect(r.calls.launch.map((c) => c.key)).toEqual([subjectOf(2)])
    expect(r.automation.filter((a) => a.rule === 'quota-relaunch' && a.threadId === idOf(2) && a.value !== 'refused')).toEqual([])
    await r.runner.pass()
    expect(r.calls.launch.map((c) => c.key)).toEqual([subjectOf(2), subjectOf(2)])
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(2)
  })

  it('spends the try when the verb threw an error that does not say nothing launched', async () => {
    const r = attemptRig({ launchError: () => new Conflict('this press already launched: the agent answered') })
    await r.runner.pass()
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
    expect(r.automation.filter((a) => a.rule === 'quota-relaunch' && a.threadId === idOf(2) && a.value !== 'refused')).toHaveLength(1)
  })
})

// docketship#3850: a PR row and an epic row whose thread ended on quota relaunch as a story does, and a claude lane record written before #3809 (no instance record) no longer blocks every account.
describe('hub quota relaunch of PR and epic rows, and of a lane-only record (docketship#3850)', () => {
  const credit = 'Claude API rate limit reached. Try again later.'
  const uuid = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001'
  const failedOf = (threadId: string) => threadFacts(threadId, { runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-10-09T11:00:00Z'), runId: null, error: credit }], messages: [] })
  const both = ['claudeAgent_a', 'claudeAgent_b']

  it('relaunches a story whose only record is the quota-lane record, on the account that has room', async () => {
    const threadId = threadIdFor(storyKey(1), uuid)
    const laneOnly: AutomationRecord = { threadId, rule: 'quota-lane', key: 'claude', value: iso('2026-10-12T00:00:00Z'), at: iso('2026-10-09T11:30:00Z') }
    const r = rig({ issues: [issueFacts(REPO, 1, { labels: ['approved'] })], threads: [failedOf(threadId)], lane: 'claude', instanceOf: { [threadId]: 'claudeAgent_a' }, claudeInstances: both, automation: [laneOnly] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: storyKey(1), op: 'start-new', flags: { instanceId: 'claudeAgent_b' } }])
    expect(r.automation.map((a) => [a.rule, a.threadId, a.key])).toEqual(expect.arrayContaining([['quota-instance', threadId, 'claudeAgent_a'], ['quota-relaunch', threadId, storyKey(1)]]))
  })

  it('relaunches an epic row whose thread ended on a quota error, once', async () => {
    const epic = epicFacts(REPO, 9, { children: [] })
    const threadId = threadIdFor(epic.key, uuid)
    const r = rig({ issues: [epic], threads: [failedOf(threadId)], lane: 'claude', instanceOf: { [threadId]: 'claudeAgent_a' }, claudeInstances: both })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: epic.key, op: 'start-new', flags: { instanceId: 'claudeAgent_b' } }])
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })

  it('relaunches a PR row whose thread ended on a quota error, once', async () => {
    const threadId = threadIdFor(prKey(50), uuid)
    const r = rig({ issues: [issueFacts(REPO, 1, { labels: ['approved'] })], prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-50-a' })], threads: [failedOf(threadId)], lane: 'claude', instanceOf: { [threadId]: 'claudeAgent_a' }, claudeInstances: both })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: prKey(50), op: 'start-new', flags: { instanceId: 'claudeAgent_b' } }])
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })
})

// docketship#2500: the runner reads the hub machine's load (its agent's report) and holds every start while it is above the machine's load limit (default 2 x cores).
describe('hub launch class waits while the machine load is above its limit (docketship#2500)', () => {
  let one = 1
  const load = (): LoadReading => ({ one, cores: 4 })
  const retryRig = () => rig({ issues: [issueFacts(REPO, 1)], launches: [failedLaunch('thr-1', storyKey(1), 'internal')], load })
  const fixRig = () => rig({
    issues: [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })],
    prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-1-a', closes: [storyKey(1)] })],
    policy: { [REPO]: AUTOSTART },
    load,
  })

  it('an autostart pick waits while the load is above 8 on 4 cores, and launches once it drops', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1, { labels: ['approved'] })], policy: { [REPO]: AUTOSTART }, load })
    one = 8.5
    expect((await r.runner.pass()).launched).toEqual([])
    expect(r.calls.launch).toEqual([])
    one = 7.9
    expect((await r.runner.pass()).launched).toEqual([storyKey(1)])
  })

  it('a retry waits while the load is above the limit, keeps its try, and runs once the load drops', async () => {
    const r = retryRig()
    one = 20
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
    expect(ruleRecords(r, 'retry')).toEqual([])
    one = 2
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: storyKey(1), op: 'retry', flags: undefined }])
  })

  it('a Fix waits while the load is above the limit, and launches once the load drops', async () => {
    const r = fixRig()
    one = 20
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toEqual([])
    one = 2
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toHaveLength(1)
  })

  it('a queued press stays queued while the load is above the limit, and drains once the load drops', async () => {
    const r = rig({ queue: [storyKey(7)], issues: [issueFacts(REPO, 7)], load })
    one = 20
    expect((await r.runner.pass()).drained).toEqual([])
    expect(r.calls.startNow).toEqual([])
    one = 2
    expect((await r.runner.pass()).drained).toEqual([storyKey(7)])
    expect(r.calls.startNow).toEqual([storyKey(7)])
  })

  it('a stored maxLoad replaces the default of twice the cores', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1, { labels: ['approved'] })], policy: { [REPO]: AUTOSTART }, load, prefs: { 'settings:thread-limits:beta': JSON.stringify({ maxLoad: 3 }) } })
    one = 4
    expect((await r.runner.pass()).launched).toEqual([])
    one = 3
    expect((await r.runner.pass()).launched).toEqual([storyKey(1)])
  })

  it('a hub with no reading for its machine is not held', async () => {
    const r = rig({ issues: [issueFacts(REPO, 1, { labels: ['approved'] })], policy: { [REPO]: AUTOSTART }, load: () => null })
    expect((await r.runner.pass()).launched).toEqual([storyKey(1)])
  })
})

// A Fix lost to infrastructure (T3 never lists its thread, its worktree is gone, it ended with no report) gets one relaunch per PR head sha.
describe('hub Fix relaunch after a lost Fix thread', () => {
  const closing = [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }]
  const SHA = 'sha-1-a'
  const fixRecord = (at: string): AutomationRecord => ({ threadId: prKey(50), rule: 'fix', key: SHA, value: null, at: iso(at) })
  const fixThread = (over: Partial<ThreadFacts>): ThreadFacts =>
    threadFacts(threadIdFor(prKey(50), '11111111-1111-4111-8111-111111111111'), { createdAt: iso('2026-10-09T09:00:05Z'), settledAt: iso('2026-10-09T09:30:00Z'), ...over })
  const lostCases: Array<[string, ThreadFacts[]]> = [
    ['is not listed in T3', []],
    ['has no worktree', [fixThread({ runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-10-09T09:00:10Z'), runId: null, error: 'cwd gone' }], missingWorktree: { path: '/gone/wt', checkedOutAt: null } })]],
    ['ended with no report', [fixThread({ runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-10-09T09:00:10Z'), runId: null }], messages: [{ id: 'm-1', role: 'assistant', createdAt: iso('2026-10-09T09:20:00Z'), text: 'Looked at it.', streaming: false, createdBy: null }] })]],
  ]
  const redPr = (extra: Partial<RigInput> = {}): RigInput => ({
    issues: [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: closing })],
    prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: SHA, closes: [storyKey(1)] })],
    policy: { [REPO]: AUTOSTART },
    ...extra,
  })
  const fixLaunches = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.op === 'fix')

  it.each(lostCases)('relaunches once when the Fix thread %s, and not again on a second loss at the same head', async (_name, threads) => {
    const r = rig(redPr({ threads, automation: [fixRecord('2026-10-09T09:00:00Z')] }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: false } }])
    expect(ruleRecords(r, 'fix-relaunch')).toEqual([[prKey(50), SHA, null]])
    await r.runner.pass()
    await r.runner.pass()
    expect(fixLaunches(r)).toHaveLength(1)
    expect(ruleRecords(r, 'fix-relaunch')).toHaveLength(1)
  })

  it.each(lostCases)('leaves the row for James when the head already had its relaunch and the Fix thread %s', async (_name, threads) => {
    const r = rig(redPr({ threads, automation: [fixRecord('2026-10-09T09:00:00Z'), { threadId: prKey(50), rule: 'fix-relaunch', key: SHA, value: null, at: iso('2026-10-09T09:40:00Z') }] }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })

  it('waits out the config-fault pause before relaunching a Fix launched minutes ago that T3 does not list', async () => {
    const r = rig(redPr({ automation: [fixRecord('2026-10-09T11:50:00Z')] }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })

  const endedWith = (text: string, over: Partial<ThreadFacts> = {}): ThreadFacts =>
    fixThread({ runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-10-09T09:00:10Z'), runId: null }], messages: [{ id: 'm-1', role: 'assistant', createdAt: iso('2026-10-09T09:20:00Z'), text, streaming: false, createdBy: null }], ...over })
  const spentRelaunch: AutomationRecord = { threadId: prKey(50), rule: 'fix-relaunch', key: SHA, value: null, at: iso('2026-10-09T09:40:00Z') }

  // docketship#4323: the Merge button cannot merge a conflicting PR, so a held PR whose Fix asked about the hold gets one conflict-only Fix on that head.
  it('relaunches a held head on red checks, then launches one conflict-only Fix when the same sha turns to a conflict', async () => {
    const asked = fixThread({ settledAt: null, runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-10-09T09:00:10Z'), runId: null }], messages: [{ id: 'm-1', role: 'assistant', createdAt: iso('2026-10-09T09:20:00Z'), text: 'Green.\nWAITING ON OWNER: merge hold on `infra/**` (the Merge button on the PR row is the approval)', streaming: false, createdBy: null }] })
    const effects = createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW })
    const red = rig(redPr({ threads: [asked], automation: [fixRecord('2026-10-09T09:00:00Z')], effects }))
    await red.runner.pass()
    expect(fixLaunches(red)).toHaveLength(1)
    // The same head sha now conflicts with its base. The same claim store holds the first relaunch's claim.
    const conflicting = () => redPr({ threads: [asked], automation: [...red.automation], effects, prs: [prSnapshot(REPO, 50, { checks: 'success', mergeable: 'CONFLICTING', headSha: SHA, closes: [storyKey(1)] })] })
    const later = rig(conflicting())
    await later.runner.pass()
    expect(fixLaunches(later)).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: true } }])
    expect(ruleRecords(later, 'fix').map(([, , value]) => value)).toEqual([null, null, 'conflict'])
    const again = rig({ ...conflicting(), automation: [...later.automation] })
    await again.runner.pass()
    expect(fixLaunches(again)).toEqual([])
  })

  it('does not relaunch a Fix that asked a question', async () => {
    const r = rig(redPr({ threads: [endedWith('Which flag should I use?')], automation: [fixRecord('2026-10-09T09:00:00Z')] }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })

  // The Fix thread settled with no push ("Fix settled with no push"): one relaunch on that head sha.
  it('relaunches once when the Fix thread settled with no push, and not again at the same head', async () => {
    const r = rig(redPr({ threads: [endedWith('Fixed it.\nYOU CAN SETTLE THIS ISSUE NOW.')], automation: [fixRecord('2026-10-09T09:00:00Z')] }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: false } }])
    expect(ruleRecords(r, 'fix-relaunch')).toEqual([[prKey(50), SHA, null]])
    await r.runner.pass()
    await r.runner.pass()
    expect(fixLaunches(r)).toHaveLength(1)
  })

  it('leaves a settled-with-no-push Fix for James when the head already had its relaunch', async () => {
    const r = rig(redPr({ threads: [endedWith('Fixed it.\nYOU CAN SETTLE THIS ISSUE NOW.')], automation: [fixRecord('2026-10-09T09:00:00Z'), spentRelaunch] }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })

  it('keeps the CI rerun first for a settled checks-only Fix when the hub can rerun CI', async () => {
    const reruns: Array<[string, string]> = []
    const r = rig(redPr({ threads: [endedWith('Fixed it.\nYOU CAN SETTLE THIS ISSUE NOW.')], automation: [fixRecord('2026-10-09T09:00:00Z')], ciRerun: { rerunFailed: async (repo, sha) => void reruns.push([repo, sha]) } }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
    expect(reruns).toEqual([[REPO, SHA]])
  })

  // The Fix thread's worktree is gone while the thread is unsettled, so the PR row is busy on it.
  it('relaunches once when the Fix thread is unsettled and its worktree is gone', async () => {
    const gone = fixThread({ settledAt: null, runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-10-09T09:00:10Z'), runId: null, error: 'cwd gone' }], missingWorktree: { path: '/gone/wt', checkedOutAt: null } })
    const r = rig(redPr({ threads: [gone], automation: [fixRecord('2026-10-09T09:00:00Z')] }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: true } }])
    expect(ruleRecords(r, 'fix-relaunch')).toEqual([[prKey(50), SHA, null]])
    await r.runner.pass()
    expect(fixLaunches(r)).toHaveLength(1)
  })

  it('launches no Fix on a row busy with an unsettled worktree-gone thread that has no Fix record at this head', async () => {
    const gone = fixThread({ settledAt: null, runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-10-09T09:00:10Z'), runId: null, error: 'cwd gone' }], missingWorktree: { path: '/gone/wt', checkedOutAt: null } })
    const r = rig(redPr({ threads: [gone] }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })

  // The Fix ended asking James about a merge hold; Example-Org/example-app#1910 removed the word holds from `merge_hold.hold`.
  describe('a Fix that ended WAITING on a merge hold', () => {
    const heldWait = 'Opened the fix.\nWAITING ON JAMES: merge hold auth / migration / login, merge this?'
    const noHolds = { mergeHold: { hold: [], holdPaths: [], labels: [] } }
    const authPr = (over: Partial<ReturnType<typeof prSnapshot>> = {}) => [prSnapshot(REPO, 50, { checks: 'failure', headSha: SHA, closes: [storyKey(1)], title: 'Add auth login', ...over })]

    it('relaunches once when the current policy no longer holds the PR, and not again at the same head', async () => {
      const r = rig(redPr({ prs: authPr(), policy: { [REPO]: { ...AUTOSTART, ...noHolds } }, threads: [endedWith(heldWait)], automation: [fixRecord('2026-10-09T09:00:00Z')] }))
      await r.runner.pass()
      expect(fixLaunches(r)).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: false } }])
      expect(ruleRecords(r, 'fix-relaunch')).toEqual([[prKey(50), SHA, null]])
      await r.runner.pass()
      expect(fixLaunches(r)).toHaveLength(1)
    })

    it('relaunches for a WAITING ON merge ending too', async () => {
      const r = rig(redPr({ prs: authPr(), policy: { [REPO]: { ...AUTOSTART, ...noHolds } }, threads: [endedWith('WAITING ON MERGE #50: merge hold on the auth title')], automation: [fixRecord('2026-10-09T09:00:00Z')] }))
      await r.runner.pass()
      expect(fixLaunches(r)).toHaveLength(1)
    })

    // docketship#3866, docketship#4323: the owner cannot merge a PR that is red on checks or conflicts with its base, so the head gets its one relaunch while the hold still applies.
    const titleHold = { hold: ['auth'], holdPaths: [], labels: [] }
    const pathHold = { hold: [], holdPaths: ['src/auth/**'], labels: [] }
    const heldPr = (files: string[] | undefined, extra: Partial<ReturnType<typeof prSnapshot>> = {}) => authPr({ ...(files === undefined ? {} : { files }), ...extra })
    const heldRig = (mergeHold: typeof titleHold | typeof pathHold, prs: ReturnType<typeof heldPr>) =>
      rig(redPr({ prs, policy: { [REPO]: { ...AUTOSTART, mergeHold } }, threads: [endedWith(heldWait)], automation: [fixRecord('2026-10-09T09:00:00Z')] }))
    const relaunchesOnce = async (mergeHold: typeof titleHold | typeof pathHold, extra: Partial<ReturnType<typeof prSnapshot>>, files?: string[]): Promise<void> => {
      const r = heldRig(mergeHold, heldPr(files, extra))
      await r.runner.pass()
      expect(fixLaunches(r)).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: false } }])
      expect(ruleRecords(r, 'fix-relaunch')).toEqual([[prKey(50), SHA, null]])
      await r.runner.pass()
      expect(fixLaunches(r)).toHaveLength(1)
    }

    it.each([
      ['red on checks', {}],
      ['conflicting only', { checks: 'success', mergeable: 'CONFLICTING' } as const],
    ])('relaunches once a PR a title pattern holds whose head is %s', async (_name, extra) => {
      await relaunchesOnce(titleHold, extra)
    })

    it.each([
      ['red on checks', {}],
      ['conflicting only', { checks: 'success', mergeable: 'CONFLICTING' } as const],
    ])('relaunches once a PR a path hold matches whose head is %s', async (_name, extra) => {
      await relaunchesOnce(pathHold, extra, ['src/auth/session.ts'])
    })

    it('relaunches a held red PR whose unsettled Fix thread keeps the row busy, as an unsettled pick', async () => {
      const r = rig(redPr({ prs: heldPr(['src/auth/session.ts']), policy: { [REPO]: { ...AUTOSTART, mergeHold: pathHold } }, threads: [endedWith('WAITING ON JAMES: merge hold touches src/auth/**', { settledAt: null })], automation: [fixRecord('2026-10-09T09:00:00Z')] }))
      await r.runner.pass()
      expect(fixLaunches(r)).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: true } }])
      expect(ruleRecords(r, 'fix-relaunch')).toEqual([[prKey(50), SHA, null]])
      await r.runner.pass()
      expect(fixLaunches(r)).toHaveLength(1)
    })

    it('does not relaunch a wait that names no merge hold', async () => {
      const r = rig(redPr({ prs: authPr(), policy: { [REPO]: { ...AUTOSTART, ...noHolds } }, threads: [endedWith('WAITING ON JAMES: which flag should the fix use?')], automation: [fixRecord('2026-10-09T09:00:00Z')] }))
      await r.runner.pass()
      expect(fixLaunches(r)).toEqual([])
    })

    it('leaves the row for James when the head already had its relaunch', async () => {
      const r = rig(redPr({ prs: authPr(), policy: { [REPO]: { ...AUTOSTART, ...noHolds } }, threads: [endedWith(heldWait)], automation: [fixRecord('2026-10-09T09:00:00Z'), spentRelaunch] }))
      await r.runner.pass()
      expect(fixLaunches(r)).toEqual([])
    })
  })

  // docketship#3204: the thread asked James to merge, the PR went red, and the unsettled thread kept the row busy; the tick presses Fix on it once.
  describe('a PR whose thread asked James for a merge hold and then went red', () => {
    const ask = 'PR is green.\nWAITING ON JAMES: merge hold touches infra/** (once CI is green on sha-1-a)'
    const asked = (over: Partial<ThreadFacts> = {}) => endedWith(ask, { settledAt: null, ...over })

    it('launches one Fix on the head sha, as an unsettled pick, and no second one', async () => {
      const r = rig(redPr({ threads: [asked()] }))
      await r.runner.pass()
      expect(fixLaunches(r)).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: true } }])
      expect(ruleRecords(r, 'fix')).toEqual([[prKey(50), SHA, null]])
      await r.runner.pass()
      expect(fixLaunches(r)).toHaveLength(1)
    })

    it('launches a Fix for a conflict with no failing check', async () => {
      const r = rig(redPr({ prs: [prSnapshot(REPO, 50, { checks: 'success', mergeable: 'CONFLICTING', headSha: SHA, closes: [storyKey(1)] })], threads: [asked()] }))
      await r.runner.pass()
      expect(fixLaunches(r)).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: true } }])
    })

    it('launches nothing while the held PR is green', async () => {
      const r = rig(redPr({ prs: [prSnapshot(REPO, 50, { checks: 'success', headSha: SHA, closes: [storyKey(1)], files: ['infra/x.ts'] })], policy: { [REPO]: { ...AUTOSTART, mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] } } }, threads: [asked()] }))
      await r.runner.pass()
      expect(fixLaunches(r)).toEqual([])
    })

    it('launches nothing when the story is labelled needs-decision', async () => {
      const r = rig(redPr({ issues: [issueFacts(REPO, 1, { labels: ['approved', 'needs-decision'], closingPrs: closing })], threads: [asked()] }))
      await r.runner.pass()
      expect(fixLaunches(r)).toEqual([])
    })
  })

  it('does not relaunch a settled Fix whose story is labelled needs-decision', async () => {
    const r = rig(redPr({ issues: [issueFacts(REPO, 1, { labels: ['approved', 'needs-decision'], closingPrs: closing })], threads: [endedWith('Fixed it.\nYOU CAN SETTLE THIS ISSUE NOW.')], automation: [fixRecord('2026-10-09T09:00:00Z')] }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })

  it('keeps the FIX_THREAD_CAP: three spent Fix launches on a PR get no relaunch', async () => {
    const spent = ['sha-1-x', 'sha-1-y', SHA].map((sha, n) => ({ threadId: prKey(50), rule: 'fix', key: sha, value: null, at: iso(`2026-10-09T0${n + 1}:00:00Z`) }) as AutomationRecord)
    const r = rig(redPr({ automation: spent }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })
})

describe('hub retry of a story whose thread failed on infrastructure', () => {
  const review = (reason: string, over: Partial<IssueFacts> = {}): IssueFacts =>
    issueFacts(REPO, 1, { labels: ['approved'], marker: { status: 'needs-input', rawStatus: 'needs-review', reason, until: null, confirmedAt: null }, ...over })
  const settled = (reason: string, over: Partial<IssueFacts> = {}) => rig({ issues: [review(reason, over)], policy: { [REPO]: AUTOSTART } })

  it.each([
    ['run failed before replying (thread dk.one)', 'dk.one'],
    ['run completed before replying (thread dk.two)', 'dk.two'],
    ['untyped thread ending', storyKey(1)],
  ])('retries a story at %s once with start-new, and not again', async (reason, recorded) => {
    const r = settled(reason)
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: storyKey(1), op: 'start-new', flags: undefined }])
    expect(ruleRecords(r, 'retry')).toEqual([[recorded, storyKey(1), null]])
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })

  it('leaves the story with James when the retried thread settles for review too, under a new thread id', async () => {
    const issue = review('run failed before replying (thread dk.one)')
    const r = rig({ issues: [issue], policy: { [REPO]: AUTOSTART } })
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
    issue.marker = { status: 'needs-input', rawStatus: 'needs-review', reason: 'run failed before replying (thread dk.retried)', until: null, confirmedAt: null }
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })

  it.each([['run failed before replying (thread dk.one)'], ['untyped thread ending']])('leaves %s with James when the story already has a retry record (the retried thread failed too)', async (reason) => {
    const r = rig({
      issues: [review(reason)],
      policy: { [REPO]: AUTOSTART },
      automation: [{ threadId: 'dk.first', rule: 'retry', key: storyKey(1), value: null, at: iso('2026-10-09T10:00:00Z'), status: 'sent' } as AutomationRecord],
    })
    await r.runner.pass()
    // docketship#3795: the card has no recommendation, so a rewrite thread (`thread-on-this`) may start; the retry rule starts no `start-new`.
    expect(r.calls.launch.filter((l) => l.op === 'start-new')).toEqual([])
  })

  it.each([
    ['a needs-decision label', { labels: ['approved', 'needs-decision'] }],
    ['a parked question', { labels: ['approved'], parked: ['which db?'] }],
    ['an open closing PR', { labels: ['approved'], closingPrs: [{ repo: REPO, number: 9, url: `https://github.com/${REPO}/pull/9` }] }],
    ['a closed issue', { labels: ['approved'], state: 'closed' as const }],
  ])('does not retry a story with %s', async (_name, over) => {
    const r = settled('run failed before replying (thread dk.one)', over as Partial<IssueFacts>)
    await r.runner.pass()
    // A parked question outside the owner-only list gets the `parked-answer` Answer launch (reqts/parked-answer-pass.md); the retry is what this case holds back.
    expect(r.calls.launch.filter((l) => l.op !== 'answer-with-text')).toEqual([])
  })

  it('does not retry a review marker the thread wrote itself (a typed question or a done claim)', async () => {
    const r = settled('PM to check copy')
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
  })

  it('does not retry a repo with no autostart policy', async () => {
    const r = rig({ issues: [review('untyped thread ending')] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
  })
})

// docketship#2349: a repo whose `afterPr` is `ai-review` gets one review thread per PR head sha, once the PR's checks pass.
describe('hub review thread for a PR in an ai-review repo (docketship#2349)', () => {
  const REVIEWING: Partial<RepoPolicy> = { ...AUTOSTART, afterPr: 'ai-review', risk: 'low' }
  const story = (n: number): IssueFacts => issueFacts(REPO, n, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 49 + n, url: `https://github.com/${REPO}/pull/${49 + n}` }] })
  const pr = (n: number, over: Partial<ReturnType<typeof prSnapshot>> = {}) => prSnapshot(REPO, 49 + n, { headSha: `sha-${n}-a`, closes: [storyKey(n)], ...over })
  const block = (sha: string, findings: ReviewBlock['findings']): ReviewBlock => ({ procedure: 'moscow', sha, findings })
  const reviewing = (prs = [pr(1)], policy: Partial<RepoPolicy> = REVIEWING) => rig({ issues: [story(1)], prs, policy: { [REPO]: policy } })
  const reviewLaunches = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.op === 'review')

  it('launches one review for a green PR, recorded by head sha', async () => {
    const r = reviewing()
    await r.runner.pass()
    expect(reviewLaunches(r)).toEqual([{ key: prKey(50), op: 'review', flags: undefined }])
    expect(ruleRecords(r, 'ai-review')).toEqual([[prKey(50), 'sha-1-a', null]])
  })

  it('makes no second launch for the same head sha', async () => {
    const r = reviewing()
    await r.runner.pass()
    await r.runner.pass()
    expect(reviewLaunches(r)).toHaveLength(1)
  })

  it('gives a new head sha its own review, and stops at three per PR', async () => {
    const shas = ['sha-1-a', 'sha-1-b', 'sha-1-c', 'sha-1-d']
    const automation: AutomationRecord[] = shas.slice(0, 3).map((key) => ({ threadId: prKey(50), rule: 'ai-review', key, value: null, at: NOW.toISOString() }) as AutomationRecord)
    const capped = rig({ issues: [story(1)], prs: [pr(1, { headSha: 'sha-1-d' })], policy: { [REPO]: REVIEWING }, automation })
    await capped.runner.pass()
    expect(reviewLaunches(capped)).toEqual([])
    const fresh = rig({ issues: [story(1)], prs: [pr(1, { headSha: 'sha-1-b' })], policy: { [REPO]: REVIEWING }, automation: automation.slice(0, 1) })
    await fresh.runner.pass()
    expect(reviewLaunches(fresh)).toHaveLength(1)
  })

  it('launches nothing while the checks are pending or red', async () => {
    for (const checks of ['pending', 'failure'] as const) {
      const r = reviewing([pr(1, { checks })])
      await r.runner.pass()
      expect(reviewLaunches(r)).toEqual([])
    }
  })

  it('launches nothing for a repo whose afterPr is checks or none, or that has no autostart', async () => {
    for (const policy of [{ ...REVIEWING, afterPr: 'checks' }, { ...REVIEWING, afterPr: 'none' }, { afterPr: 'ai-review', risk: 'low' }] as Partial<RepoPolicy>[]) {
      const r = reviewing([pr(1)], policy)
      await r.runner.pass()
      expect(reviewLaunches(r)).toEqual([])
    }
  })

  it('launches no review thread once the review at this head sha has findings open (a Fix thread takes them, docketship#2433), or has cleared the standard', async () => {
    const open = reviewing([pr(1, { review: block('sha-1-a', [{ id: 'f1', level: 'M', title: 'a' }]) })])
    await open.runner.pass()
    expect(reviewLaunches(open)).toEqual([])
    const cleared = reviewing([pr(1, { review: block('sha-1-a', [{ id: 'f1', level: 'M', title: 'a', disposition: { kind: 'fixed' } }]) })])
    await cleared.runner.pass()
    expect(reviewLaunches(cleared)).toEqual([])
  })
})

// docketship#4303: a red PR whose failing checks are process checks that include `moscow-review` gets one MoSCoW review thread per head sha.
describe('hub MoSCoW review thread for a red PR that fails moscow-review (docketship#4303)', () => {
  const failing = (...names: string[]) => names.map((name) => ({ name, signature: 'FAILURE' }))
  const story = (n: number): IssueFacts => issueFacts(REPO, n, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 49 + n, url: `https://github.com/${REPO}/pull/${49 + n}` }] })
  const red = (n: number, names: string[], headSha = `sha-${n}-a`) => prSnapshot(REPO, 49 + n, { checks: 'failure', headSha, failingChecks: failing(...names), closes: [storyKey(n)] })
  const rigOf = (prs: ReturnType<typeof prSnapshot>[], over: Partial<RigInput> = {}) => rig({ issues: prs.map((_, i) => story(i + 1)), prs, policy: { [REPO]: { ...AUTOSTART, risk: 'low' } }, ...over })
  const reviewLaunches = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.op === 'review')
  const fixLaunches = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.op === 'fix')

  it('launches one review for a head failing moscow-review alone, records the head sha, and starts no Fix', async () => {
    const r = rigOf([red(1, ['moscow-review'])])
    await r.runner.pass()
    expect(reviewLaunches(r)).toEqual([{ key: prKey(50), op: 'review', flags: undefined }])
    expect(ruleRecords(r, 'moscow-review')).toEqual([[prKey(50), 'sha-1-a', null]])
    expect(fixLaunches(r)).toEqual([])
  })

  it('launches nothing on a second tick over the same head, and launches again over a new head', async () => {
    const r = rigOf([red(1, ['moscow-review'])])
    await r.runner.pass()
    await r.runner.pass()
    expect(reviewLaunches(r)).toHaveLength(1)
    const next = rigOf([red(1, ['moscow-review'], 'sha-1-b')], { automation: r.automation })
    await next.runner.pass()
    expect(reviewLaunches(next)).toHaveLength(1)
    expect(ruleRecords(next, 'moscow-review').map((rec) => rec[1])).toEqual(['sha-1-a', 'sha-1-b'])
  })

  it.each([['hygiene'], ['comment-present'], ['hygiene', 'comment-present']])('launches the review for a head failing moscow-review and %s, which still waits on a person', async (...others) => {
    const r = rigOf([red(1, ['moscow-review', ...others])])
    await r.runner.pass()
    expect(reviewLaunches(r)).toHaveLength(1)
    expect(fixLaunches(r)).toEqual([])
  })

  it.each([
    ['hygiene alone', ['hygiene']],
    ['a failing test beside moscow-review', ['moscow-review', 'test']],
  ])('launches no review for a head failing %s', async (_name, names) => {
    const r = rigOf([red(1, names)])
    await r.runner.pass()
    expect(reviewLaunches(r)).toEqual([])
  })

  it('launches no review for a repo with no autostart, for a draft, or for a head with moscow-review green', async () => {
    for (const r of [rig({ issues: [story(1)], prs: [red(1, ['moscow-review'])], policy: { [REPO]: { risk: 'low' } } }), rigOf([{ ...red(1, ['moscow-review']), isDraft: true }]), rigOf([{ ...red(1, ['moscow-review']), checks: 'success' as const, failingChecks: [] }])]) {
      await r.runner.pass()
      expect(reviewLaunches(r)).toEqual([])
    }
  })

  it('respects the thread cap: a backlog of four red heads launches fewer than four in one tick, one review per head', async () => {
    const r = rigOf([1, 2, 3, 4].map((n) => red(n, ['moscow-review'])))
    await r.runner.pass()
    for (let tick = 0; tick < 3; tick += 1) await r.runner.pass()
    const keys = reviewLaunches(r).map((l) => l.key)
    expect(keys.length).toBeGreaterThan(0)
    expect(keys.length).toBeLessThan(4)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('respects the hourly autostart rate: a machine rate of 1 launches one review in a tick', async () => {
    const r = rigOf([1, 2, 3].map((n) => red(n, ['moscow-review'])), { prefs: { 'settings:thread-limits:beta': JSON.stringify({ autostartsPerHour: 1 }) } })
    await r.runner.pass()
    expect(reviewLaunches(r)).toHaveLength(1)
  })

  it("respects the repo's autostart max: a repo whose max is 1 launches one review in a tick", async () => {
    const r = rigOf([1, 2].map((n) => red(n, ['moscow-review'])), { policy: { [REPO]: { autostart: { max: 1, labels: ['approved'] }, risk: 'low' } } })
    await r.runner.pass()
    expect(reviewLaunches(r)).toHaveLength(1)
  })
})

// docketship#2433: a PR held on `ai review: N findings open` gets one Fix thread per head sha, at most three per PR.
describe('hub Fix thread for a PR held on open ai-review findings (docketship#2433)', () => {
  const REVIEWING: Partial<RepoPolicy> = { ...AUTOSTART, afterPr: 'ai-review', risk: 'low' }
  const story = (n: number): IssueFacts => issueFacts(REPO, n, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 49 + n, url: `https://github.com/${REPO}/pull/${49 + n}` }] })
  const block = (sha: string, findings: ReviewBlock['findings']): ReviewBlock => ({ procedure: 'moscow', sha, findings })
  const OPEN: ReviewBlock['findings'] = [
    { id: 'f1', level: 'M', title: 'the guard skips an empty list' },
    { id: 'f2', level: 'S', title: 'no test for the retry path' },
    { id: 'f3', level: 'C', title: 'rename a helper' },
  ]
  const pr = (n: number, sha: string, over: Partial<ReturnType<typeof prSnapshot>> = {}) => prSnapshot(REPO, 49 + n, { headSha: sha, closes: [storyKey(n)], review: block(sha, OPEN), ...over })
  const held = (prs = [pr(1, 'sha-1-a')], policy: Partial<RepoPolicy> = REVIEWING, automation: AutomationRecord[] = []) => rig({ issues: [story(1)], prs, policy: { [REPO]: policy }, automation })
  const fixLaunches = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.op === 'fix')
  const spent = (shas: string[]): AutomationRecord[] => shas.map((key) => ({ threadId: prKey(50), rule: 'ai-fix', key, value: null, at: NOW.toISOString() }) as AutomationRecord)

  it('launches one Fix for a green PR held on open required findings, recorded by head sha, and no review', async () => {
    const r = held()
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([{ key: prKey(50), op: 'fix', flags: undefined }])
    expect(ruleRecords(r, 'ai-fix')).toEqual([[prKey(50), 'sha-1-a', null]])
    expect(r.calls.launch.filter((l) => l.op === 'review')).toEqual([])
  })

  it('makes no second launch for the same head sha', async () => {
    const r = held()
    await r.runner.pass()
    await r.runner.pass()
    expect(fixLaunches(r)).toHaveLength(1)
  })

  // docketship#2: the author thread of a PR that opened seconds ago has not linked it, so a Fix beside it would be a second author.
  it('launches no ai-fix for a PR that opened 44 s before the tick, and one once the PR is older than FIX_NEW_PR_WAIT_MS', async () => {
    const opened = (ageMs: number) => new Date(NOW.getTime() - ageMs).toISOString()
    const fresh = held([pr(1, 'sha-1-a', { createdAt: opened(44_000) })])
    await fresh.runner.pass()
    expect(fixLaunches(fresh)).toEqual([])
    expect(ruleRecords(fresh, 'ai-fix')).toEqual([])
    const aged = held([pr(1, 'sha-1-a', { createdAt: opened(FIX_NEW_PR_WAIT_MS + 1_000) })])
    await aged.runner.pass()
    expect(fixLaunches(aged)).toHaveLength(1)
  })

  it('gives a new head sha its own Fix, and stops at three per PR', async () => {
    const capped = held([pr(1, 'sha-1-d')], REVIEWING, spent(['sha-1-a', 'sha-1-b', 'sha-1-c']))
    await capped.runner.pass()
    expect(fixLaunches(capped)).toEqual([])
    const fresh = held([pr(1, 'sha-1-b')], REVIEWING, spent(['sha-1-a']))
    await fresh.runner.pass()
    expect(fixLaunches(fresh)).toHaveLength(1)
  })

  it('launches no Fix when the only open findings sit outside the required set', async () => {
    const r = held([pr(1, 'sha-1-a', { review: block('sha-1-a', [{ id: 'f3', level: 'C', title: 'rename a helper' }]) })])
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })

  it('launches nothing while the checks are pending or red', async () => {
    for (const checks of ['pending', 'failure'] as const) {
      const r = held([pr(1, 'sha-1-a', { checks })])
      await r.runner.pass()
      expect(ruleRecords(r, 'ai-fix')).toEqual([])
    }
  })

  it('launches nothing for a repo whose afterPr is checks or none, or that has no autostart', async () => {
    for (const policy of [{ ...REVIEWING, afterPr: 'checks' }, { ...REVIEWING, afterPr: 'none' }, { afterPr: 'ai-review', risk: 'low' }] as Partial<RepoPolicy>[]) {
      const r = held([pr(1, 'sha-1-a')], policy)
      await r.runner.pass()
      expect(ruleRecords(r, 'ai-fix')).toEqual([])
    }
  })

  it('launches no Fix for a review that is pending, stale or cleared; a pending one gets its review', async () => {
    const pending = held([pr(1, 'sha-1-a', { review: null })])
    await pending.runner.pass()
    expect(fixLaunches(pending)).toEqual([])
    expect(pending.calls.launch.filter((l) => l.op === 'review')).toHaveLength(1)
    const stale = held([pr(1, 'sha-1-b', { review: block('sha-1-a', OPEN) })])
    await stale.runner.pass()
    expect(fixLaunches(stale)).toEqual([])
    const cleared = held([pr(1, 'sha-1-a', { review: block('sha-1-a', [{ id: 'f1', level: 'M', title: 'a', disposition: { kind: 'fixed' } }]) })])
    await cleared.runner.pass()
    expect(fixLaunches(cleared)).toEqual([])
  })

  // docketship#3904: the same worktree probe the red-PR Fix pick reads (docketship#3811); a refused ai-fix launch spends the head sha.
  describe('for a PR whose worktree a live thread holds (docketship#3904)', () => {
    const BRANCH = 'feature/widgets'
    const liveOnBranch = threadFacts('thr-author', { branch: BRANCH })
    const probed = (extra: Partial<RigInput> = {}) => rig({ issues: [story(1)], prs: [pr(1, 'sha-1-a', { headRef: BRANCH })], policy: { [REPO]: REVIEWING }, ...extra })

    it('launches no Fix and writes no ai-fix record while the agent reports the live thread worktree dirty', async () => {
      const asked: Array<{ repo: string; branch: string }> = []
      const r = probed({ threads: [liveOnBranch], worktreeDirty: async (probe) => (asked.push(probe), true) })
      await r.runner.pass()
      expect(asked).toEqual([{ repo: REPO, branch: BRANCH }])
      expect(fixLaunches(r)).toEqual([])
      expect(ruleRecords(r, 'ai-fix')).toEqual([])
    })

    it('launches the Fix when the agent reports the worktree clean', async () => {
      const r = probed({ threads: [liveOnBranch], worktreeDirty: async () => false })
      await r.runner.pass()
      expect(fixLaunches(r)).toHaveLength(1)
      expect(ruleRecords(r, 'ai-fix')).toEqual([[prKey(50), 'sha-1-a', null]])
    })

    it('still picks the PR when the agent cannot answer, and warns', async () => {
      const r = probed({ threads: [liveOnBranch], worktreeDirty: async () => { throw new Error('agent offline') } })
      await r.runner.pass()
      expect(fixLaunches(r)).toHaveLength(1)
      expect(ruleRecords(r, 'ai-fix')).toEqual([[prKey(50), 'sha-1-a', null]])
      expect(r.calls.warnings.join('\n')).toContain('agent offline')
    })

    it('does not ask the agent when no live thread holds the branch', async () => {
      let asked = 0
      const settled = threadFacts('thr-author', { branch: BRANCH, settledAt: iso('2026-10-09T10:00:00Z') })
      const r = probed({ threads: [settled], worktreeDirty: async () => (asked += 1, true) })
      await r.runner.pass()
      expect(asked).toBe(0)
      expect(fixLaunches(r)).toHaveLength(1)
    })

    it('picks the PR as before when the hub has no worktree probe', async () => {
      const r = probed({ threads: [liveOnBranch] })
      await r.runner.pass()
      expect(fixLaunches(r)).toHaveLength(1)
    })
  })
})

describe('hub autostart holds new stories while the open story PR backlog is over autostart.pr_backlog_max (docketship#3833)', () => {
  /** One red story PR (#50, closing story 1), `others` green story PRs, and one ready story (#2) with no PR. */
  const world = (others: number, autostart: RepoPolicy['autostart']) =>
    rig({
      issues: [
        issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] }),
        issueFacts(REPO, 2, { labels: ['approved'] }),
      ],
      prs: [
        prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-1-a', closes: [storyKey(1)] }),
        ...Array.from({ length: others }, (_, i) => prSnapshot(REPO, 100 + i, { checks: 'success', headSha: `sha-${100 + i}`, closes: [storyKey(100 + i)] })),
      ],
      policy: { [REPO]: { autostart } },
    })

  it('launches the Fix and starts no story with 21 open story PRs and a limit of 20', async () => {
    const r = world(20, { max: 3, labels: ['approved'], prBacklogMax: 20 })
    await r.runner.pass()
    expect(r.calls.launch.map((l) => [l.key, l.op])).toEqual([[prKey(50), 'fix']])
  })

  it('launches the Fix and the story with 20 open story PRs and a limit of 20', async () => {
    const r = world(19, { max: 3, labels: ['approved'], prBacklogMax: 20 })
    await r.runner.pass()
    expect(r.calls.launch.map((l) => [l.key, l.op]).sort()).toEqual([[prKey(50), 'fix'], [storyKey(2), 'start']])
  })

  it('keeps today\'s order for a repo with no pr_backlog_max, however many PRs are open', async () => {
    const r = world(40, { max: 3, labels: ['approved'] })
    await r.runner.pass()
    expect(r.calls.launch.map((l) => [l.key, l.op]).sort()).toEqual([[prKey(50), 'fix'], [storyKey(2), 'start']])
  })
})

// docketship#3811: the Fix pick skips a red PR whose branch a live thread holds with uncommitted edits, so the launch is not refused (a refused Fix launch spends the head sha).
describe('hub Fix pick for a PR whose worktree a live thread holds (docketship#3811)', () => {
  const closing = [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }]
  const BRANCH = 'feature/widgets'
  const liveOnBranch = threadFacts('thr-author', { branch: BRANCH })
  const redPr = (extra: Partial<RigInput> = {}): RigInput => ({
    issues: [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: closing })],
    prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-1-a', headRef: BRANCH, closes: [storyKey(1)] })],
    policy: { [REPO]: AUTOSTART },
    ...extra,
  })
  const fixLaunches = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.op === 'fix')

  it('launches no Fix and writes no fix record while the agent reports the live thread worktree dirty', async () => {
    const asked: Array<{ repo: string; branch: string }> = []
    const r = rig(redPr({ threads: [liveOnBranch], worktreeDirty: async (probe) => (asked.push(probe), true) }))
    await r.runner.pass()
    expect(asked).toEqual([{ repo: REPO, branch: BRANCH }])
    expect(fixLaunches(r)).toEqual([])
    expect(ruleRecords(r, 'fix')).toEqual([])
  })

  it('asks the agent once a minute for a branch, not once a pass', async () => {
    let asked = 0
    const r = rig(redPr({ threads: [liveOnBranch], worktreeDirty: async () => (asked += 1, true) }))
    await r.runner.pass()
    await r.runner.pass()
    expect(asked).toBe(1)
    expect(fixLaunches(r)).toEqual([])
  })

  it('launches the Fix when the agent reports the worktree clean', async () => {
    const r = rig(redPr({ threads: [liveOnBranch], worktreeDirty: async () => false }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: false } }])
  })

  it('does not ask the agent when no live thread holds the branch', async () => {
    let asked = 0
    const settled = threadFacts('thr-author', { branch: BRANCH, settledAt: iso('2026-10-09T10:00:00Z') })
    const r = rig(redPr({ threads: [settled], worktreeDirty: async () => (asked += 1, true) }))
    await r.runner.pass()
    expect(asked).toBe(0)
    expect(fixLaunches(r)).toHaveLength(1)
  })

  it('still picks the red PR when the agent cannot answer, and warns', async () => {
    const r = rig(redPr({ threads: [liveOnBranch], worktreeDirty: async () => { throw new Error('agent offline') } }))
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([{ key: prKey(50), op: 'fix', flags: { unsettled: false } }])
    expect(r.calls.warnings.join('\n')).toContain('agent offline')
  })

  it('picks the red PR as before when the hub has no worktree probe', async () => {
    const r = rig(redPr({ threads: [liveOnBranch] }))
    await r.runner.pass()
    expect(fixLaunches(r)).toHaveLength(1)
  })
})

// docketship#4678: a post-merge check that ends failed starts a thread that finds the cause and fixes it, instead of parking a question for the owner.
describe('hub post-merge fix launch (docketship#4678)', () => {
  const SHA = 'merge-sha'
  const intent: AutomationRecord = { threadId: prKey(50), rule: 'post-merge-intent', key: SHA, value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/x' }), at: iso('2026-10-09T11:00:00Z') }
  const run = (value: string | null): AutomationRecord => ({ threadId: prKey(50), rule: 'post-merge', key: SHA, value, at: iso('2026-10-09T11:30:00Z') })
  const failed = [intent, run(null), run('failed'), run(null), run('failed'), run(null), run('failed')]
  const settle = async (r: ReturnType<typeof rig>): Promise<void> => void (await r.runner.pass(), await new Promise((resolve) => setTimeout(resolve, 10)))
  const fixLaunches = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.op === 'thread-on-this')

  it('launches one thread on the closing story and parks nothing', async () => {
    const r = rig({ automation: failed, policy: { [REPO]: AUTOSTART } })
    await settle(r)
    expect(fixLaunches(r)).toEqual([{ key: storyKey(7), op: 'thread-on-this', flags: { text: postMergeFixText({ repo: REPO, pr: 50, sha: SHA, what: '3 failed runs' }) } }])
    expect(r.calls.admits).toContain(`${storyKey(7)} thread-on-this`)
    expect(r.calls.labels).toEqual([])
    expect(r.parkedOf(7)).toEqual([])
    expect(r.parkedOf(8)).toEqual([])
    expect(r.calls.comments).toEqual([{ repo: REPO, pr: 50, body: 'docketship post-merge: 3 failed runs at `merge-sha`; a thread starts to find the cause and fix it in a new PR (no reopen, no revert).' }])
    expect(ruleRecords(r, 'post-merge').filter((x) => x[2] === 'escalated')).toEqual([[prKey(50), SHA, 'escalated']])
    expect(ruleRecords(r, 'post-merge-fix')).toEqual([[prKey(50), SHA, 'launched']])
  })

  it('launches the same way for three starts that never recorded an outcome', async () => {
    const r = rig({ automation: [intent, run(null), run(null), run(null)], policy: { [REPO]: AUTOSTART } })
    await settle(r)
    expect(fixLaunches(r)).toHaveLength(1)
    expect(fixLaunches(r)[0]!.flags?.text).toContain('3 runs started and never recorded an outcome')
    expect(r.calls.labels).toEqual([])
  })

  it('starts one thread per merge sha when the sha fails again', async () => {
    const r = rig({ automation: failed, policy: { [REPO]: AUTOSTART } })
    await settle(r)
    r.automation.push(run(null), run('failed'))
    await settle(r)
    await settle(r)
    expect(fixLaunches(r)).toHaveLength(1)
    expect(r.calls.comments).toHaveLength(1)
    expect(ruleRecords(r, 'post-merge-fix')).toHaveLength(1)
  })

  it('starts no second thread when the first launch left its claim but the records were lost', async () => {
    const effects = createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW })
    const first = rig({ automation: failed, policy: { [REPO]: AUTOSTART }, effects })
    await settle(first)
    expect(fixLaunches(first)).toHaveLength(1)
    const second = rig({ automation: failed, policy: { [REPO]: AUTOSTART }, effects })
    await settle(second)
    expect(fixLaunches(second)).toEqual([])
  })

  it('takes a thread slot like an autostart: with none free it launches and writes nothing, then launches once one frees', async () => {
    const prefs = { 'settings:thread-limits:beta': JSON.stringify({ autostartsPerHour: 0 }) }
    const full = rig({ automation: failed, policy: { [REPO]: AUTOSTART }, prefs })
    await settle(full)
    expect(fixLaunches(full)).toEqual([])
    expect(full.calls.comments).toEqual([])
    expect(ruleRecords(full, 'post-merge').filter((x) => x[2] === 'escalated')).toEqual([])
    const free = rig({ automation: failed, policy: { [REPO]: AUTOSTART } })
    await settle(free)
    expect(fixLaunches(free)).toHaveLength(1)
  })

  it('leaves the record unwritten when the verb queued the press, so the next pass tries again', async () => {
    const r = rig({ automation: failed, policy: { [REPO]: AUTOSTART }, launched: false })
    await settle(r)
    expect(fixLaunches(r)).toHaveLength(1)
    expect(ruleRecords(r, 'post-merge').filter((x) => x[2] === 'escalated')).toEqual([])
    expect(ruleRecords(r, 'post-merge-fix')).toEqual([])
    expect(r.calls.comments).toEqual([])
  })

  it('still parks the question in a repo that has no autostart', async () => {
    const r = rig({ automation: failed })
    await settle(r)
    expect(fixLaunches(r)).toEqual([])
    expect(r.calls.labels).toEqual([`${storyKey(7)} needs-decision`, `${storyKey(8)} needs-decision`])
    expect(r.parkedOf(7)).toHaveLength(1)
    expect(r.calls.comments[0]?.body).toContain('the story parks as needs-decision')
  })

  describe('a closed story already parked with the question', () => {
    const question = postMergeQuestion({ repo: REPO, pr: 50, sha: SHA, what: '3 failed runs' })
    const bullet = `\n## Parked\n\n- ${question.text}\n  <!-- docketship:park ${question.id} -->\n`
    const escalated: AutomationRecord[] = [intent, run(null), run('failed'), run('escalated')]
    const closed = (): IssueFacts => issueFacts(REPO, 7, { state: 'closed', labels: ['story', 'needs-decision'], closedAsks: [question.text], closedAt: '2026-10-09T09:00:00.000Z' })
    const parkedRig = (over: Partial<Parameters<typeof rig>[0]> = {}) => {
      const r = rig({ issues: [closed()], automation: escalated, policy: { [REPO]: AUTOSTART }, ...over })
      r.issueOf(7).body = `About 7.\n${bullet}\n## RESUME\n\nPhase: DONE\n`
      return r
    }

    it('turns the bullet into a launch: the thread starts and the bullet gets the first option as its answer', async () => {
      const r = parkedRig()
      await settle(r)
      expect(fixLaunches(r)).toEqual([{ key: storyKey(7), op: 'thread-on-this', flags: { text: postMergeFixText({ repo: REPO, pr: 50, sha: SHA, what: '3 failed runs' }) } }])
      expect(r.parkedOf(7)).toEqual([])
      expect(r.issueOf(7).body).toContain('  - Answer: (a) Find the cause and fix it in a new PR: docketship started a fix thread on 2026-10-09.')
      expect(r.issueOf(7).body).toContain('## RESUME\n\nPhase: DONE')
      expect(ruleRecords(r, 'post-merge-fix')).toEqual([[prKey(50), SHA, 'launched']])
      expect(r.calls.comments).toEqual([])
    })

    it('starts no second thread on a later pass', async () => {
      const r = parkedRig()
      await settle(r)
      await settle(r)
      expect(fixLaunches(r)).toHaveLength(1)
    })

    it('starts no thread for a merge sha whose fix thread already started', async () => {
      const r = parkedRig({ automation: [...escalated, { threadId: prKey(50), rule: 'post-merge-fix', key: SHA, value: 'launched', at: iso('2026-10-09T11:40:00Z') }] })
      await settle(r)
      expect(fixLaunches(r)).toEqual([])
    })

    it('clears seven parked cards: one thread and one answer each, and no card left to ask', async () => {
      // The seven prediction cards of 2026-11-28: seven closed stories, each parked with its own PR and merge sha.
      const numbers = [1, 2, 3, 4, 5, 6, 7]
      const shaOf = (n: number): string => `sha-${n}`
      const questionOf = (n: number) => postMergeQuestion({ repo: REPO, pr: 50 + n, sha: shaOf(n), what: '3 failed runs' })
      const records = numbers.flatMap((n): AutomationRecord[] => [
        { threadId: prKey(50 + n), rule: 'post-merge', key: shaOf(n), value: 'failed', at: iso('2026-10-09T11:30:00Z') },
        { threadId: prKey(50 + n), rule: 'post-merge', key: shaOf(n), value: 'escalated', at: iso('2026-10-09T11:40:00Z') },
      ])
      const issues = numbers.map((n) => issueFacts(REPO, n, { state: 'closed', labels: ['story', 'needs-decision'], closedAsks: [questionOf(n).text], closedAt: '2026-10-09T09:00:00.000Z' }))
      // The fake verb starts no visible thread, so each launch holds a slot of its own; a cap of 20 leaves room for all seven.
      const r = rig({ issues, automation: records, policy: { [REPO]: AUTOSTART }, prefs: { 'settings:thread-limits:beta': JSON.stringify({ maxThreads: 20 }) } })
      for (const n of numbers) r.issueOf(n).body = `About ${n}.\n\n## Parked\n\n- ${questionOf(n).text}\n  <!-- docketship:park ${questionOf(n).id} -->\n`
      for (let pass = 0; pass < 3; pass += 1) await settle(r)
      expect(fixLaunches(r).map((l) => l.key).sort()).toEqual(numbers.map(storyKey).sort())
      expect(ruleRecords(r, 'post-merge-fix')).toHaveLength(7)
      for (const n of numbers) {
        expect(r.parkedOf(n)).toEqual([])
        expect(r.issueOf(n).body).toContain('  - Answer: (a) Find the cause and fix it in a new PR')
      }
    })

    it('leaves the card alone in a repo that has no autostart', async () => {
      const r = parkedRig({ policy: {} })
      await settle(r)
      expect(fixLaunches(r)).toEqual([])
      expect(r.parkedOf(7)).toHaveLength(1)
    })
  })
})

// docketship#4934: the runner reads the Claude accounts' weekly use and slows autostart when every account runs ahead of its pace, and stops it at the launch cap.
describe('hub launch class follows the weekly usage pace (docketship#4934)', () => {
  const DAY = 86_400_000
  const account = (key: string, used: number, elapsed: number, ageMin = 5): StoredAccountUsage => {
    const at = NOW.getTime() - ageMin * 60_000
    return { key, label: key, kind: 'claude-subscription', points: [{ at, lastAt: at, windows: [{ name: '7d', usedPct: used, resetAt: new Date(NOW.getTime() + (1 - elapsed) * 7 * DAY).toISOString() }] }] }
  }
  const prefs = { 'settings:thread-limits:beta': JSON.stringify({ maxThreads: 50, autostartsPerHour: 10 }), 'settings:thread-limits': JSON.stringify({ total: { reserveSlots: 0 } }) }
  const stories = (n: number): IssueFacts[] => Array.from({ length: n }, (_, i) => issueFacts(REPO, i + 1, { labels: ['approved'] }))
  const launchedBy = async (readings: StoredAccountUsage[] | undefined, n = 12): Promise<string[]> => {
    const r = rig({ issues: stories(n), policy: { [REPO]: { ...AUTOSTART, autostart: { max: 50, labels: ['approved'] } } }, prefs, ...(readings === undefined ? {} : { usage: () => readings }) })
    return (await r.runner.pass()).launched
  }

  it('launches fewer stories in an hour while every account runs ahead of its pace', async () => {
    const saved = await launchedBy(undefined)
    expect(saved).toHaveLength(10)
    // 42% used (0.6 of the 70% launch cap) at 20% elapsed: 0.4 / 0.8 of the saved rate of 10.
    expect(await launchedBy([account('a', 42, 0.2), account('b', 49, 0.2)])).toHaveLength(5)
  })

  it('an account behind its pace, and a pool with no readings, leave the saved rate', async () => {
    expect(await launchedBy([account('a', 42, 0.2), account('b', 10, 0.9)])).toHaveLength(10)
    expect(await launchedBy([])).toHaveLength(10)
  })

  it('an account with a reading older than an hour counts as no room', async () => {
    expect(await launchedBy([account('a', 10, 0.9, 90)])).toEqual([])
    expect(await launchedBy([account('a', 10, 0.9, 90), account('b', 42, 0.2)])).toHaveLength(5)
  })

  it('at the launch cap an autostart, a retry and a Fix launch nothing, the hub log names the hold once, and a press still launches', async () => {
    const capped = [account('a', 72, 0.5), account('b', 90, 0.5)]
    const auto = rig({ issues: stories(2), policy: { [REPO]: AUTOSTART }, usage: () => capped })
    await auto.runner.pass()
    await auto.runner.pass()
    expect(auto.calls.launch).toEqual([])
    expect(auto.calls.warnings.filter((w) => w.includes('usage hold'))).toHaveLength(1)
    const retry = rig({ issues: [issueFacts(REPO, 1)], launches: [failedLaunch('thr-1', storyKey(1), 'internal')], usage: () => capped })
    await retry.runner.pass()
    expect(retry.calls.launch).toEqual([])
    const fix = rig({
      issues: [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })],
      prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-1-a', closes: [storyKey(1)] })],
      policy: { [REPO]: AUTOSTART },
      usage: () => capped,
    })
    await fix.runner.pass()
    expect(fix.calls.launch).toEqual([])
    const press = rig({ queue: [storyKey(7)], issues: [issueFacts(REPO, 7)], usage: () => capped })
    expect((await press.runner.pass()).drained).toEqual([storyKey(7)])
  })
})

// docketship#5012: the pace follows the pool, and Fix, review and cleanup launches draw on the same paced hourly budget as autostart.
describe('hub launch class follows the pool pace (docketship#5012)', () => {
  const DAY = 86_400_000
  /** An account at `used` percent with its week `elapsed` gone, burning `slope` points an hour (a reading 90 minutes ago and one 5 minutes ago). */
  const burning = (key: string, used: number, elapsed: number, slope: number): StoredAccountUsage => {
    const resetAt = new Date(NOW.getTime() + (1 - elapsed) * 7 * DAY).toISOString()
    const point = (minutesAgo: number, usedPct: number) => ({ at: NOW.getTime() - minutesAgo * 60_000, lastAt: NOW.getTime() - minutesAgo * 60_000, windows: [{ name: '7d' as const, usedPct, resetAt }] })
    return { key, label: key, kind: 'claude-subscription', points: [point(90, used - slope * 1.4), point(5, used)] }
  }
  const prefs = { 'settings:thread-limits:beta': JSON.stringify({ maxThreads: 50, autostartsPerHour: 10 }), 'settings:thread-limits': JSON.stringify({ total: { reserveSlots: 0 } }) }
  const stories = (n: number): IssueFacts[] => Array.from({ length: n }, (_, i) => issueFacts(REPO, i + 1, { labels: ['approved'] }))
  const launchedBy = async (readings: StoredAccountUsage[]): Promise<string[]> => {
    const r = rig({ issues: stories(12), policy: { [REPO]: { ...AUTOSTART, autostart: { max: 50, labels: ['approved'] } } }, prefs, usage: () => readings })
    return (await r.runner.pass()).launched
  }
  // Both accounts are behind their own pace (10% used at 50% of the week), so #4934 alone keeps the saved rate of 10. They burn 4 points an hour each: the pool (120 points of headroom) reaches the cap in 15 h, 69 h before the first reset.
  const poolRunningOut = [burning('a', 10, 0.5, 4), burning('b', 10, 0.5, 4)]
  const poolQuiet = [burning('a', 10, 0.5, 0.2), burning('b', 10, 0.5, 0.2)]

  it('launches fewer stories while the pool reaches the launch cap before the first reset, and the saved rate stands when it does not', async () => {
    expect(await launchedBy(poolQuiet)).toHaveLength(10)
    // 15 h of 84 h: floor(10 x 0.18) = 1.
    expect(await launchedBy(poolRunningOut)).toHaveLength(1)
  })

  it('with no pool projection the per-account pace of #4934 applies as before', async () => {
    const one = (used: number, elapsed: number): StoredAccountUsage => ({ key: 'a', label: 'a', kind: 'claude-subscription', points: [{ at: NOW.getTime() - 300_000, lastAt: NOW.getTime() - 300_000, windows: [{ name: '7d' as const, usedPct: used, resetAt: new Date(NOW.getTime() + (1 - elapsed) * 7 * DAY).toISOString() }] }] })
    // One reading each: no slope, so the pool is unknown. 42% at 20% elapsed: 0.4 / 0.8 of 10.
    expect(await launchedBy([one(42, 0.2)])).toHaveLength(5)
    expect(await launchedBy([])).toHaveLength(10)
  })

  describe('a Fix, a review and a cleanup count against the paced budget', () => {
    const spent = (kind: 'fix' | 'review' | 'cleanup', n: number): LaunchRecord[] => Array.from({ length: n }, (_, i) => launchRecord(`thr-spent-${kind}-${i}`, storyKey(100 + i), { kind, autostart: true, createdAt: iso('2026-10-09T11:40:00Z'), attemptedAt: iso('2026-10-09T11:40:00Z') }))
    const fixRig = (over: Partial<RigInput>) => rig({
      issues: [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })],
      prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-1-a', closes: [storyKey(1)] })],
      policy: { [REPO]: AUTOSTART },
      prefs,
      ...over,
    })

    it('holds a Fix while the paced budget is spent, and launches it with no pace in force', async () => {
      // Rate in force 1 an hour; a review of another story already drew it.
      const held = fixRig({ launches: spent('review', 1), usage: () => poolRunningOut })
      await held.runner.pass()
      expect(held.calls.launch.filter((c) => c.op === 'fix')).toEqual([])
      // The same ledger with no pace: the saved rate of 10 is not spent, and today's counting is unchanged.
      const free = fixRig({ launches: spent('review', 1), usage: () => poolQuiet })
      await free.runner.pass()
      expect(free.calls.launch.map((c) => c.op)).toContain('fix')
    })

    it('counts a launch of any of the three kinds, and a Fix is allowed again once the record is an hour old', async () => {
      for (const kind of ['fix', 'review', 'cleanup'] as const) {
        const r = fixRig({ launches: spent(kind, 1), usage: () => poolRunningOut })
        await r.runner.pass()
        expect(r.calls.launch.filter((c) => c.op === 'fix'), kind).toEqual([])
      }
      const later = fixRig({ launches: spent('review', 1), usage: () => poolRunningOut, clock: () => new Date(NOW.getTime() + 45 * 60_000) })
      await later.runner.pass()
      expect(later.calls.launch.map((c) => c.op)).toContain('fix')
    })

    it('a press the owner makes still launches while the paced budget is spent', async () => {
      const press = rig({ queue: [storyKey(7)], issues: [issueFacts(REPO, 7)], launches: spent('review', 1), prefs, usage: () => poolRunningOut })
      expect((await press.runner.pass()).drained).toEqual([storyKey(7)])
    })
  })
})

// docketship#5328: the Studio agent answered 5,823 `worktree-dirty` commands in 105 minutes (one per red PR per pass, 60 s apart). One pass sends one command per repo, and a clean answer stands for 10 minutes.
describe('hub worktree-dirty probe load (docketship#5328)', () => {
  const REPO_B = 'acme/other'
  const branchOf = (n: number) => `story/${n}-widget`
  const redPrs = (count: number, repo = REPO) => Array.from({ length: count }, (_, i) => prSnapshot(repo, 50 + i, { checks: 'failure', headSha: `sha-${i}-a`, headRef: branchOf(50 + i), closes: [storyKey(i + 1)] }))
  const liveOn = (branch: string, id = `thr-${branch}`) => threadFacts(id, { branch })
  const world = (extra: Partial<RigInput> = {}): RigInput => ({
    issues: Array.from({ length: 6 }, (_, i) => issueFacts(REPO, i + 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50 + i, url: `https://github.com/${REPO}/pull/${50 + i}` }] })),
    prs: redPrs(6),
    policy: { [REPO]: AUTOSTART },
    ...extra,
  })

  it('sends one command with every held branch of the repo in one Fix pass', async () => {
    const sent: Array<{ repo: string; branches: string[] }> = []
    const prs = redPrs(5)
    const r = rig(world({ prs, threads: prs.map((p) => liveOn(p.headRef)), worktreesDirty: async (probe) => (sent.push(probe), []) }))
    await r.runner.pass()
    expect(sent).toEqual([{ repo: REPO, branches: prs.map((p) => p.headRef) }])
  })

  it('skips the PRs the agent reports dirty and picks no more than the clean ones', async () => {
    const prs = redPrs(2)
    const r = rig(world({ prs, threads: prs.map((p) => liveOn(p.headRef)), worktreesDirty: async () => [prs[0]?.headRef ?? ''] }))
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'fix').map((l) => l.key)).toEqual([prKey(51)])
  })

  it('does not ask again within 10 minutes about a PR whose head and thread are unchanged since a clean answer', async () => {
    let at = NOW.getTime()
    const sent: Array<{ repo: string; branches: string[] }> = []
    const prs = redPrs(1)
    const r = rig(world({ prs, threads: [liveOn(branchOf(50))], clock: () => new Date(at), worktreesDirty: async (probe) => (sent.push(probe), []) }))
    await r.runner.pass()
    at += 9 * 60_000
    await r.runner.pass()
    expect(sent).toHaveLength(1)
    at += 2 * 60_000
    await r.runner.pass()
    expect(sent).toHaveLength(2)
  })

  it('asks again at once when the PR head sha changed since a clean answer', async () => {
    let at = NOW.getTime()
    const sent: Array<{ repo: string; branches: string[] }> = []
    const prs = redPrs(1)
    const r = rig(world({ prs, threads: [liveOn(branchOf(50))], clock: () => new Date(at), worktreesDirty: async (probe) => (sent.push(probe), []) }))
    await r.runner.pass()
    prs[0] = prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-0-b', headRef: branchOf(50), closes: [storyKey(1)] })
    at += 61_000
    await r.runner.pass()
    expect(sent).toHaveLength(2)
  })

  it('asks again at once when another thread holds the branch since a clean answer', async () => {
    let at = NOW.getTime()
    const sent: Array<{ repo: string; branches: string[] }> = []
    const prs = redPrs(1)
    const threads = [liveOn(branchOf(50), 'thr-first')]
    const r = rig(world({ prs, threads, clock: () => new Date(at), worktreesDirty: async (probe) => (sent.push(probe), []) }))
    await r.runner.pass()
    threads[0] = liveOn(branchOf(50), 'thr-second')
    at += 61_000
    await r.runner.pass()
    expect(sent).toHaveLength(2)
  })

  it('asks a dirty answer again after a minute, since the thread may have committed', async () => {
    let at = NOW.getTime()
    const sent: Array<{ repo: string; branches: string[] }> = []
    const prs = redPrs(1)
    const r = rig(world({ prs, threads: [liveOn(branchOf(50))], clock: () => new Date(at), worktreesDirty: async (probe) => (sent.push(probe), [branchOf(50)]) }))
    await r.runner.pass()
    at += 61_000
    await r.runner.pass()
    expect(sent).toHaveLength(2)
  })

  it('sends one command per repo when PRs of two repos are held', async () => {
    const sent: Array<{ repo: string; branches: string[] }> = []
    const a = redPrs(2)
    const b = redPrs(1, REPO_B)
    const r = rig(world({ prs: [...a, ...b], threads: [...a, ...b].map((p) => liveOn(p.headRef)), policy: { [REPO]: AUTOSTART, [REPO_B]: AUTOSTART }, worktreesDirty: async (probe) => (sent.push(probe), []) }))
    await r.runner.pass()
    expect(sent.map((s) => [s.repo, s.branches.length]).sort()).toEqual([[REPO_B, 1], [REPO, 2]])
  })
})
