import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { createT3Source, ownerSawSince } from '../../../packages/agent/src/source/t3-source.js'
import { tmpDir } from '../../helpers/tmp.js'
import { createT3Projection } from '../../helpers/t3-projection.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const RECENT = '2026-10-09T11:00:00.000Z'
const OLD = '2026-09-01T00:00:00.000Z'

interface ThreadSeed {
  id: string
  updatedAt?: string
  createdAt?: string
  archivedAt?: string | null
  deletedAt?: string | null
  payload?: Record<string, unknown>
}

function fixture(opts: { runIdColumn?: boolean; requestPayload?: boolean } = {}) {
  const dir = tmpDir('t3-source-')
  const dbPath = join(dir, 'statev2.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode=WAL')
  const runIdColumn = opts.runIdColumn ?? true
  // #366: a database built before T3 projected `run_id` has no such column.
  createT3Projection(db, { runId: runIdColumn, runtimeRequestTimes: true, runtimeRequestPayload: opts.requestPayload ?? false })
  let seq = 0
  const next = (): string => `id-${++seq}`
  return {
    dir,
    dbPath,
    db,
    thread(seed: ThreadSeed) {
      const updatedAt = seed.updatedAt ?? RECENT
      db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)').run(
        seed.id,
        seed.createdAt ?? updatedAt,
        updatedAt,
        seed.archivedAt ?? null,
        seed.deletedAt ?? null,
        JSON.stringify(seed.payload ?? {}),
      )
    },
    run(threadId: string, ordinal: number, status: string, requestedAt = RECENT, runId = `run-${threadId}-${ordinal}`) {
      if (runIdColumn) db.prepare('INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, status, ordinal, requested_at) VALUES (?, ?, ?, ?, ?)').run(runId, threadId, status, ordinal, requestedAt)
      else db.prepare('INSERT INTO orchestration_v2_projection_runs (thread_id, status, ordinal, requested_at) VALUES (?, ?, ?, ?)').run(threadId, status, ordinal, requestedAt)
    },
    message(threadId: string, role: string, createdAt: string, payload: Record<string, unknown>, streaming = 0, id = next()) {
      db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)').run(id, threadId, role, streaming, createdAt, JSON.stringify(payload))
    },
    request(threadId: string, kind: string, status: string, nodeId = next(), at: { createdAt?: string; resolvedAt?: string; answers?: unknown } = {}) {
      const requestId = next()
      db.prepare('INSERT INTO orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(requestId, threadId, nodeId, kind, status, at.createdAt ?? null, at.resolvedAt ?? null)
      if (at.answers !== undefined) db.prepare('UPDATE orchestration_v2_projection_runtime_requests SET payload_json = ? WHERE runtime_request_id = ?').run(JSON.stringify({ answers: at.answers }), requestId)
      return nodeId
    },
    questions(threadId: string, nodeId: string, questions: Array<string | Record<string, unknown>>) {
      db.prepare('INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, node_id, type, ordinal, payload_json, status) VALUES (?, ?, ?, ?, ?, ?, ?)').run(next(), threadId, nodeId, 'user_input_request', 1, JSON.stringify({ questions: questions.map((question) => (typeof question === 'string' ? { question } : question)) }), 'completed')
    },
    tool(threadId: string, type: string, status: string, ordinal: number, payload: Record<string, unknown>) {
      db.prepare('INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, node_id, type, ordinal, payload_json, status) VALUES (?, ?, ?, ?, ?, ?, ?)').run(next(), threadId, null, type, ordinal, JSON.stringify(payload), status)
    },
    item(threadId: string, ordinal: number, updatedAt: string) {
      db.prepare('INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, node_id, type, ordinal, payload_json, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(next(), threadId, null, 'reasoning', ordinal, '{}', 'completed', updatedAt)
    },
    subagent(threadId: string, status: string, childThreadId: string | null) {
      db.prepare('INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?)').run(next(), threadId, status, childThreadId)
    },
  }
}

function source(f: { dbPath: string }, warn: (m: string) => void = () => {}) {
  return createT3Source({ dbPath: f.dbPath, warn, now: () => NOW })
}

describe('createT3Source', () => {
  it('(docketship#5286) says whether the owner typed or answered in a dk. thread and lists its later server-sent user messages, over all of them, and nothing when it cannot tell', () => {
    const f = fixture()
    const ids = ['dk.typed', 'dk.machine', 'dk.unknown', 'dk.both', 'dk.reply', 'dk.answered', 'dk.cancelled', 'dk.approved', 'dk.silent', 'T1']
    for (const id of ids) f.thread({ id, payload: id === 'dk.machine' ? { snoozedUntil: '2026-10-10T00:00:00.000Z' } : {} })
    const say = (thread: string, at: string, creationSource?: string, createdBy = 'user', id?: string): void => f.message(thread, 'user', at, { text: 'x', createdBy, ...(creationSource === undefined ? {} : { creationSource }) }, 0, id)
    say('dk.typed', OLD, 'mobile')
    say('dk.machine', OLD, 'server', 'user', 'brief')
    say('dk.machine', RECENT, 'mcp', 'agent')
    say('dk.machine', RECENT, 'provider', 'agent')
    say('dk.machine', RECENT, 'server', 'agent')
    say('dk.machine', RECENT, undefined, 'agent', 'idle-compact:dk.machine:1')
    say('dk.unknown', RECENT, 'server')
    say('dk.unknown', RECENT)
    say('dk.both', RECENT)
    say('dk.both', RECENT, 'desktop')
    say('dk.reply', OLD, 'server', 'user', 'first')
    say('dk.reply', '2026-09-02T00:00:00.000Z', 'server', 'user', 'picker-reply')
    for (let i = 0; i < 8; i += 1) say('dk.reply', `2026-10-09T11:0${i}:00.000Z`, 'server', 'agent')
    say('dk.reply', RECENT, 'server', 'user', 'idle-compact:dk.reply:1')
    for (const id of ['dk.answered', 'dk.cancelled', 'dk.approved', 'T1']) say(id, RECENT, 'server')
    f.request('dk.answered', 'user_input', 'resolved')
    f.request('dk.cancelled', 'user_input', 'cancelled')
    f.request('dk.approved', 'command_execution_approval', 'resolved')
    const read = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))
    expect(Object.fromEntries(ids.map((id) => [id, [read.get(id)?.ownerTyped, read.get(id)?.serverUserMessages]]))).toEqual({
      'dk.typed': [true, undefined], 'dk.machine': [false, []], 'dk.unknown': [undefined, undefined], 'dk.both': [true, undefined],
      'dk.reply': [false, ['picker-reply']], 'dk.answered': [true, undefined], 'dk.cancelled': [false, []], 'dk.approved': [true, undefined], 'dk.silent': [undefined, undefined], T1: [undefined, undefined],
    })
    expect(read.get('dk.machine')?.snoozedUntil).toBe('2026-10-10T00:00:00.000Z')
  })
  it('(docketship#315) does not read an answer the hub gave as the owner typing, and reads every answer it cannot trace to the hub as his', () => {
    const f = fixture({ requestPayload: true })
    const applied = 'Wait for L2L CFD\n\n(Applied by the hub: this question is not on the owner-only list, so the option the thread marked (Recommended) is the answer, and the owner was not asked. Reply here to change it.)'
    const modeled = 'Keep the queue table.\n\n(Answered by the answer pass from the story, its PRs and the repo, not by the owner. Reply here to change it.)'
    const ids = ['dk.applied', 'dk.modeled', 'dk.owner', 'dk.mixed', 'dk.hub-then-owner', 'dk.hub-and-typed', 'dk.no-answers', 'dk.garbled', 'dk.approved', 'dk.hub-twice']
    for (const id of ids) {
      f.thread({ id })
      f.message(id, 'user', OLD, { text: 'x', createdBy: 'user', creationSource: 'server' }, 0, `brief-${id}`)
    }
    f.message('dk.hub-and-typed', 'user', RECENT, { text: 'x', createdBy: 'user', creationSource: 'web' })
    f.request('dk.applied', 'user_input', 'resolved', undefined, { answers: { q1: applied } })
    f.request('dk.modeled', 'user_input', 'resolved', undefined, { answers: { q1: modeled } })
    f.request('dk.owner', 'user_input', 'resolved', undefined, { answers: { q1: 'Wait for L2L CFD' } })
    f.request('dk.mixed', 'user_input', 'resolved', undefined, { answers: { q1: applied, q2: 'Ship it' } })
    f.request('dk.hub-then-owner', 'user_input', 'resolved', undefined, { answers: { q1: applied } })
    f.request('dk.hub-then-owner', 'user_input', 'resolved', undefined, { answers: { q1: 'No, stop' } })
    f.request('dk.hub-and-typed', 'user_input', 'resolved', undefined, { answers: { q1: applied } })
    f.request('dk.no-answers', 'user_input', 'resolved')
    f.request('dk.garbled', 'user_input', 'resolved', undefined, { answers: ['(Applied by the hub: yes)'] })
    f.request('dk.approved', 'command_execution_approval', 'resolved')
    f.request('dk.hub-twice', 'user_input', 'resolved', undefined, { answers: { q1: applied } })
    f.request('dk.hub-twice', 'user_input', 'resolved', undefined, { answers: { q1: modeled } })
    const read = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))
    expect(Object.fromEntries(ids.map((id) => [id, [read.get(id)?.ownerTyped, read.get(id)?.serverUserMessages]]))).toEqual({
      'dk.applied': [false, []], 'dk.modeled': [false, []], 'dk.owner': [true, undefined], 'dk.mixed': [true, undefined], 'dk.hub-then-owner': [true, undefined],
      'dk.hub-and-typed': [true, undefined], 'dk.no-answers': [true, undefined], 'dk.garbled': [true, undefined], 'dk.approved': [true, undefined], 'dk.hub-twice': [false, []],
    })
  })
  it('(docketship#315) reads every answer as the owner\'s on a T3 whose request table holds no payload to trace it by', () => {
    const f = fixture()
    f.thread({ id: 'dk.applied' })
    f.message('dk.applied', 'user', OLD, { text: 'x', createdBy: 'user', creationSource: 'server' })
    f.request('dk.applied', 'user_input', 'resolved')
    expect(source(f).snapshot().threads.find((t) => t.threadId === 'dk.applied')?.ownerTyped).toBe(true)
  })
  it('(docketship#5398) reports when the owner last opened a dk. thread: null when never, and nothing when it cannot tell', () => {
    const f = fixture()
    f.thread({ id: 'dk.opened', payload: { opens: { openedAt: Date.parse('2026-10-09T11:00:00.000Z'), score: 1 } } })
    f.thread({ id: 'dk.never', payload: {} })
    f.thread({ id: 'dk.garbled', payload: { opens: { openedAt: 'yesterday' } } })
    f.thread({ id: 'T1', payload: { opens: { openedAt: 0 } } })
    const read = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))
    expect(['dk.opened', 'dk.never', 'dk.garbled', 'T1'].map((id) => read.get(id)?.openedAt)).toEqual(['2026-10-09T11:00:00.000Z', null, undefined, undefined])
  })
  it('(docketship#5398) reports no open time at all while no thread of the database holds one, as on a T3 that records none', () => {
    const f = fixture()
    f.thread({ id: 'dk.never', payload: {} })
    expect(source(f).snapshot().threads.find((t) => t.threadId === 'dk.never')?.openedAt).toBeUndefined()
  })
  it('(docketship#5398) reads at the moment of a settle whether the owner opened or read the thread since a time, and says yes when it cannot tell', () => {
    const f = fixture()
    const since = Date.parse('2026-10-08T12:00:00.000Z')
    const at = (iso: string): number => Date.parse(iso)
    f.thread({ id: 'dk.opened', payload: { opens: { openedAt: at('2026-10-09T11:00:00.000Z') } } })
    f.thread({ id: 'dk.read', payload: { lastVisitedAt: '2026-10-09T11:00:00.000Z' } })
    f.thread({ id: 'dk.old', payload: { opens: { openedAt: at('2026-10-01T00:00:00.000Z') }, lastVisitedAt: '2026-10-01T00:00:00.000Z' } })
    f.thread({ id: 'dk.never', payload: {} })
    f.thread({ id: 'dk.garbled', payload: { opens: { openedAt: 'yesterday' } } })
    expect(['dk.opened', 'dk.read', 'dk.old', 'dk.never', 'dk.garbled', 'dk.absent'].map((id) => ownerSawSince(f.dbPath, id, since))).toEqual([true, true, false, false, true, true])
  })
  it('reads a thread with its payload fields, runs, messages and branch', () => {
    const f = fixture()
    f.thread({ id: 'T1', createdAt: '2026-10-09T10:00:00.000Z', payload: { settledAt: '2026-10-09T11:30:00.000Z', branch: 'story/12-fix', lineage: { parentThreadId: null }, pullRequests: [] } })
    f.run('T1', 2, 'running', '2026-10-09T11:10:00.000Z')
    f.run('T1', 1, 'completed', '2026-10-09T10:05:00.000Z')
    f.message('T1', 'user', '2026-10-09T10:00:01.000Z', { text: 'go', createdBy: 'human' })
    f.message('T1', 'assistant', '2026-10-09T10:01:00.000Z', { text: 'working', createdBy: 'agent' }, 1, 'M-asst')

    const snap = source(f).snapshot()

    expect(snap.problem).toBeNull()
    expect(snap.threads).toHaveLength(1)
    const [t] = snap.threads
    expect(t).toMatchObject({
      threadId: 'T1',
      createdAt: '2026-10-09T10:00:00.000Z',
      updatedAt: RECENT,
      settledAt: '2026-10-09T11:30:00.000Z',
      archivedAt: null,
      deletedAt: null,
      branch: 'story/12-fix',
      relationshipToParent: null,
      parentThreadId: null,
      pullRequests: [],
      openUserInput: null,
      subagents: [],
    })
    expect(t?.runs).toEqual([
      { status: 'running', ordinal: 2, requestedAt: '2026-10-09T11:10:00.000Z', runId: 'run-T1-2' },
      { status: 'completed', ordinal: 1, requestedAt: '2026-10-09T10:05:00.000Z', runId: 'run-T1-1' },
    ])
    expect(t?.messages.map((m) => m.role)).toEqual(['assistant', 'user'])
    expect(t?.messages[0]).toEqual({ id: 'M-asst', role: 'assistant', createdAt: '2026-10-09T10:01:00.000Z', text: 'working', streaming: true, createdBy: 'agent' })
    expect(t?.messages[1]?.createdBy).toBe('human')
  })

  it('reads lastVisitedAt from the thread payload, null when T3 has none (#550)', () => {
    const f = fixture()
    f.thread({ id: 'seen', payload: { lastVisitedAt: '2026-10-09T11:40:00.000Z' } })
    f.thread({ id: 'unseen', payload: {} })

    const byId = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))

    expect(byId.get('seen')?.lastVisitedAt).toBe('2026-10-09T11:40:00.000Z')
    expect(byId.get('unseen')?.lastVisitedAt).toBeNull()
  })

  it('reads pinnedAt and autoSettleDisabledAt from the thread payload, null when T3 has none (#3231)', () => {
    const f = fixture()
    f.thread({ id: 'pinned', payload: { pinnedAt: '2026-11-12T09:00:00.000Z', autoSettleDisabledAt: '2026-11-12T09:30:00.000Z' } })
    f.thread({ id: 'plain', payload: {} })

    const byId = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))

    expect(byId.get('pinned')).toMatchObject({ pinnedAt: '2026-11-12T09:00:00.000Z', autoSettleDisabledAt: '2026-11-12T09:30:00.000Z' })
    expect(byId.get('plain')).toMatchObject({ pinnedAt: null, autoSettleDisabledAt: null })
  })

  it('reads run_id as the run id, whatever its shape (#366)', () => {
    const f = fixture()
    f.thread({ id: 'T1' })
    f.run('T1', 1, 'running', RECENT, 'T3-names-this-run-differently')

    expect(source(f).snapshot().threads[0]?.runs[0]?.runId).toBe('T3-names-this-run-differently')
  })

  it('still produces the snapshot, with a null run id, when the runs table has no run_id column (#366)', () => {
    const f = fixture({ runIdColumn: false })
    f.thread({ id: 'T1' })
    f.run('T1', 1, 'running')
    const t3 = source(f)

    const snap = t3.snapshot()

    expect(snap.threads[0]?.runs).toEqual([{ status: 'running', ordinal: 1, requestedAt: RECENT, runId: null }])
    expect(snap.problem).toBeNull()
    expect(t3.health().problems).toEqual([])
  })

  it('drops a thread whose message has an unknown role and reports threads.N.messages.M.role in health()', () => {
    const f = fixture()
    f.thread({ id: 'GOOD', updatedAt: '2026-10-09T11:30:00.000Z' })
    f.message('GOOD', 'user', '2026-10-09T11:00:00.000Z', { text: 'go', createdBy: 'human' })
    f.thread({ id: 'BAD', updatedAt: '2026-10-09T11:00:00.000Z' })
    f.message('BAD', 'tool', '2026-10-09T11:00:00.000Z', { text: 'x', createdBy: null })
    const t3 = source(f)

    const snap = t3.snapshot()

    expect(snap.threads.map((t) => t.threadId)).toEqual(['GOOD'])
    expect(t3.health().problems).toEqual(['threads.1.messages.0.role'])
  })

  it('reports no problems when every thread parses', () => {
    const f = fixture()
    f.thread({ id: 'T1' })
    const t3 = source(f)

    t3.snapshot()

    expect(t3.health().problems).toEqual([])
  })

  it('keeps a deleted thread with deletedAt filled and an archived one with archivedAt', () => {
    const f = fixture()
    f.thread({ id: 'GONE', deletedAt: '2026-10-09T11:59:00.000Z' })
    f.thread({ id: 'SHELF', archivedAt: '2026-10-09T11:58:00.000Z' })

    const byId = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))

    expect(byId.get('GONE')?.deletedAt).toBe('2026-10-09T11:59:00.000Z')
    expect(byId.get('SHELF')?.archivedAt).toBe('2026-10-09T11:58:00.000Z')
  })

  it('reads a subagent thread lineage and the parent subagent rows', () => {
    const f = fixture()
    f.thread({ id: 'PARENT' })
    f.thread({ id: 'CHILD', payload: { lineage: { parentThreadId: 'PARENT', relationshipToParent: 'subagent' } } })
    f.subagent('PARENT', 'running', 'CHILD')
    f.subagent('PARENT', 'completed', null)

    const byId = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))

    expect(byId.get('CHILD')).toMatchObject({ parentThreadId: 'PARENT', relationshipToParent: 'subagent' })
    expect(byId.get('PARENT')?.subagents).toEqual([
      { status: 'running', childThreadId: 'CHILD' },
      { status: 'completed', childThreadId: null },
    ])
  })

  it('reads a pending user_input request with its question text', () => {
    const f = fixture()
    f.thread({ id: 'ASK' })
    f.thread({ id: 'RESOLVED' })
    f.thread({ id: 'APPROVAL' })
    const node = f.request('ASK', 'user_input', 'pending')
    f.questions('ASK', node, ['Which branch?', 'Squash or merge?'])
    f.request('RESOLVED', 'user_input', 'resolved')
    f.request('APPROVAL', 'approval', 'pending')

    const byId = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))

    expect(byId.get('ASK')?.openUserInput).toBe('Which branch?\nSquash or merge?')
    expect(byId.get('RESOLVED')?.openUserInput).toBeNull()
    expect(byId.get('APPROVAL')?.openUserInput).toBeNull()
  })

  // docketship#3625: the card of a thread waiting on AskUserQuestion showed only Reply because the agent kept the question text and dropped each question's options.
  it('keeps the options of a pending user_input request next to its question text (docketship#3625)', () => {
    const f = fixture()
    f.thread({ id: 'ASK' })
    const node = f.request('ASK', 'user_input', 'pending')
    f.questions('ASK', node, [
      { id: 'merge', question: 'How should #1602 merge?', header: 'Merge', multiSelect: false, options: [{ label: 'Merge now (Recommended)', description: 'Claude merges the PR' }, { label: 'Hold', description: 'leave it open' }] },
      { id: 'bad', question: 'Free text?', header: 'Runner', multiSelect: false, options: [{ label: 'only one', description: 'x' }] },
    ])

    const ask = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t])).get('ASK')

    expect(ask?.openUserInput).toBe('How should #1602 merge?\nFree text?')
    expect(ask?.openQuestions).toEqual([{ question: 'How should #1602 merge?', header: 'Merge', multiSelect: false, options: [{ label: 'Merge now (Recommended)', description: 'Claude merges the PR' }, { label: 'Hold', description: 'leave it open' }] }])
  })

  it('reads a cancelled user_input as the thread\'s cancelled question when it is the newest request (docketship#822)', () => {
    const f = fixture()
    f.thread({ id: 'CANCELLED' })
    f.thread({ id: 'ANSWERED_AFTER' })
    f.thread({ id: 'RESOLVED_ONLY' })
    const asked = { createdAt: '2026-10-24T03:03:33.590Z', resolvedAt: '2026-10-24T05:14:40.588Z' }
    f.questions('CANCELLED', f.request('CANCELLED', 'user_input', 'cancelled', undefined, asked), ['Squash or merge?'])
    // A later resolved request on the same thread means James answered after the cancel.
    f.request('ANSWERED_AFTER', 'user_input', 'cancelled', undefined, asked)
    f.request('ANSWERED_AFTER', 'user_input', 'resolved', undefined, { createdAt: '2026-10-24T06:00:00.000Z', resolvedAt: '2026-10-24T06:01:00.000Z' })
    f.request('RESOLVED_ONLY', 'user_input', 'resolved', undefined, asked)

    const byId = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))

    expect(byId.get('CANCELLED')?.cancelledUserInput).toEqual({ text: 'Squash or merge?', askedAt: asked.createdAt, cancelledAt: asked.resolvedAt })
    expect(byId.get('ANSWERED_AFTER')?.cancelledUserInput ?? null).toBeNull()
    expect(byId.get('RESOLVED_ONLY')?.cancelledUserInput ?? null).toBeNull()
    expect(byId.get('CANCELLED')?.openUserInput).toBeNull()
  })

  it('marks a pending user_input with no question item as open with a placeholder text', () => {
    const f = fixture()
    f.thread({ id: 'ASK' })
    f.request('ASK', 'user_input', 'pending')

    const [t] = source(f).snapshot().threads

    expect(t?.openUserInput).toBeTruthy()
  })

  it('reads pull request links and the branch pull request with source branch', () => {
    const f = fixture()
    f.thread({
      id: 'PRS',
      payload: {
        pullRequests: [
          { repository: 'o/r', number: 5, url: 'https://github.com/o/r/pull/5', source: 'agent' },
          { repository: 'o/r', number: 6, source: 'stack-dismissed' },
          { repository: 'o/r', number: 7, source: 'mystery' },
        ],
        branchPullRequest: { repository: 'o/r', number: 9, url: 'https://github.com/o/r/pull/9' },
      },
    })

    const [t] = source(f).snapshot().threads

    expect(t?.pullRequests).toEqual([
      { repo: 'o/r', number: 5, source: 'agent' },
      { repo: 'o/r', number: 6, source: 'stack-dismissed' },
      { repo: 'o/r', number: 9, source: 'branch' },
    ])
  })

  it('keeps only the 6 newest messages per thread, newest first', () => {
    const f = fixture()
    f.thread({ id: 'CHATTY' })
    for (let i = 1; i <= 9; i++) f.message('CHATTY', 'assistant', `2026-10-09T10:0${i}:00.000Z`, { text: `m${i}` })

    const [t] = source(f).snapshot().threads

    expect(t?.messages.map((m) => m.text)).toEqual(['m9', 'm8', 'm7', 'm6', 'm5', 'm4'])
  })

  it('(docketship#2958) reads the newest docketship_ask block of the assistant messages as openAsk, and none for a thread without one', () => {
    const f = fixture()
    f.thread({ id: 'ASKS' })
    f.thread({ id: 'PLAIN' })
    const block = (question: string): string => `Asking.\n\n\`\`\`docketship_ask\n${JSON.stringify({ class: 'architecture', question, why: 'w', blocks: ['a/b#1'], options: [{ label: 'A', pros: 'p', cons: 'c', evidence: [] }], pick: 'A' })}\n\`\`\`\n`
    f.message('ASKS', 'assistant', '2026-10-09T10:01:00.000Z', { text: block('Old question?') })
    f.message('ASKS', 'assistant', '2026-10-09T10:02:00.000Z', { text: block('New question?') })
    f.message('ASKS', 'user', '2026-10-09T10:03:00.000Z', { text: block('A user quoting a block?') })
    f.message('PLAIN', 'assistant', '2026-10-09T10:01:00.000Z', { text: 'no block here' })

    const threads = source(f).snapshot().threads

    expect(threads.find((t) => t.threadId === 'ASKS')?.openAsk).toMatchObject({ class: 'architecture', question: 'New question?', pick: 'A', blocks: ['a/b#1'] })
    expect(threads.find((t) => t.threadId === 'PLAIN')?.openAsk ?? null).toBeNull()
  })

  it('(#1944) holds each message once across two refresh cycles: the held read and the parsed facts share one object per message', () => {
    const f = fixture()
    f.thread({ id: 'A' })
    f.thread({ id: 'B', updatedAt: '2026-10-09T10:30:00.000Z' })
    for (let i = 1; i <= 4; i++) {
      f.message('A', 'assistant', `2026-10-09T10:0${i}:00.000Z`, { text: `a${i} ${'x'.repeat(50)}` }, 0, `A${i}`)
      f.message('B', 'user', `2026-10-09T10:0${i}:00.000Z`, { text: `b${i} ${'y'.repeat(50)}` }, 0, `B${i}`)
    }
    const t3 = source(f)

    t3.snapshot()
    f.message('A', 'assistant', '2026-10-09T10:09:00.000Z', { text: 'a5 new' }, 0, 'A5')
    f.db.prepare('UPDATE orchestration_v2_projection_threads SET updated_at = ? WHERE thread_id = ?').run('2026-10-09T11:30:00.000Z', 'A')
    t3.snapshot()

    const held = t3.retainedMessages()
    const ids = held.map((m) => m.id)
    expect(ids.length).toBe(new Set(ids).size)
    expect(new Set(ids)).toEqual(new Set(['A1', 'A2', 'A3', 'A4', 'A5', 'B1', 'B2', 'B3', 'B4']))
  })

  it('flags a GOAL line older than the 6-message window as goalLineSeen (#667)', () => {
    const f = fixture()
    f.thread({ id: 'PARKED' })
    f.thread({ id: 'NOGOAL' })
    f.message('PARKED', 'assistant', '2026-10-09T10:00:00.000Z', { text: 'Parked.\nGOAL: this goal is satisfied when the marker says blocked' })
    f.message('NOGOAL', 'assistant', '2026-10-09T10:00:00.000Z', { text: 'The word GOAL: mid-line is not a goal line' })
    for (let i = 1; i <= 8; i++) {
      f.message('PARKED', 'assistant', `2026-10-09T10:0${i}:00.000Z`, { text: `follow-up ${i}` })
      f.message('NOGOAL', 'assistant', `2026-10-09T10:0${i}:00.000Z`, { text: `follow-up ${i}` })
    }

    const byId = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))

    expect(byId.get('PARKED')?.messages.some((m) => m.text.includes('GOAL:'))).toBe(false)
    expect(byId.get('PARKED')?.goalLineSeen).toBe(true)
    expect(byId.get('NOGOAL')?.goalLineSeen).toBe(false)
  })

  it('reads old open top-level threads but skips settled, archived, deleted and child threads', () => {
    const f = fixture()
    f.thread({ id: 'STALE', updatedAt: OLD })
    f.thread({ id: 'SETTLED', updatedAt: OLD, payload: { settledAt: OLD } })
    f.thread({ id: 'ARCHIVED', updatedAt: OLD, archivedAt: OLD })
    f.thread({ id: 'DELETED', updatedAt: OLD, deletedAt: OLD })
    f.thread({ id: 'CHILD', updatedAt: OLD, payload: { lineage: { parentThreadId: 'STALE', relationshipToParent: 'subagent' } } })
    f.thread({ id: 'dk.c3Rvcnk6by9yIzE.1111', updatedAt: OLD })
    f.thread({ id: 'FRESH' })
    f.run('dk.c3Rvcnk6by9yIzE.1111', 1, 'completed', OLD)
    f.run('STALE', 1, 'completed', OLD)
    f.message('STALE', 'assistant', OLD, { text: 'Finished.' })

    const snap = source(f).snapshot()
    const ids = snap.threads.map((t) => t.threadId).sort()

    expect(ids).toEqual(['FRESH', 'STALE', 'dk.c3Rvcnk6by9yIzE.1111'])
    expect(snap.threads.find((t) => t.threadId === 'STALE')).toMatchObject({ runs: [{ status: 'completed' }], messages: [{ text: 'Finished.' }] })
  })

  it('reports t3-db-missing for a database file that does not exist', () => {
    const warn = vi.fn()
    const snap = createT3Source({ dbPath: join(tmpdir(), 'no-such-dir-t3', 'statev2.sqlite'), warn, now: () => NOW }).snapshot()

    expect(snap).toEqual({ threads: [], problem: { kind: 't3-db-missing' } })
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('reports t3-schema-changed when a table is missing', () => {
    const f = fixture()
    f.thread({ id: 'T1' })
    f.db.exec('DROP TABLE orchestration_v2_projection_subagents')

    expect(source(f).snapshot()).toEqual({ threads: [], problem: { kind: 't3-schema-changed' } })
  })

  it('reports t3-schema-changed when a column is missing', () => {
    const f = fixture()
    f.db.exec('DROP TABLE orchestration_v2_projection_runs')
    f.db.exec('CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT, requested_at TEXT)')
    f.thread({ id: 'T1' })

    expect(source(f).snapshot()).toEqual({ threads: [], problem: { kind: 't3-schema-changed' } })
  })

  it('reports t3-db-locked when opening throws a busy error', () => {
    const f = fixture()
    const busy = Object.assign(new Error('database is locked'), { errcode: 5 })
    const snap = createT3Source({
      dbPath: f.dbPath,
      warn: () => {},
      now: () => NOW,
      open: () => {
        throw busy
      },
    }).snapshot()

    expect(snap).toEqual({ threads: [], problem: { kind: 't3-db-locked' } })
  })

  it('reports t3-db-locked when a query throws a busy error', () => {
    const f = fixture()
    const snap = createT3Source({
      dbPath: f.dbPath,
      warn: () => {},
      now: () => NOW,
      open: () => ({
        prepare: () => ({
          all: () => {
            throw Object.assign(new Error('database table is locked'), { errcode: 6 })
          },
        }),
        close: () => {},
      }),
    }).snapshot()

    expect(snap.problem).toEqual({ kind: 't3-db-locked' })
  })

  it('opens the database read-only and closes it after each snapshot', () => {
    const f = fixture()
    f.thread({ id: 'T1' })
    const close = vi.fn()
    const inner = new DatabaseSync(f.dbPath, { readOnly: true })
    const src = createT3Source({ dbPath: f.dbPath, warn: () => {}, now: () => NOW, open: () => ({ prepare: (sql: string) => inner.prepare(sql), close: () => { close(); inner.close() } }) })

    expect(src.snapshot().threads).toHaveLength(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(() => new DatabaseSync(f.dbPath, { readOnly: true }).exec("INSERT INTO orchestration_v2_projection_subagents VALUES ('x','x','x',NULL)")).toThrow()
  })

  it('runs 13 queries for a snapshot of 40 threads, one chunk per table, whatever the thread count (#563, #991)', () => {
    const f = fixture()
    for (let i = 0; i < 40; i++) {
      f.thread({ id: `T${i}` })
      f.run(`T${i}`, 1, 'completed')
      f.message(`T${i}`, 'user', RECENT, { text: 'go', createdBy: 'human' })
      f.subagent(`T${i}`, 'running', null)
    }
    let at = NOW
    const queries: string[] = []
    const src = createT3Source({
      dbPath: f.dbPath,
      warn: () => {},
      now: () => at,
      open: () => {
        const inner = new DatabaseSync(f.dbPath, { readOnly: true })
        return { prepare: (sql: string) => { if (!/^(BEGIN|COMMIT)$/.test(sql)) queries.push(sql); return inner.prepare(sql) }, close: () => inner.close() }
      },
    })

    expect(src.snapshot().threads).toHaveLength(40)
    // Normal and old-candidate threads, the runs and turn-items column checks, then the batched facts and global scans.
    expect(queries).toHaveLength(13)
    const probes = (): number => queries.filter((q) => q.includes("pragma_table_info('projection_projects')")).length
    expect(probes()).toBe(1)
    // The schema cannot change while the process runs: the project-root probe ran once, so the next read runs 12.
    queries.length = 0
    at = new Date(NOW.getTime() + 60 * 60_000)
    src.snapshot()
    expect(queries.length).toBeGreaterThan(0)
    expect(probes()).toBe(0)
  })

  // #896: a read takes seconds, so a write between two of its queries must not reach the snapshot.
  it('reads every table from one snapshot: a message written between the threads query and the messages query is not in it (#896)', () => {
    const f = fixture()
    f.db.exec('PRAGMA journal_mode=WAL')
    f.thread({ id: 'T1' })
    f.message('T1', 'user', RECENT, { text: 'early', createdBy: 'human' }, 0, 'm-early')
    const inner = new DatabaseSync(f.dbPath, { readOnly: true, timeout: 250 })
    let written = false
    const src = createT3Source({
      dbPath: f.dbPath,
      warn: () => {},
      now: () => NOW,
      open: () => ({
        prepare: (sql: string) => {
          if (!written && sql.includes('FROM orchestration_v2_projection_messages')) {
            written = true
            f.message('T1', 'assistant', RECENT, { text: 'late' }, 0, 'm-late')
          }
          return inner.prepare(sql)
        },
        close: () => inner.close(),
      }),
    })

    const snap = src.snapshot()

    expect(written).toBe(true)
    expect(snap.threads[0]?.messages.map((m) => m.text)).toEqual(['early'])
  })

  it('ends the read transaction when a query throws, so the handle holds no snapshot', () => {
    const f = fixture()
    f.thread({ id: 'T1' })
    const statements: string[] = []
    const inner = new DatabaseSync(f.dbPath, { readOnly: true })
    createT3Source({
      dbPath: f.dbPath,
      warn: () => {},
      now: () => NOW,
      open: () => ({
        prepare: (sql: string) => {
          statements.push(sql)
          if (sql.includes('FROM orchestration_v2_projection_runs')) throw Object.assign(new Error('database table is locked'), { errcode: 6 })
          return inner.prepare(sql)
        },
        close: () => inner.close(),
      }),
    }).snapshot()

    expect(statements[0]).toBe('BEGIN')
    expect(statements.at(-1)).toBe('COMMIT')
  })

  it('warns once for a repeated problem', () => {
    const warn = vi.fn()
    const src = createT3Source({ dbPath: join(tmpdir(), 'no-such-dir-t3', 'statev2.sqlite'), warn, now: () => NOW })
    src.snapshot()
    src.snapshot()

    expect(warn).toHaveBeenCalledTimes(1)
  })

  // #440: the tool-activity note ("in Bash for 7m") needs the tool call a thread has open.
  it('reads the newest still-running tool call of a thread as its open tool, a shell command named Bash', () => {
    const f = fixture()
    f.thread({ id: 'T1' })
    f.thread({ id: 'T2' })
    f.thread({ id: 'T3' })
    f.tool('T1', 'dynamic_tool', 'completed', 1, { toolName: 'Read', startedAt: '2026-10-09T11:40:00.000Z' })
    f.tool('T1', 'dynamic_tool', 'running', 2, { toolName: 'Edit', startedAt: '2026-10-09T11:50:00.000Z' })
    f.tool('T1', 'command_execution', 'running', 3, { startedAt: '2026-10-09T11:53:00.000Z' })
    f.tool('T2', 'command_execution', 'completed', 1, { startedAt: '2026-10-09T11:40:00.000Z' })

    const byId = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))

    expect(byId.get('T1')?.openTool).toEqual({ name: 'Bash', since: '2026-10-09T11:53:00.000Z' })
    expect(byId.get('T2')?.openTool ?? null).toBeNull()
    expect(byId.get('T3')?.openTool ?? null).toBeNull()
  })
})

describe('createT3Source: the newest timeline item of a running thread (#639)', () => {
  // #639: a running thread with no assistant message is alive while its timeline items keep arriving.
  it('reads the newest timeline item time of a running thread with no assistant message, and nothing for the others (#639)', () => {
    const f = fixture()
    for (const id of ['T1', 'T2', 'T3', 'T4']) f.thread({ id })
    f.run('T1', 1, 'running')
    f.item('T1', 1, '2026-10-09T11:50:00.000Z')
    f.item('T1', 2, '2026-10-09T11:58:00.000Z')
    f.run('T2', 1, 'running')
    f.message('T2', 'assistant', RECENT, { text: 'On it.' })
    f.item('T2', 1, '2026-10-09T11:58:00.000Z')
    f.run('T3', 1, 'completed')
    f.item('T3', 1, '2026-10-09T11:58:00.000Z')
    f.run('T4', 1, 'running')

    const byId = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))

    expect(byId.get('T1')?.latestItemAt).toBe('2026-10-09T11:58:00.000Z')
    expect(byId.get('T2')?.latestItemAt ?? null).toBeNull()
    expect(byId.get('T3')?.latestItemAt ?? null).toBeNull()
    expect(byId.get('T4')?.latestItemAt ?? null).toBeNull()
  })
})

describe('createT3Source: the project checkout of a thread whose worktree is gone (#2232)', () => {
  it('carries the thread project workspace_root as missingWorktree.repoDir, so restore runs git in the repo', () => {
    const seed = new DatabaseSync(':memory:')
    createT3Projection(seed, { runId: true, runtimeRequestTimes: true })
    seed.exec('ALTER TABLE orchestration_v2_projection_threads ADD COLUMN project_id TEXT')
    seed.exec('CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT)')
    seed.prepare('INSERT INTO projection_projects VALUES (?, ?)').run('p1', '/code/app')
    seed.prepare('INSERT INTO orchestration_v2_projection_threads (thread_id, created_at, updated_at, archived_at, deleted_at, payload_json, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('T1', RECENT, RECENT, null, null, JSON.stringify({ branch: 'story/1-x', worktreePath: '/nonexistent-t3/worktrees/app/t3-1' }), 'p1')
    const snap = createT3Source({ dbPath: ':memory:', warn: () => {}, now: () => NOW, open: () => seed as never, worktreeHolder: () => null }).snapshot()
    expect(snap.problem).toBeNull()
    expect(snap.threads[0]?.missingWorktree).toEqual({ path: '/nonexistent-t3/worktrees/app/t3-1', checkedOutAt: null, repoDir: '/code/app' })
  })
})

describe('createT3Source: a thread whose worktree is gone', () => {
  it('reads missingWorktree for a worktreePath that is absent on disk', () => {
    const f = fixture()
    const gone = join(f.dir, '.worktrees', 'e910-911-gone')
    f.thread({ id: 'T-gone', payload: { branch: 'story/E910-911-gone', worktreePath: gone } })
    const [t] = source(f).snapshot().threads
    expect(t?.missingWorktree).toEqual({ path: gone, checkedOutAt: null })
  })

  it('reads no missingWorktree when the path exists, or when the thread has no worktreePath', () => {
    const f = fixture()
    f.thread({ id: 'T-here', payload: { branch: 'b', worktreePath: f.dir } })
    f.thread({ id: 'T-none', payload: { branch: 'b' } })
    const byId = new Map(source(f).snapshot().threads.map((t) => [t.threadId, t]))
    expect(byId.get('T-here')?.missingWorktree ?? null).toBeNull()
    expect(byId.get('T-none')?.missingWorktree ?? null).toBeNull()
  })

  it('names the path where git has the thread branch checked out', () => {
    const f = fixture()
    const gone = join(f.dir, '.worktrees', 'e910-911-gone')
    f.thread({ id: 'T-gone', payload: { branch: 'story/911-wavy', worktreePath: gone } })
    const holder = '/work/.worktrees/911'
    const snap = createT3Source({ dbPath: f.dbPath, warn: () => {}, now: () => NOW, worktreeHolder: (_path, branch) => (branch === 'story/911-wavy' ? holder : null) }).snapshot()
    expect(snap.threads[0]?.missingWorktree).toEqual({ path: gone, checkedOutAt: holder })
  })
})

// #896: a later read re-reads only the threads updated since the last one, with a periodic full read.
describe('createT3Source delta reads (#896)', () => {
  const T_OLD = '2026-10-09T10:00:00.000Z'
  const T_MID = '2026-10-09T10:30:00.000Z'
  const T_NEW = '2026-10-09T11:00:00.000Z'
  const BUMPED = '2026-10-09T11:30:00.000Z'

  function seeded() {
    const f = fixture()
    for (const [id, at] of [['T1', T_OLD], ['T2', T_NEW], ['T3', T_MID]] as const) {
      f.thread({ id, updatedAt: at })
      f.run(id, 1, 'completed', at)
      f.message(id, 'user', at, { text: `hello ${id}`, createdBy: 'human' }, 0, `m-${id}`)
    }
    return f
  }

  /** A source whose queries are recorded, with a clock the test moves and a switch that makes the next open fail. */
  function recorded(f: { dbPath: string }) {
    const state = { clock: NOW.getTime(), failNext: false }
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const src = createT3Source({
      dbPath: f.dbPath,
      warn: () => {},
      now: () => new Date(state.clock),
      open: () => {
        if (state.failNext) {
          state.failNext = false
          throw Object.assign(new Error('database is locked'), { errcode: 5 })
        }
        const inner = new DatabaseSync(f.dbPath, { readOnly: true })
        return {
          prepare: (sql: string) => {
            const stmt = inner.prepare(sql)
            return { all: (...params: Array<string | number>) => { if (!/^(BEGIN|COMMIT)$/.test(sql)) queries.push({ sql, params }); return stmt.all(...params) } }
          },
          close: () => inner.close(),
        }
      },
    })
    return { src, state, queries }
  }

  const threadQuery = (queries: Array<{ sql: string; params: unknown[] }>) => queries.find((q) => q.sql.includes('FROM orchestration_v2_projection_threads') && q.sql.includes('worktree_path'))
  const perThread = (queries: Array<{ sql: string; params: unknown[] }>) => queries.filter((q) => /FROM orchestration_v2_projection_(runs|messages|subagents)/.test(q.sql))

  it('reads the second time only the thread updated since the first read, and keeps the others as they were', () => {
    const f = seeded()
    const { src, queries } = recorded(f)
    const first = src.snapshot()
    queries.length = 0

    f.db.prepare('UPDATE orchestration_v2_projection_threads SET updated_at = ? WHERE thread_id = ?').run(BUMPED, 'T2')
    f.message('T2', 'assistant', BUMPED, { text: 'new reply' }, 0, 'm-new')
    const second = src.snapshot()

    expect(threadQuery(queries)?.sql).toContain('updated_at > ?')
    expect(threadQuery(queries)?.params).toEqual(['2026-10-09T10:59:58.000Z'])
    const touched = perThread(queries)
    expect(touched.length).toBeGreaterThan(0)
    for (const q of touched) expect(q.params).toEqual(['T2'])
    const byId = (snap: typeof first) => new Map(snap.threads.map((t) => [t.threadId, t]))
    expect(byId(second).get('T2')?.messages.map((m) => m.text)).toEqual(['new reply', 'hello T2'])
    expect(byId(second).get('T2')?.updatedAt).toBe(BUMPED)
    expect(byId(second).get('T1')).toEqual(byId(first).get('T1'))
    expect(byId(second).get('T3')).toEqual(byId(first).get('T3'))
    expect(second.threads.map((t) => t.threadId)).toEqual(['T2', 'T3', 'T1'])
  })

  it('gives a thread a version that changes with its facts and stays put while they do not', () => {
    const f = seeded()
    const { src } = recorded(f)
    const first = src.snapshot()
    f.db.prepare('UPDATE orchestration_v2_projection_threads SET updated_at = ? WHERE thread_id = ?').run(BUMPED, 'T2')
    f.message('T2', 'assistant', BUMPED, { text: 'new reply' }, 0, 'm-new')
    const second = src.snapshot()
    const version = (snap: typeof first, id: string) => snap.threads.find((t) => t.threadId === id)?.version

    expect(version(first, 'T1')).toEqual(expect.any(String))
    expect(version(second, 'T1')).toBe(version(first, 'T1'))
    expect(version(second, 'T2')).not.toBe(version(first, 'T2'))
  })

  it('reads the whole window again once 60 seconds have passed since the last full read', () => {
    const f = seeded()
    const { src, state, queries } = recorded(f)
    src.snapshot()
    queries.length = 0

    state.clock += 59_000
    src.snapshot()
    expect(threadQuery(queries)?.sql).toContain('updated_at > ?')
    queries.length = 0

    state.clock += 2_000
    src.snapshot()
    expect(threadQuery(queries)?.sql).toContain('updated_at >= ?')
    for (const q of perThread(queries)) expect([...q.params].sort()).toEqual(['T1', 'T2', 'T3'])
  })

  it('reads the whole window again after a failed read', () => {
    const f = seeded()
    const { src, state, queries } = recorded(f)
    src.snapshot()
    state.failNext = true
    expect(src.snapshot().problem).toEqual({ kind: 't3-db-locked' })
    queries.length = 0

    const after = src.snapshot()

    expect(after.threads).toHaveLength(3)
    expect(threadQuery(queries)?.sql).toContain('updated_at >= ?')
  })

  it('reads the whole window again when the set of dk. threads changes', () => {
    const f = seeded()
    const { src, queries } = recorded(f)
    src.snapshot()
    f.thread({ id: 'dk.1', updatedAt: OLD })
    queries.length = 0

    const after = src.snapshot()

    expect(after.threads.map((t) => t.threadId)).toContain('dk.1')
    expect(threadQuery(queries)?.sql).toContain('updated_at >= ?')
  })

  it('drops a settled held thread that has left the 14-day window', () => {
    const f = seeded()
    const { src, state } = recorded(f)
    f.thread({ id: 'T-edge', updatedAt: '2026-09-25T12:00:30.000Z', payload: { settledAt: OLD } })
    expect(src.snapshot().threads.map((t) => t.threadId)).toContain('T-edge')

    state.clock += 45_000

    expect(src.snapshot().threads.map((t) => t.threadId)).not.toContain('T-edge')
  })

  it('keeps an open held thread as it crosses the window boundary', () => {
    const f = seeded()
    const { src, state, queries } = recorded(f)
    f.thread({ id: 'T-edge', updatedAt: '2026-09-25T12:00:30.000Z' })
    expect(src.snapshot().threads.map((t) => t.threadId)).toContain('T-edge')
    queries.length = 0
    state.clock += 45_000
    expect(src.snapshot().threads.map((t) => t.threadId)).toContain('T-edge')
    for (const q of perThread(queries)) expect(q.params).not.toContain('T-edge')
  })

  it('retains an old open thread on delta reads, removes it on settlement, and discovers a newly old thread', () => {
    const f = seeded()
    f.thread({ id: 'OLD-OPEN', updatedAt: OLD })
    f.run('OLD-OPEN', 1, 'completed', OLD)
    f.message('OLD-OPEN', 'assistant', OLD, { text: 'Done.' })
    const { src, queries } = recorded(f)
    expect(src.snapshot().threads.map((t) => t.threadId)).toContain('OLD-OPEN')
    queries.length = 0
    expect(src.snapshot().threads.map((t) => t.threadId)).toContain('OLD-OPEN')
    for (const q of perThread(queries)) expect(q.params).not.toContain('OLD-OPEN')
    f.db.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.settledAt', ?) WHERE thread_id = ?").run(OLD, 'OLD-OPEN')
    f.thread({ id: 'OLD-NEW', updatedAt: OLD })
    const ids = src.snapshot().threads.map((t) => t.threadId)
    expect(ids).not.toContain('OLD-OPEN')
    expect(ids).toContain('OLD-NEW')
  })

  it('refreshes changed old facts, and removes old archived or reparented threads without an updated_at change', () => {
    const f = seeded()
    for (const id of ['change', 'archive', 'child']) f.thread({ id, updatedAt: OLD })
    f.message('change', 'assistant', OLD, { text: 'old' })
    const { src, queries } = recorded(f)
    src.snapshot()
    f.db.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.branch', 'new') WHERE thread_id = 'change'").run()
    f.message('change', 'assistant', OLD, { text: 'new' }, 0, 'zzz')
    f.db.prepare("UPDATE orchestration_v2_projection_threads SET archived_at = ? WHERE thread_id = 'archive'").run(OLD)
    f.db.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.lineage.parentThreadId', 'parent') WHERE thread_id = 'child'").run()
    queries.length = 0
    const snap = src.snapshot()
    expect(snap.threads.find((t) => t.threadId === 'change')).toMatchObject({ branch: 'new', messages: [{ text: 'new' }, { text: 'old' }] })
    expect(snap.threads.map((t) => t.threadId)).not.toContain('archive')
    expect(snap.threads.map((t) => t.threadId)).not.toContain('child')
    for (const q of perThread(queries)) expect(q.params).toContain('change')
  })

  it('keeps rereading an old moving run until it finishes even without a thread timestamp change', () => {
    const f = fixture()
    f.thread({ id: 'old-running', updatedAt: OLD })
    f.run('old-running', 1, 'running', OLD)
    const { src } = recorded(f)
    expect(src.snapshot().threads[0]?.runs[0]?.status).toBe('running')
    f.db.prepare("UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE thread_id = 'old-running'").run()
    expect(src.snapshot().threads[0]?.runs[0]?.status).toBe('completed')
  })

  it('does not read history for 350 old settled threads and keeps the existing chunk budget', () => {
    const f = fixture()
    for (let i = 0; i < 350; i++) {
      f.thread({ id: `old-${i}`, updatedAt: OLD, payload: { settledAt: OLD } })
      f.message(`old-${i}`, 'assistant', OLD, { text: 'Done.' })
    }
    for (let i = 0; i < 350; i++) f.thread({ id: `recent-${i}` })
    f.thread({ id: 'candidate', updatedAt: OLD })
    const { src, queries } = recorded(f)
    expect(src.snapshot().threads).toHaveLength(351)
    const history = perThread(queries)
    expect(history).toHaveLength(4)
    for (const q of history) {
      expect(q.params).toHaveLength(351)
      expect(q.params).toContain('candidate')
      expect(q.params.some((id) => String(id).startsWith('old-'))).toBe(false)
    }
    queries.length = 0
    src.snapshot()
    for (const q of perThread(queries)) expect(q.params).not.toContain('candidate')
  })

  it('shows a request that opened between two reads on a thread the delta did not select', () => {
    const f = seeded()
    const { src } = recorded(f)
    src.snapshot()
    const node = f.request('T1', 'user_input', 'pending')
    f.questions('T1', node, ['which one?'])

    expect(src.snapshot().threads.find((t) => t.threadId === 'T1')?.openUserInput).toBe('which one?')
  })
  it('(#2745) reduceMessageText keeps the text of the two newest assistant messages and cuts the text no rule reads, on a full read and a delta read', () => {
    const f = fixture()
    f.thread({ id: 'A' })
    const long = `${'A long reply that no rule reads. '.repeat(300)}\nShould Claude merge?\nSee #321\nWAITING ON JAMES: approve`
    f.message('A', 'user', '2026-10-09T10:00:00.000Z', { text: 'Work story #1 and a long brief '.repeat(200), createdBy: 'docketship' }, 0, 'U1')
    f.message('A', 'assistant', '2026-10-09T10:01:00.000Z', { text: long }, 0, 'A1')
    f.message('A', 'assistant', '2026-10-09T10:02:00.000Z', { text: long }, 0, 'A2')
    const t3 = createT3Source({ dbPath: f.dbPath, warn: () => {}, now: () => NOW, reduceMessageText: true })
    const textOf = (): Record<string, string> => Object.fromEntries((t3.snapshot().threads[0]?.messages ?? []).map((m) => [m.id, m.text]))

    const first = textOf()
    expect(first.A2).toBe(long)
    expect(first.U1).toBe('')
    expect(first.A1).toBe('Q: Should Claude merge?\n#321\nWAITING ON JAMES: approve')

    f.message('A', 'assistant', '2026-10-09T10:03:00.000Z', { text: long }, 0, 'A3')
    f.db.prepare('UPDATE orchestration_v2_projection_threads SET updated_at = ? WHERE thread_id = ?').run('2026-10-09T11:30:00.000Z', 'A')
    const second = textOf()
    expect(second.A3).toBe(long)
    expect(second.A2).toBe('Q: Should Claude merge?\n#321\nWAITING ON JAMES: approve')
    const retained = t3.retainedMessages() as unknown as Array<{ text: string }>
    expect(retained.reduce((n, m) => n + m.text.length, 0)).toBeLessThan(long.length * 2)
  })

  it('(#2745) keeps every message whole when reduceMessageText is not set', () => {
    const f = fixture()
    f.thread({ id: 'A' })
    f.message('A', 'assistant', '2026-10-09T10:01:00.000Z', { text: 'older reply' }, 0, 'A1')
    f.message('A', 'assistant', '2026-10-09T10:02:00.000Z', { text: 'newer reply' }, 0, 'A2')
    f.message('A', 'user', '2026-10-09T10:03:00.000Z', { text: 'a person wrote this', createdBy: 'example-owner' }, 0, 'U1')
    expect(source(f).snapshot().threads[0]?.messages.map((m) => m.text)).toEqual(['a person wrote this', 'newer reply', 'older reply'])
  })
})
