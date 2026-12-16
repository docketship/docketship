// docketship#4984: a red PR row busy on a Review launch that read `failed: not-listed` gets one relaunch in place, 30 minutes after the failure (the #1967 rule applied to a Review launch).
// The hub's launch class sends it as a Retry, which keeps the launch's thread id, command id and machine (docketship#4405). A second `not-listed` leaves the row for the owner, and its Fix note says so for `fix-clear`.
// docketship#5521: a Review launch that failed `internal` gets the same one relaunch per head sha (10 minutes after the failure, the `internal-retry` delay) and, once a second `internal` failure on that head follows, the same note.
// No test spawns `gh` or reaches T3; the launch runner is injected, and `fix-clear` reads the hub over HTTP.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type RepoPolicy, type SubjectKey } from '../../../src/core/model.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'
import { classifyFixNote } from '../../../src/core/red-card.js'
import { runFixClear } from '../../../src/cli/commands/fix-clear-cli.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { threadIdFor } from '../../../src/launch/ids.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/widgets'
const NOW = new Date('2026-12-03T12:00:00.000Z')
const MIN = 60_000
const SHA = 'sha-1-a'
const prKey = (n: number): SubjectKey => `pr:${REPO}#${n}`
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }

/** A Review launch T3 never listed: `failedAgoMs` before NOW its listed deadline (60 s after the send) passed, so the row reads `failed: not-listed` from then. */
const unlistedReview = (threadId: string, subjectKey: string, failedAgoMs: number, over: Partial<LaunchRecord> = {}): LaunchRecord => {
  const sentAt = new Date(NOW.getTime() - failedAgoMs - 60_000).toISOString()
  return { threadId, subjectKey, kind: 'review', commandId: 'cmd-review-1', attempts: 1, branch: null, args: {}, createdAt: sentAt, attemptedAt: sentAt, sentAt, step: 'thread', errorCode: null, errorText: null, dismissedAt: null, ...over } as LaunchRecord
}

/** A Review launch that failed with an `internal` error `failedAgoMs` before NOW. A Retry of it mints a new thread id, so a second failure carries another one. */
const internalReview = (threadId: string, subjectKey: string, failedAgoMs: number, over: Partial<LaunchRecord> = {}): LaunchRecord => {
  const at = new Date(NOW.getTime() - failedAgoMs).toISOString()
  return { threadId, subjectKey, kind: 'review', commandId: null, attempts: 1, branch: null, args: {}, createdAt: at, attemptedAt: at, sentAt: at, step: 'thread', errorCode: 'internal', errorText: 'TypeError: x is undefined', dismissedAt: null, ...over } as LaunchRecord
}

interface RigInput {
  prs?: ReturnType<typeof prSnapshot>[]
  launches: LaunchRecord[]
  automation?: AutomationRecord[]
  policy?: Partial<RepoPolicy>
  now?: Date
}

function rig(input: RigInput) {
  const automation: AutomationRecord[] = [...(input.automation ?? [])]
  const calls = { launch: [] as Array<{ key: string; op: string }> }
  let ids = 0
  const now = input.now ?? NOW
  const effects = createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => now })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github: () => ({ issues: [], prs: input.prs ?? [], envs: [], problem: null }),
      threads: () => [],
      ledger: () => ({ launches: [...input.launches], snoozes: [], automation: [...automation], adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...(input.policy ?? AUTOSTART) } } }) as never,
      startQueue: () => [],
      autostartRepos: () => null,
      disabledRepos: () => [],
      threadLimitPrefs: () => ({}),
      autostartLaunches: () => [],
      settle: async () => undefined,
    }, () => now),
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
    now: () => now,
    automation: { record: async (_id, record) => void automation.push(record), mark: async () => undefined },
    newId: () => `id-${(ids += 1)}`,
    warn: () => undefined,
  })
  return { runner, calls, automation }
}

const red = (over: Partial<ReturnType<typeof prSnapshot>> = {}) => prSnapshot(REPO, 50, { checks: 'failure', headSha: SHA, closes: [], ...over })
const relaunches = (r: ReturnType<typeof rig>) => r.automation.filter((a) => a.rule === 'review-relaunch').map((a) => [a.threadId, a.key, a.value])

describe('hub relaunch of a Review launch T3 never listed', () => {
  it('relaunches the launch once, 30 minutes after the failure, as a Retry that sends no Fix', async () => {
    const r = rig({ prs: [red()], launches: [unlistedReview('thr-r', prKey(50), 30 * MIN)] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: prKey(50), op: 'retry' }])
    expect(relaunches(r)).toEqual([[prKey(50), 'thr-r', null]])
    expect(r.automation.filter((a) => a.rule === 'fix')).toEqual([])
    await r.runner.pass()
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })

  it('waits until 30 minutes have passed on the injected clock', async () => {
    const early = rig({ prs: [red()], launches: [unlistedReview('thr-r', prKey(50), 30 * MIN - 1)] })
    await early.runner.pass()
    expect(early.calls.launch).toEqual([])
    expect(relaunches(early)).toEqual([])
    const later = rig({ prs: [red()], launches: [unlistedReview('thr-r', prKey(50), 30 * MIN - 1)], now: new Date(NOW.getTime() + 1) })
    await later.runner.pass()
    expect(later.calls.launch).toEqual([{ key: prKey(50), op: 'retry' }])
  })

  it('leaves the row for the owner when the relaunch also read not-listed', async () => {
    // The Retry keeps the launch's thread id, so the relaunch record names it: the launch record is the one the second failure reads.
    const spent: AutomationRecord = { threadId: prKey(50), rule: 'review-relaunch', key: 'thr-r', value: null, at: new Date(NOW.getTime() - 40 * MIN).toISOString() }
    const r = rig({ prs: [red()], launches: [unlistedReview('thr-r', prKey(50), 30 * MIN, { attempts: 2 })], automation: [spent] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
    expect(relaunches(r)).toEqual([[prKey(50), 'thr-r', null]])
  })

  it('gives a later Review launch of the same row its own relaunch', async () => {
    const spent: AutomationRecord = { threadId: prKey(50), rule: 'review-relaunch', key: 'thr-old', value: null, at: new Date(NOW.getTime() - 3 * 60 * MIN).toISOString() }
    const r = rig({ prs: [red()], launches: [unlistedReview('thr-new', prKey(50), 30 * MIN)], automation: [spent] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: prKey(50), op: 'retry' }])
  })

  it('leaves a repo with no autostart, a green PR, and a Review launch that failed with an error code', async () => {
    const noAutostart = rig({ prs: [red()], policy: {}, launches: [unlistedReview('thr-r', prKey(50), 30 * MIN)] })
    await noAutostart.runner.pass()
    expect(noAutostart.calls.launch).toEqual([])
    const green = rig({ prs: [red({ checks: 'success' })], launches: [unlistedReview('thr-r', prKey(50), 30 * MIN)] })
    await green.runner.pass()
    expect(green.calls.launch).toEqual([])
    const coded = rig({ prs: [red()], launches: [unlistedReview('thr-r', prKey(50), 30 * MIN, { errorCode: 'worktree', errorText: 'no checkout' })] })
    await coded.runner.pass()
    expect(coded.calls.launch.filter((l) => l.op === 'retry')).toEqual([])
    expect(relaunches(coded)).toEqual([])
  })
})

describe('hub relaunch of a Review launch that failed internal', () => {
  it('relaunches the launch once, 10 minutes after the failure, as a Retry that sends no Fix', async () => {
    const r = rig({ prs: [red()], launches: [internalReview('thr-i1', prKey(50), 10 * MIN)] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: prKey(50), op: 'retry' }])
    expect(relaunches(r)).toEqual([[prKey(50), `${SHA}:internal`, null]])
    expect(r.automation.filter((a) => a.rule === 'fix')).toEqual([])
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })

  it('waits until 10 minutes have passed', async () => {
    const early = rig({ prs: [red()], launches: [internalReview('thr-i1', prKey(50), 10 * MIN - 1)] })
    await early.runner.pass()
    expect(early.calls.launch).toEqual([])
    expect(relaunches(early)).toEqual([])
  })

  it('leaves the row for the owner when the relaunch also failed internal on the same head sha', async () => {
    // A Retry mints a new thread id, so the spent record names the head sha, not the launch.
    const spent: AutomationRecord = { threadId: prKey(50), rule: 'review-relaunch', key: `${SHA}:internal`, value: null, at: new Date(NOW.getTime() - 20 * MIN).toISOString() }
    const r = rig({ prs: [red()], launches: [internalReview('thr-i2', prKey(50), 10 * MIN)], automation: [spent] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
  })

  it('gives a new head sha its own relaunch', async () => {
    const spent: AutomationRecord = { threadId: prKey(50), rule: 'review-relaunch', key: 'sha-0-old:internal', value: null, at: new Date(NOW.getTime() - 3 * 60 * MIN).toISOString() }
    const r = rig({ prs: [red()], launches: [internalReview('thr-i3', prKey(50), 10 * MIN)], automation: [spent] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: prKey(50), op: 'retry' }])
  })

  it('leaves a Review launch that failed with another error code, and a repo with no autostart', async () => {
    const worktree = rig({ prs: [red()], launches: [internalReview('thr-w', prKey(50), 10 * MIN, { errorCode: 'worktree', errorText: 'no checkout' })] })
    await worktree.runner.pass()
    expect(worktree.calls.launch.filter((l) => l.op === 'retry')).toEqual([])
    const noAutostart = rig({ prs: [red()], policy: {}, launches: [internalReview('thr-i4', prKey(50), 10 * MIN)] })
    await noAutostart.runner.pass()
    expect(noAutostart.calls.launch).toEqual([])
  })
})

// The rows below are served by a hub that derives its own Fix notes, and `fix-clear` reads that hub over HTTP.
const TOKEN = 'test-token'
const HUB_REPO = 'acme/app'
const HUB_NOW = new Date('2026-12-03T12:00:00.000Z')
const KEY: SubjectKey = `pr:${HUB_REPO}#40`
const HUB_SHA = 'a'.repeat(40)
const iso = (time: string): string => `2026-12-03T${time}:00.000Z`

const PR: MirrorPr = {
  number: 40, title: 'feat: hub rows', state: 'open', draft: false, baseRef: 'develop', headRef: 'story/40-hub-rows', headSha: HUB_SHA, updatedAt: '2026-12-02T09:00:00Z',
  url: `https://github.com/${HUB_REPO}/pull/40`, merged: false, mergeable: true, reviewDecision: null, checks: 'failure', closes: [], labels: [], files: ['src/a.ts'], filesTruncated: false, additions: 1, deletions: 1,
} as MirrorPr

const REVIEW_THREAD = threadIdFor(KEY, 'cccccccc-cccc-4ccc-8ccc-000000000009')
const REVIEW_THREAD_2 = threadIdFor(KEY, 'cccccccc-cccc-4ccc-8ccc-00000000000a')
/** The Review launch whose last attempt, at `time`, T3 never listed: past the unsent deadline the row reads busy on `failed: not-listed`. */
const lostReview = (time: string, attempts: number): LaunchRecord => ({
  threadId: REVIEW_THREAD, subjectKey: KEY, kind: 'review', commandId: 'cccccccc-cccc-4ccc-8ccc-000000000090', attempts, branch: null, args: {},
  createdAt: iso(time), attemptedAt: iso(time), sentAt: iso(time), step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
})
/** The Review launch that failed `internal` at `time` (a Retry of it mints a new thread id, so this is the first or the second failure). */
const internalReviewLaunch = (time: string, threadId = REVIEW_THREAD): LaunchRecord => ({
  threadId, subjectKey: KEY, kind: 'review', commandId: null, attempts: 1, branch: null, args: {},
  createdAt: iso(time), attemptedAt: iso(time), sentAt: iso(time), step: 'thread', errorCode: 'internal', errorText: 'TypeError: x is undefined', dismissedAt: null,
})
const internalRelaunchRecord = (time: string): AutomationRecord => ({ threadId: KEY, rule: 'review-relaunch', key: `${HUB_SHA}:internal`, value: null, at: iso(time) })
const relaunchRecord = (time: string): AutomationRecord => ({ threadId: KEY, rule: 'review-relaunch', key: REVIEW_THREAD, value: null, at: iso(time) })

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

async function hub(automation: AutomationRecord[], launch: LaunchRecord): Promise<string> {
  const state = createMemoryStateStore()
  const mirrorStore = createStateStoreMirrorStore({ store: state })
  await mirrorStore.savePrs(HUB_REPO, [PR], [PR.number], [])
  await mirrorStore.saveMeta(HUB_REPO, { repo: HUB_REPO, defaultBranch: 'develop', etag: null })
  const github = createHubGithub({ store: state, repos: [HUB_REPO] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({
    token: TOKEN, version: '1', github, link: { ...link, connected: () => ['m1'] },
    rows: {
      now: () => HUB_NOW,
      fixPath: true,
      ledger: () => ({ launches: [launch], snoozes: [], automation, adopted: {} }),
      policy: () => ({ repos: { [HUB_REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 2, labels: ['approved'] } } } }),
    },
  })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return base
}

async function servedRow(base: string, why: 'not-listed' | 'internal' = 'not-listed'): Promise<PageRow> {
  const res = await fetch(`${base}/api/rows?%24limit=100`, { headers: { authorization: `Bearer ${TOKEN}` } })
  const row = ((await res.json()) as { data: PageRow[] }).data.find((candidate) => candidate.key === KEY)
  expect(row, KEY).toBeDefined()
  expect((row as PageRow).state).toMatchObject({ kind: 'busy', work: { kind: 'failed', why, launch: { kind: 'review' } }, facts: { kind: 'red', why: ['checks'] } })
  expect((row as PageRow).presentation).toMatchObject({ section: 'needs-you', need: 'fix' })
  return row as PageRow
}

async function fixClear(base: string): Promise<{ code: number; out: string }> {
  const out: string[] = []
  const code = await runFixClear([HUB_REPO], {
    fetch, now: () => HUB_NOW, hub: { url: base, token: TOKEN }, out: (text) => void out.push(text), err: (text) => void out.push(text),
    gh: { runSync: () => ({ stdout: JSON.stringify(Array.from({ length: 25 }, (_, i) => ({ number: i + 1 }))), stderr: '' }) },
  })
  return { code, out: out.join('') }
}

describe('a not-listed Review launch whose relaunch is spent', () => {
  it('reads a gated note and leaves the fix-clear count', async () => {
    const base = await hub([relaunchRecord('10:00')], lostReview('10:00', 2))
    const row = await servedRow(base)
    expect(fixNoteText(row.fixNote ?? '')).toBe('Review thread is not listed in T3 after its relaunch')
    expect(classifyFixNote(row.fixNote)).toEqual({ kind: 'relaunch-lost', note: 'Review thread is not listed in T3 after its relaunch', cause: 'unknown' })
    const run = await fixClear(base)
    expect(run.out).toContain('Fix rows a Fix thread can clear: 0')
    expect(run.out).toContain('Fix rows gated on a person or the launch cap, not counted: 1')
    expect(run.code).toBe(0)
  })
})

describe('a not-listed Review launch whose relaunch is unspent', () => {
  it.each([
    ['inside the 30-minute pause', lostReview('11:50', 1)],
    ['with its relaunch due', lostReview('10:00', 1)],
  ])('reads no Fix note and stays in the fix-clear count until the relaunch runs: %s', async (_name, launch) => {
    const base = await hub([], launch)
    expect((await servedRow(base)).fixNote).toBeNull()
    const run = await fixClear(base)
    expect(run.out).toContain('Fix rows a Fix thread can clear: 1')
    expect(run.code).toBe(1)
  })
})

// docketship#5521: prediction#2594 read `failed: internal` on a Review launch on 2026-12-06 and stayed in the fix-clear count with no note.
describe('an internal Review launch whose relaunch is spent', () => {
  it('reads the same gated note a spent not-listed relaunch reads, and leaves the fix-clear count', async () => {
    const base = await hub([internalRelaunchRecord('10:00')], internalReviewLaunch('10:20', REVIEW_THREAD_2))
    const row = await servedRow(base, 'internal')
    expect(fixNoteText(row.fixNote ?? '')).toBe('Review thread is not listed in T3 after its relaunch')
    expect(classifyFixNote(row.fixNote)).toEqual({ kind: 'relaunch-lost', note: 'Review thread is not listed in T3 after its relaunch', cause: 'unknown' })
    const run = await fixClear(base)
    expect(run.out).toContain('Fix rows a Fix thread can clear: 0')
    expect(run.out).toContain('Fix rows gated on a person or the launch cap, not counted: 1')
    expect(run.code).toBe(0)
  })
})

describe('an internal Review launch whose relaunch is unspent', () => {
  it('reads no Fix note and stays in the fix-clear count until the relaunch runs', async () => {
    const base = await hub([], internalReviewLaunch('11:55'))
    expect((await servedRow(base, 'internal')).fixNote).toBeNull()
    const run = await fixClear(base)
    expect(run.out).toContain('Fix rows a Fix thread can clear: 1')
    expect(run.code).toBe(1)
  })
})
