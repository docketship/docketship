// A fixture statev2.sqlite (T3's real column layout from tests/helpers/t3-projection.ts) and the agent wired to it, a fake hub and a fake T3 client.
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createAgent, type AgentOptions, createT3Commands, createT3ThreadReader, wsSocketFactory, type Agent, type T3CommandClient, type ThreadReader } from '../../../packages/agent/src/index.js'
import { createT3AsBuilt } from '../../helpers/t3-projection.js'
import { tmpDir } from '../../helpers/tmp.js'
import { startFakeHub, type FakeHub } from './fake-hub.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
export const T1 = '2026-10-09T11:00:00.000Z'
export const T2 = '2026-10-09T11:30:00.000Z'

/** `threadCreatedAt` is the `created_at` of every thread; a test whose issues are newer than `T1` passes a later one, since a thread older than its issue is not read for its row. */
export function createFixture(threadCreatedAt: string = T1) {
  const dir = tmpDir('agent-')
  const dbPath = join(dir, 'statev2.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode=WAL')
  createT3AsBuilt(db)
  // The as-built helper lacks the messages table and the `node_id` column the reader selects on turn_items and runtime_requests; add them.
  db.exec('ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN node_id TEXT')
  db.exec('ALTER TABLE orchestration_v2_projection_runtime_requests ADD COLUMN node_id TEXT')
  db.exec('ALTER TABLE orchestration_v2_projection_runtime_requests ADD COLUMN resolved_at TEXT')
  db.exec('CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, streaming INTEGER, created_at TEXT, payload_json TEXT)')
  db.exec('CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, title TEXT NOT NULL, thread_id TEXT, created_by TEXT, schedule_json TEXT)')
  let seq = 0
  return {
    dbPath,
    thread(id: string, updatedAt: string, opts: { deletedAt?: string; archivedAt?: string; payload?: Record<string, unknown> } = {}): void {
      db.prepare('INSERT OR REPLACE INTO orchestration_v2_projection_threads (thread_id, project_id, title, created_at, updated_at, archived_at, deleted_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        id, 'proj-1', `title ${id}`, threadCreatedAt, updatedAt, opts.archivedAt ?? null, opts.deletedAt ?? null, JSON.stringify({ title: `title ${id}`, worktreePath: null, ...opts.payload }),
      )
    },
    message(threadId: string, role: string, createdAt: string, text: string): void {
      seq += 1
      db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)').run(`m-${seq}`, threadId, role, 0, createdAt, JSON.stringify({ text }))
    },
    run(threadId: string, ordinal: number, status: string, runId: string): void {
      db.prepare('INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)').run(runId, threadId, ordinal, status, T1, '{}')
    },
    /** A runtime request of the thread, as T3 writes it (`status` pending, resolved, cancelled...). */
    request(threadId: string, status: string, kind = 'approval'): void {
      seq += 1
      db.prepare('INSERT INTO orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(`rq-${seq}`, threadId, `n-${seq}`, kind, status, T1, null, '{}')
    },
    /** T3 without its scheduled_tasks table, so the agent's task read throws. */
    dropTasksTable(): void {
      db.exec('DROP TABLE scheduled_tasks')
    },
    dropRequests(): void {
      db.exec('DELETE FROM orchestration_v2_projection_runtime_requests')
    },
    task(taskId: string, title: string, threadId: string | null): void {
      db.prepare('INSERT INTO scheduled_tasks VALUES (?, ?, ?, ?, ?)').run(taskId, title, threadId, 'agent', '{"type":"once"}')
    },
    close: () => db.close(),
  }
}

export interface FakeClientCalls {
  launch: Array<Parameters<T3CommandClient['launchThread']>[0]>
  interrupt: Array<{ threadId: string; runId: string }>
}

export function fakeClient(threadId = 'thr-launched'): { client: T3CommandClient; calls: FakeClientCalls } {
  const calls: FakeClientCalls = { launch: [], interrupt: [] }
  const client: T3CommandClient = {
    launchThread: async (input) => {
      calls.launch.push(input)
      return { threadId }
    },
    deleteThread: async () => ({ sequence: 1 }),
    settleThread: async () => ({ sequence: 1 }),
    dispatchMessage: async () => ({ sequence: 1 }),
    interruptRun: async (input) => {
      calls.interrupt.push({ threadId: input.threadId, runId: input.runId })
      return { sequence: 1 }
    },
  }
  return { client, calls }
}

export async function startAgent(options: { dbPath: string; client: T3CommandClient; bufferSize?: number; reader?: ThreadReader; log?: (message: string) => void; extra?: Partial<AgentOptions> }): Promise<{ hub: FakeHub; agent: Agent; stop(): Promise<void> }> {
  const hub = await startFakeHub()
  const agent = createAgent({
    hubUrl: hub.url,
    machineId: 'machine-1',
    agentVersion: '0.0.0-test',
    t3EnvironmentId: null,
    bootId: 'boot-1',
    reader: options.reader ?? createT3ThreadReader({ dbPath: options.dbPath, now: () => NOW, warn: () => {} }),
    commands: createT3Commands({ client: options.client, newId: () => 'generated-id', openThread: async () => {}, environmentId: () => null }),
    createSocket: wsSocketFactory,
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle) },
    log: options.log ?? (() => {}),
    pollIntervalMs: 0,
    ...(options.bufferSize === undefined ? {} : { bufferSize: options.bufferSize }),
    ...options.extra,
  })
  agent.start()
  return {
    hub,
    agent,
    async stop() {
      agent.stop()
      await hub.close()
    },
  }
}
