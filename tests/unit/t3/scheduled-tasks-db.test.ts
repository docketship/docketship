import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { listScheduledTasksFromDb, withScheduledTasksFallback } from '../../../src/t3/scheduled-tasks-db.js'
import { tmpDir } from '../../helpers/tmp.js'

// #1268: T3 0.1.5-nightly answers `Unknown request tag: scheduledTasks.list`; its `scheduled_tasks` table still names each task's thread.
function t3Db(): string {
  const path = join(tmpDir('dk-sched-'), 'statev2.sqlite')
  const db = new DatabaseSync(path)
  db.exec('create table scheduled_tasks (task_id text primary key, title text not null, thread_id text, enabled integer not null, created_by text not null, schedule_json text not null)')
  db.prepare('insert into scheduled_tasks values (?, ?, ?, ?, ?, ?)').run('t1', 'check back', 'thread-a', 1, 'agent', '{"type":"once","at":"2026-11-27T10:00:00.000Z"}')
  db.prepare('insert into scheduled_tasks values (?, ?, ?, ?, ?, ?)').run('t2', 'nightly', null, 1, 'user', '{"type":"interval","everyMs":3600000}')
  db.prepare('insert into scheduled_tasks values (?, ?, ?, ?, ?, ?)').run('t3', 'hook', 'thread-a', 1, 'agent', 'not json')
  db.close()
  return path
}

describe('listScheduledTasksFromDb', () => {
  it('reads each task with the thread it is bound to, its creator and its schedule type; an unreadable schedule has no type (#4458)', () => {
    expect(listScheduledTasksFromDb(t3Db())).toEqual([
      { id: 't1', title: 'check back', threadId: 'thread-a', createdBy: 'agent', scheduleType: 'once' },
      { id: 't2', title: 'nightly', threadId: null, createdBy: 'user', scheduleType: 'interval' },
      { id: 't3', title: 'hook', threadId: 'thread-a', createdBy: 'agent' },
    ])
  })
})

describe('withScheduledTasksFallback', () => {
  it('reads the database when T3 does not know the list call', async () => {
    const list = withScheduledTasksFallback(async () => { throw new Error('T3 RPC call to http://127.0.0.1:3773 failed: Unknown request tag: scheduledTasks.list') }, () => listScheduledTasksFromDb(t3Db()))
    expect((await list()).map((t) => t.threadId)).toEqual(['thread-a', null, 'thread-a'])
  })

  it('passes any other failure through, so an unreachable T3 still holds the thread', async () => {
    const list = withScheduledTasksFallback(async () => { throw new Error('no answer within 5000ms') }, () => [])
    await expect(list()).rejects.toThrow('no answer within')
  })

  it('keeps the RPC answer when T3 gives one', async () => {
    const list = withScheduledTasksFallback(async () => [{ id: 'x', title: 'x', threadId: 'thread-b' }], () => [])
    expect(await list()).toEqual([{ id: 'x', title: 'x', threadId: 'thread-b' }])
  })
})
