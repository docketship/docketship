// docketship#5286: a `dk.` thread whose issue or PR is confirmed closed settles whatever its ending, only when every condition that keeps the owner's threads out of the sweep is proven.
// The hub's settle runner runs against fakes: a thread list, a recorded command list, and the sweep's three reads.
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createT3Source } from '../../../packages/agent/src/source/t3-source.js'
import { tmpDir } from '../../helpers/tmp.js'
import { createT3Projection } from '../../helpers/t3-projection.js'
import { sweepCandidates } from '../../../src/core/closed-sweep.js'
import { readRelatedSubjects } from '../../../packages/hub/src/github-read/pr-state.js'
import { setRepoAliases } from '../../../src/core/repo-alias.js'
import { createSettleRunner } from '../../../packages/hub/src/automation-settle.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type IssueFacts, type LaunchRecord, type PrSnapshot, type Row, type SnoozeRecord, type ThreadFacts, type ThreadLaunch } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import { issue, iso, message, MIN, pr, REPO, run, STORY, T0, THREAD, thread } from '../../helpers/runtime-fixtures.js'
import { withRowFeed } from '../../helpers/hub-row-feed.js'

const launch = (over: Partial<LaunchRecord> = {}): LaunchRecord => ({ threadId: THREAD, subjectKey: STORY, kind: 'start', commandId: 'c1', branch: null, createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN), sentAt: iso(-60 * MIN), attempts: 1, step: 'thread', errorCode: null, errorText: null, autostart: true, ...over }) as LaunchRecord
/** A thread whose ending asks the owner something, on a story no snapshot holds. */
const asked = (over: Partial<ThreadFacts> = {}): ThreadFacts => thread({ messages: [message('m1', 'WAITING ON OWNER: pick a colour (the owner decides)')], openedAt: null, ownerTyped: false, serverUserMessages: [], lastVisitedAt: iso(-25 * 60 * MIN), ...over })

interface Options {
  threads?: ThreadFacts[]
  launches?: LaunchRecord[]
  threadLaunches?: ThreadLaunch[]
  snoozes?: SnoozeRecord[]
  adopted?: Record<string, never>
  issues?: IssueFacts[]
  prs?: PrSnapshot[]
  state?: (subject: string) => Promise<'open' | 'closed' | 'merged'>
  records?: AutomationRecord[]
  related?: (subject: string) => Promise<string[]>
  log?: (subject: string) => Promise<ReadonlyArray<{ layer: string; at?: string; entry: Record<string, unknown> }>>
  pending?: () => Promise<ReadonlySet<string>>
}

function rig(options: Options = {}) {
  const clock = { at: T0 }
  const threads = options.threads ?? [asked()]
  const settled: Array<{ threadId: string; rule: string | undefined }> = []
  const reads: string[] = []
  const records = new Map<string, AutomationRecord>((options.records ?? []).map((r) => [r.commandId!, r]))
  const runner = createSettleRunner({
    sources: withRowFeed({
      github: () => ({ issues: options.issues ?? [], prs: options.prs ?? [], envs: [], problem: null }),
      threads: async () => threads,
      ledger: () => ({ launches: options.launches ?? [launch()], ...(options.threadLaunches === undefined ? {} : { threadLaunches: options.threadLaunches }), adopted: options.adopted ?? {}, snoozes: options.snoozes ?? [], automation: [...records.values()] }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }),
    }, () => new Date(clock.at)),
    holds: async () => true,
    threads: { command: async (threadId, verb, _t, _m, _c, _p, rule) => { if (verb === 'settle') settled.push({ threadId, rule }); return { notes: [] } } },
    automation: { record: async (id, record) => void records.set(id, { ...record, commandId: id }), mark: async (id, status) => void (records.has(id) && records.set(id, { ...records.get(id)!, status })) },
    closedSweep: {
      state: async (subject) => { reads.push(subject); return (options.state ?? (async () => 'closed' as const))(subject) },
      related: async (subject) => (options.related ?? (async () => []))(subject),
      rowLog: options.log ?? (async () => []),
      pendingRequests: options.pending ?? (async () => new Set<string>()),
    },
    newId: (() => { let n = 0; return () => `rec-${++n}` })(),
    now: () => new Date(clock.at),
  })
  return { runner, settled, reads, records, clock }
}

describe('closed-subject sweep (docketship#5286)', () => {
  it('settles a thread whose story is confirmed closed whatever its ending, once', async () => {
    const r = rig()
    expect((await r.runner.pass()).settled).toEqual([{ rule: 'settle-closed', threadId: THREAD }])
    await r.runner.pass()
    expect(r.settled).toEqual([{ threadId: THREAD, rule: 'settle-closed' }])
    expect([...r.records.values()]).toMatchObject([{ rule: 'settle-closed', status: 'sent' }])
  })

  it('settles a thread whose story launched a newer thread since, from the record kept per thread', async () => {
    const newer = launch({ threadId: threadIdFor(STORY, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc') })
    const kept: ThreadLaunch = { threadId: THREAD, subjectKey: STORY, kind: 'start', createdAt: iso(-60 * MIN), autostart: true }
    const without = rig({ launches: [newer] })
    await without.runner.pass()
    expect(without.settled).toEqual([])
    const r = rig({ launches: [newer], threadLaunches: [kept] })
    await r.runner.pass()
    expect(r.settled).toEqual([{ threadId: THREAD, rule: 'settle-closed' }])
  })

  it('settles a thread of a merged PR that ended silently', async () => {
    const subject = `pr:${REPO}#7`
    const id = threadIdFor(subject, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    const r = rig({ threads: [asked({ threadId: id, messages: [message('m1', 'I looked at it.')], runs: [run('interrupted')] })], launches: [launch({ threadId: id, subjectKey: subject, kind: 'fix' })], state: async () => 'merged' })
    expect((await r.runner.pass()).settled).toEqual([{ rule: 'settle-closed', threadId: id }])
  })

  it('settles a thread whose newest message is a machine message', async () => {
    const r = rig({ threads: [asked({ messages: [message('m1', 'Asked.'), message('idle-compact:x', '/compact', { role: 'user', createdBy: 'agent', createdAt: iso(-MIN) })] })] })
    expect((await r.runner.pass()).settled).toEqual([{ rule: 'settle-closed', threadId: THREAD }])
  })

  const record = (over: Partial<AutomationRecord>): AutomationRecord => ({ commandId: 'other:1', threadId: THREAD, rule: 'nudge', key: null, value: null, at: iso(-30 * MIN), status: 'sent', ...over }) as AutomationRecord
  const linked = { pullRequests: [{ repo: REPO, number: 9, source: 'created' as const }] }

  it('settles a thread whose server-sent user messages docketship records all name', async () => {
    const r = rig({ threads: [asked({ serverUserMessages: ['nudge-1'] })], records: [record({ messageId: 'nudge-1' })] })
    expect((await r.runner.pass()).settled).toEqual([{ rule: 'settle-closed', threadId: THREAD }])
  })

  it('settles a thread the owner last opened a day ago, or never', async () => {
    for (const lastVisitedAt of [iso(-24 * 60 * MIN), null]) {
      expect((await rig({ threads: [asked({ lastVisitedAt })] }).runner.pass()).settled).toHaveLength(1)
    }
  })

  it('settles a thread whose linked PR also reads merged, and reads that PR', async () => {
    const r = rig({ threads: [asked(linked)] })
    expect((await r.runner.pass()).settled).toHaveLength(1)
    expect(r.reads).toEqual([STORY, `pr:${REPO}#9`])
  })

  it('tries again after a settle-closed record was dropped, and not after one that was sent or is still pending', async () => {
    expect((await rig({ records: [record({ rule: 'settle-closed', status: 'dropped' })] }).runner.pass()).settled).toHaveLength(1)
    for (const status of ['sent', 'pending'] as const) {
      expect((await rig({ records: [record({ rule: 'settle-closed', status })] }).runner.pass()).settled).toEqual([])
    }
  })

  // docketship#315: the thread facts come from a real T3 snapshot, so the agent's reading of who answered decides the sweep.
  describe('a merged PR\'s thread whose question was answered (docketship#315)', () => {
    const subject = `pr:${REPO}#7`
    const id = threadIdFor(subject, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    const hubText = 'Post it\n\n(Applied by the hub: this question is not on the owner-only list, so the option the thread marked (Recommended) is the answer, and the owner was not asked. Reply here to change it.)'
    const fromT3 = (answer: string, extra: (db: DatabaseSync) => void = () => {}, quietHours = 30): ThreadFacts => {
      const dir = tmpDir('closed-sweep-t3-')
      const db = new DatabaseSync(join(dir, 'statev2.sqlite'))
      createT3Projection(db, { runId: true, runtimeRequestTimes: true, runtimeRequestPayload: true })
      const at = iso(-quietHours * 60 * MIN)
      db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, NULL, NULL, ?)').run(id, at, at, JSON.stringify({ branch: null, lineage: { parentThreadId: null }, pullRequests: [], opens: { openedAt: Date.parse(at), score: 0 } }))
      db.prepare('INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, status, ordinal, requested_at) VALUES (?, ?, ?, 1, ?)').run('run-1', id, 'completed', at)
      db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, 0, ?, ?)').run('brief', id, 'user', at, JSON.stringify({ text: 'x', createdBy: 'user', creationSource: 'server' }))
      db.prepare('INSERT INTO orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('req-1', id, 'node-1', 'user_input', 'resolved', at, at, JSON.stringify({ answers: { q1: answer } }))
      extra(db)
      db.close()
      const read = createT3Source({ dbPath: join(dir, 'statev2.sqlite'), warn: () => {}, now: () => new Date(T0) }).snapshot().threads.find((t) => t.threadId === id)
      if (read === undefined) throw new Error('the fixture thread was not read')
      return read as unknown as ThreadFacts
    }
    const merged = (threads: ThreadFacts[]) => rig({ threads, launches: [launch({ threadId: id, subjectKey: subject, kind: 'fix' })], state: async () => 'merged' })

    it('settles when only the hub answered, quiet for a day', async () => {
      expect((await merged([fromT3(hubText)]).runner.pass()).settled).toEqual([{ rule: 'settle-closed', threadId: id }])
    })
    it('settles after 25 quiet hours and holds the thread at 23, the 24-hour limit the hub answer leaves unchanged', async () => {
      expect((await merged([fromT3(hubText, () => {}, 25)]).runner.pass()).settled).toEqual([{ rule: 'settle-closed', threadId: id }])
      expect((await merged([fromT3(hubText, () => {}, 23)]).runner.pass()).settled).toEqual([])
    })
    it('does not settle when the owner gave the answer', async () => {
      expect((await merged([fromT3('Post it')]).runner.pass()).settled).toEqual([])
    })
    it('does not settle when the owner also typed a message, after the hub answered', async () => {
      const typed = fromT3(hubText, (db) => void db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, 0, ?, ?)').run('typed', id, 'user', iso(-29 * 60 * MIN), JSON.stringify({ text: 'x', createdBy: 'user', creationSource: 'web' })))
      expect((await merged([typed]).runner.pass()).settled).toEqual([])
    })
  })

  const entry = (actor: string) => ({ layer: 'action', entry: { op: 'reply', actor } })
  it.each<[string, Options]>([
    ['the subject reads open', { state: async () => 'open' }],
    ['the subject cannot be read', { state: async () => { throw new Error('gh down') } }],
    ['the snapshot still lists the story open', { issues: [issue()] }],
    ['the thread is settled', { threads: [asked({ settledAt: iso(0) })] }],
    ['the thread is pinned', { threads: [asked({ pinnedAt: iso(0) })] }],
    ['the thread is a subagent', { threads: [asked({ relationshipToParent: 'subagent', parentThreadId: 'p' })] }],
    ['a run is active', { threads: [asked({ runs: [run('running')] })] }],
    ['the thread has no run', { threads: [asked({ runs: [] })] }],
    ['a subagent is open', { threads: [asked({ subagents: [{ status: 'running', childThreadId: null }] })] }],
    ['a question is open', { threads: [asked({ openUserInput: 'Which?' })] }],
    ['a tool call is open', { threads: [asked({ openTool: { name: 'Bash', since: iso(0) } })] }],
    ['a runtime request is pending', { pending: async () => new Set([THREAD]) }],
    ['the pending requests cannot be read', { pending: async () => { throw new Error('no agent') } }],
    ['no launch is recorded', { launches: [] }],
    ['one launch was not an autostart and the thread is fresh', { launches: [launch(), launch({ commandId: 'c2', autostart: undefined })] }],
    ['the owner typed in it', { threads: [asked({ ownerTyped: true })] }],
    ['the agent did not say whether the owner typed in it', { threads: [asked({ ownerTyped: undefined })] }],
    ['the facts are the last good read', { threads: [asked({ lastGoodAt: iso(0) } as Partial<ThreadFacts>)] }],
    ['a person pressed an action on its row at an unreadable time', { log: async () => [entry('autostart'), entry('james')] }],
    ['the row log cannot be read', { log: async () => { throw new Error('store down') } }],
    ['the row log is at its cap with unreadable times', { log: async () => Array.from({ length: 500 }, () => entry('automation')) }],
    ['the thread is snoozed in T3', { threads: [asked({ snoozedUntil: iso(60 * MIN) })] }],
    ['a server-sent user message is named by no record (a picker reply) and the thread is fresh', { threads: [asked({ serverUserMessages: ['nudge-1', 'reply-1'] })], records: [record({ messageId: 'nudge-1' })] }],
    ['the agent did not list the server-sent user messages', { threads: [asked({ serverUserMessages: undefined })] }],
    ['the owner opened the thread within a day', { threads: [asked({ lastVisitedAt: iso(-23 * 60 * MIN) })] }],
    ['the last visit time cannot be read', { threads: [asked({ lastVisitedAt: 'yesterday' })] }],
    ['a linked PR reads open', { threads: [asked(linked)], state: async (s) => (s.startsWith('pr:') ? 'open' : 'closed') }],
    ['a linked PR cannot be read', { threads: [asked(linked)], state: async (s) => { if (s.startsWith('pr:')) throw new Error('gh down'); return 'closed' } }],
    ['the row is snoozed under another casing of the repo', { snoozes: [{ subjectKey: 'story:Acme/App#5', until: null, fingerprint: 'f' }] }],
    ['a person pressed an action logged under another casing of the repo', { launches: [launch({ subjectKey: 'story:Acme/App#5' })], log: async (s) => (s === 'Acme/App#5' ? [entry('james')] : []) }],
    ['the row is snoozed', { snoozes: [{ subjectKey: STORY, until: null, fingerprint: 'f' }] }],
  ])('holds the thread while %s', async (_name, options) => {
    const r = rig(options)
    await r.runner.pass()
    expect(r.settled.filter((s) => s.rule === 'settle-closed')).toEqual([])
  })

  it('reads GitHub for candidates only, and reads a closed verdict once and an open one again only after hours', async () => {
    const held = rig({ threads: [asked({ ownerTyped: true })] })
    await held.runner.pass()
    expect(held.reads).toEqual([])
    const open = rig({ state: async () => 'open' })
    await open.runner.pass()
    await open.runner.pass()
    expect(open.reads).toEqual([STORY])
    open.clock.at += 7 * 60 * MIN
    await open.runner.pass()
    expect(open.reads).toEqual([STORY, STORY])
  })

  it('caps the reads of one pass and works through the backlog on later passes', async () => {
    const stories = Array.from({ length: 25 }, (_, i) => `story:${REPO}#${100 + i}`)
    const ids = stories.map((s) => threadIdFor(s, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))
    const r = rig({ threads: ids.map((threadId) => asked({ threadId })), launches: ids.map((threadId, i) => launch({ threadId, subjectKey: stories[i]!, commandId: `c${i}` })) })
    await r.runner.pass()
    expect(r.settled).toHaveLength(10)
    await r.runner.pass()
    await r.runner.pass()
    expect(r.settled).toHaveLength(25)
  })

  it('leaves a thread an open row carries to the row rules', async () => {
    const r = rig({ issues: [issue()], prs: [pr()] })
    await r.runner.pass()
    expect(r.settled.filter((s) => s.rule === 'settle-closed')).toEqual([])
  })

  it('settles a thread still carried by a closed story row in the snapshot', async () => {
    const r = rig({
      issues: [issue({ state: 'closed' })],
      threads: [asked({ runs: [{ ...run('failed'), error: 'Claude sent nothing for 10 minutes.' }] })],
    })
    expect((await r.runner.pass()).settled).toEqual([{ rule: 'settle-closed', threadId: THREAD }])
  })

  it('archives an already-settled settle-closed thread during archive reconcile even if its old ending was waiting-on', async () => {
    const settledRecord: AutomationRecord = {
      commandId: 'hub:sc-1',
      threadId: THREAD,
      rule: 'settle-closed',
      key: null,
      value: null,
      at: iso(0),
      status: 'sent',
    } as AutomationRecord
    const r = rig({
      threads: [asked({ settledAt: iso(0), archivedAt: null })],
      records: [settledRecord],
    })
    const pass = await r.runner.pass()
    expect(pass.archived).toEqual([THREAD])
  })
})

describe('closed-subject sweep: the other places an owner press or snooze on the work is filed (docketship#5286)', () => {
  const PR9 = `pr:${REPO}#9`
  const SIX = `story:${REPO}#6`
  const closingPr = async (s: string): Promise<string[]> => (s === STORY ? [PR9] : [])
  const press = { layer: 'action', entry: { op: 'merge', actor: 'james' } }
  const pressedOn = (logSubject: string) => async (s: string) => (s === logSubject ? [press] : [])
  const snooze = (subjectKey: string): SnoozeRecord[] => [{ subjectKey, until: null, fingerprint: 'f' }]
  const link = (source: 'branch' | 'stack-dismissed') => ({ pullRequests: [{ repo: REPO, number: 9, source }] })
  const carriedLog = async (s: string) => (s === `${REPO}#5` ? [{ layer: 'core', entry: { before: null, after: { closes: [`${REPO}#9`] } } }] : s === PR9 ? [press] : [])
  const wake = { commandId: 'w1', threadId: THREAD, rule: 'wake', key: PR9, value: null, at: iso(-30 * MIN), status: 'sent' } as AutomationRecord
  const prThread = threadIdFor(PR9, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
  const fix: Options = { threads: [asked({ threadId: prThread })], launches: [launch({ threadId: prThread, subjectKey: PR9, kind: 'fix' })], related: async (s) => (s === PR9 ? [STORY] : []) }

  it.each<[string, Options]>([
    ['the owner pressed Merge on the unlinked PR that closed the story', { related: closingPr, log: pressedOn(PR9) }],
    ['the owner snoozed the unlinked PR that closed the story', { related: closingPr, snoozes: snooze(PR9) }],
    ['the PRs of the story cannot be listed', { related: async () => { throw new Error('paged') } }],
    ['a PR that closed the story reads open', { related: closingPr, state: async (s) => (s === PR9 ? 'open' : 'closed') }],
    ['the owner snoozed a PR linked by branch only', { threads: [asked(link('branch'))], snoozes: snooze(PR9) }],
    ['the owner pressed on a dismissed stack link', { threads: [asked(link('stack-dismissed'))], log: pressedOn(PR9) }],
    ['the owner snoozed a PR a wake of the thread named', { records: [wake], snoozes: snooze(PR9) }],
    ['the owner pressed on a PR the story row log carried', { log: carriedLog }],
    ['the owner snoozed the hand row of the thread', { snoozes: snooze(`hand:${THREAD}`) }],
    ['the hub launched the thread as a cleanup, which names its stories only in the launch args', { launches: [launch({ kind: 'cleanup', args: { overrides: { cleanup: [{ key: SIX }] } } })] }],
    ['a cleanup launch carries its covered stories', { launches: [launch({ kind: 'cleanup', covers: [SIX] })] }],
    ['the owner snoozed the story a fixed PR closes', { ...fix, snoozes: snooze(STORY) }],
    ['the owner pressed on the story a fixed PR closes', { ...fix, log: pressedOn(`${REPO}#5`) }],
  ])('holds the thread while %s', async (_name, options) => {
    const r = rig(options)
    await r.runner.pass()
    expect(r.settled).toEqual([])
  })

  it('holds the thread while the owner snoozed its work under the slug the repo had before a rename', async () => {
    setRepoAliases([{ from: 'acme/old', to: REPO }])
    try {
      const r = rig({ snoozes: snooze('story:acme/old#5') })
      await r.runner.pass()
      expect(r.settled).toEqual([])
    } finally {
      setRepoAliases([])
    }
  })

  it('settles a thread once the PRs that closed its story all read closed', async () => {
    const r = rig({ related: closingPr })
    expect((await r.runner.pass()).settled).toHaveLength(1)
    expect([...r.reads].sort()).toEqual([PR9, STORY].sort())
    expect((await rig(fix).runner.pass()).settled).toHaveLength(1)
  })
})

describe('closed-subject sweep: reads stay bounded (docketship#5286)', () => {
  it('holds a thread whose work names more issues and PRs than one pass may read, and reads none of them', async () => {
    const pullRequests = Array.from({ length: 10 }, (_, i) => ({ repo: REPO, number: 100 + i, source: 'created' as const }))
    const r = rig({ threads: [asked({ pullRequests })] })
    await r.runner.pass()
    expect(r.settled).toEqual([])
    expect(r.reads).toEqual([])
  })

  it('does not list the related PRs again for ten minutes after the read failed', async () => {
    let calls = 0
    const r = rig({ related: async () => { calls += 1; throw new Error('paged') } })
    await r.runner.pass()
    r.clock.at += MIN
    await r.runner.pass()
    expect(calls).toBe(1)
    r.clock.at += 10 * MIN
    await r.runner.pass()
    expect(calls).toBe(2)
  })
})

describe('closed-subject sweep: a thread the owner launched, pressed or replied to from the picker (docketship#5398)', () => {
  const HOUR = 60 * MIN
  const ago = (hours: number): string => iso(-hours * HOUR)
  const quiet = (hours: number, over: Partial<ThreadFacts> = {}): ThreadFacts => asked({ messages: [message('m1', 'WAITING ON OWNER: pick a colour (the owner decides)', { createdAt: ago(hours) })], runs: [{ ...run('completed'), requestedAt: ago(hours) }], openedAt: null, ...over })
  const picked = [launch({ autostart: undefined })]
  const replied = { serverUserMessages: ['reply-1'] }
  const pressAt = (at: string | undefined) => async (s: string) => (s === `${REPO}#5` ? [{ layer: 'action', ...(at === undefined ? {} : { at }), entry: { op: 'merge', actor: 'james' } }] : [])
  const full = (oldest: string) => async () => Array.from({ length: 500 }, (_, i) => ({ layer: 'action', at: i === 0 ? oldest : ago(1), entry: { op: 'nudge', actor: 'automation' } }))

  it.each<[string, Options]>([
    ['launched it from the picker', { threads: [quiet(25)], launches: picked }],
    ['pressed an action on its row', { threads: [quiet(25)], log: pressAt(ago(25)) }],
    ['replied to it from the picker', { threads: [quiet(25, replied)] }],
    ['did none of those, and the full row log reaches back past a day', { threads: [quiet(25)], log: full(ago(25)) }],
    ['launched it and last opened it 25 hours ago', { threads: [quiet(25, { openedAt: ago(25) })], launches: picked }],
  ])('settles it after a quiet day when the owner %s', async (_name, options) => {
    const r = rig(options)
    expect((await r.runner.pass()).settled).toHaveLength(1)
  })

  it.each<[string, Options]>([
    ['he launched it and its newest message is 23 hours old', { threads: [quiet(23)], launches: picked }],
    ['he replied and the newest message is 23 hours old', { threads: [quiet(23, replied)] }],
    ['he pressed 23 hours ago', { threads: [quiet(25)], log: pressAt(ago(23)) }],
    ['he pressed days ago and the thread spoke an hour ago', { threads: [quiet(1)], log: pressAt(ago(72)) }],
    ['the press has no readable time', { threads: [quiet(25)], log: pressAt(undefined) }],
    ['the full row log starts inside the day', { threads: [quiet(25)], log: full(ago(23)) }],
    ['the thread holds no message to date it by', { threads: [asked({ messages: [] })], launches: picked }],
    ['he typed in it', { threads: [quiet(25, { ownerTyped: true })], launches: picked }],
    ['he pinned it', { threads: [quiet(25, { pinnedAt: ago(48) })], launches: picked }],
    ['he snoozed it in T3', { threads: [quiet(25, { snoozedUntil: iso(HOUR) })], launches: picked }],
    ['he snoozed its row', { threads: [quiet(25)], launches: picked, snoozes: [{ subjectKey: STORY, until: null, fingerprint: 'f' }] }],
    ['he opened it 23 hours ago, though T3 marks it read only up to its older last change', { threads: [quiet(25, { lastVisitedAt: ago(30), openedAt: ago(23) })], launches: picked }],
    ['he opened an autostarted one 23 hours ago', { threads: [quiet(25, { openedAt: ago(23) })] }],
    ['the agent did not say when he opened a launched one', { threads: [quiet(25, { openedAt: undefined })], launches: picked }],
    ['the agent did not say when he opened one he replied to', { threads: [quiet(25, { ...replied, openedAt: undefined })] }],
    ['the agent did not say when he opened one he pressed on', { threads: [quiet(25, { openedAt: undefined })], log: pressAt(ago(25)) }],
    ['the agent did not say when he opened an autostarted one', { threads: [quiet(25, { openedAt: undefined })] }],
    ['the open time cannot be read', { threads: [quiet(25, { openedAt: 'yesterday' })], launches: picked }],
    ['a run of a launched one was asked for 23 hours ago', { threads: [quiet(25, { runs: [{ ...run('completed'), requestedAt: ago(23) }] })], launches: picked }],
    ['no launch is recorded', { threads: [quiet(25)], launches: [] }],
    ['it was adopted by hand', { threads: [quiet(25)], launches: picked, adopted: { [THREAD]: {} as never } }],
    ['it is a cleanup', { threads: [quiet(25)], launches: [launch({ kind: 'cleanup', autostart: undefined })] }],
  ])('holds it while %s', async (_name, options) => {
    const r = rig(options)
    await r.runner.pass()
    expect(r.settled).toEqual([])
  })

  it('settles it on a later pass, once the press is a day old', async () => {
    const r = rig({ threads: [quiet(25)], log: pressAt(ago(23)) })
    await r.runner.pass()
    expect(r.settled).toEqual([])
    r.clock.at += 2 * HOUR
    expect((await r.runner.pass()).settled).toHaveLength(1)
  })
})

describe('readRelatedSubjects (docketship#5286)', () => {
  const gh = (body: unknown, args: string[][] = []) => ({ run: async (a: string[]) => { args.push(a); return { stdout: JSON.stringify({ data: { repository: body } }) } as never } })
  const list = (hasNextPage: boolean) => ({ pageInfo: { hasNextPage }, nodes: [{ number: 9, repository: { nameWithOwner: REPO } }] })

  it('lists every PR that closes an issue, closed ones included, and the stories a PR closes', async () => {
    const args: string[][] = []
    expect(await readRelatedSubjects(gh({ issue: { closedByPullRequestsReferences: list(false) } }, args), 'story', REPO, 5)).toEqual([`pr:${REPO}#9`])
    expect(args[0]!.join(' ')).toContain('includeClosedPrs:true')
    expect(await readRelatedSubjects(gh({ pullRequest: { closingIssuesReferences: list(false) } }), 'pr', REPO, 7)).toEqual([`story:${REPO}#9`])
  })

  it('throws for a list it cannot read whole', async () => {
    await expect(readRelatedSubjects(gh({ issue: { closedByPullRequestsReferences: list(true) } }), 'story', REPO, 5)).rejects.toThrow()
    await expect(readRelatedSubjects(gh({ issue: null }), 'story', REPO, 5)).rejects.toThrow()
  })
})

describe('sweepCandidates (docketship#5286)', () => {
  it('holds the thread while the owner snoozed a PR the snapshot says merged for its story', () => {
    const input = { threads: [asked()], launches: [launch()], adopted: {}, automation: [], github: { issues: [issue({ state: 'closed', mergedPrs: [9] })], prs: [] }, rowOf: () => undefined, now: new Date(T0) }
    expect(sweepCandidates({ ...input, snoozes: [] })[0]?.refs.map((r) => r.subject)).toEqual([STORY, `pr:${REPO}#9`])
    expect(sweepCandidates({ ...input, snoozes: [{ subjectKey: `pr:${REPO}#9`, until: null, fingerprint: 'f' }] })).toEqual([])
  })

  it('finds the row that carries the thread under another casing of the repo', () => {
    const t = asked()
    const row = { key: 'story:Acme/App#5', state: { kind: 'busy', work: { kind: 'ended', thread: t }, facts: { kind: 'ready' } } } as unknown as Row
    const input = { threads: [t], launches: [launch({ subjectKey: 'story:Acme/App#5' })], adopted: {}, snoozes: [], automation: [], github: { issues: [], prs: [] }, now: new Date(T0) }
    expect(sweepCandidates({ ...input, rowOf: () => undefined })).toHaveLength(1)
    expect(sweepCandidates({ ...input, rowOf: (key) => (key === row.key ? row : undefined) })).toEqual([])
  })
})
