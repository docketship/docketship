// docketship#4019: the 5-minute full read took the text of every user message out of SQLite and into a JS string, then the reduction dropped it (a user message reads as empty to every rule). A replica agent held about 33 MB of RSS for it.
import { describe, expect, it } from 'vitest'
import { createT3Source } from '../../../packages/agent/src/source/t3-source.js'
import { createT3ThreadReader } from '../../../packages/agent/src/index.js'
import { openT3Db } from '../../../src/t3/db.js'
import { createFixture, T1, T2 } from './agent-fixture.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const USER_TEXT = `please fix #12 and GOAL: ship it\nWAITING ON #3\n${'x'.repeat(5000)}?`

/** A source over the fixture db that records the `text` of each row the messages statements return, by role. */
function recordingSource(dbPath: string, reduceMessageText: boolean) {
  const userTexts: string[] = []
  const assistantTexts: string[] = []
  const source = createT3Source({
    dbPath,
    now: () => NOW,
    warn: () => {},
    reduceMessageText,
    open: (path) => {
      const db = openT3Db(path)
      return {
        prepare: (sql: string) => {
          const statement = db.prepare(sql)
          return {
            all: (...params: Array<string | number>) => {
              const rows = statement.all(...params) as Array<Record<string, unknown>>
              if (sql.includes('projection_messages') && sql.includes('ROW_NUMBER')) for (const row of rows) (row.role === 'user' ? userTexts : assistantTexts).push(typeof row.text === 'string' ? row.text : '')
              return rows
            },
          }
        },
        close: () => db.close(),
      }
    },
  })
  return { source, userTexts, assistantTexts }
}

function seed(fx: ReturnType<typeof createFixture>): void {
  fx.thread('thr-a', T2)
  fx.message('thr-a', 'user', T1, USER_TEXT)
  fx.message('thr-a', 'assistant', T1, 'older\nIs this the one? #7\nWAITING ON #7: the check')
  fx.message('thr-a', 'user', T2, USER_TEXT)
  fx.message('thr-a', 'assistant', T2, 'newest answer with GOAL: done')
}

describe('the messages a full read takes out of SQLite (#4019)', () => {
  it('a reducing source reads no text for a user message and the whole text of an assistant message', () => {
    const fx = createFixture()
    try {
      seed(fx)
      const { source, userTexts, assistantTexts } = recordingSource(fx.dbPath, true)
      expect(source.snapshot().problem).toBeNull()
      expect(userTexts).toEqual(['', ''])
      expect(assistantTexts).toContain('newest answer with GOAL: done')
      expect(assistantTexts).toContain('older\nIs this the one? #7\nWAITING ON #7: the check')
    } finally {
      fx.close()
    }
  })

  it('a source that does not reduce keeps the text of a user message (the bridge reads it)', () => {
    const fx = createFixture()
    try {
      seed(fx)
      const { source, userTexts } = recordingSource(fx.dbPath, false)
      const thread = source.snapshot().threads[0]
      expect(userTexts).toEqual([USER_TEXT, USER_TEXT])
      expect(thread?.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual([USER_TEXT, USER_TEXT])
    } finally {
      fx.close()
    }
  })

  it('the reduced facts of a thread are those the reduction made from the full text of every message', () => {
    const fx = createFixture()
    try {
      seed(fx)
      const reduced = recordingSource(fx.dbPath, true).source.snapshot().threads[0]
      const full = recordingSource(fx.dbPath, false).source.snapshot().threads[0]
      // Every rule reads the reduced facts, so the reduced source must hand back, per message, what reducing the full read gives.
      expect(reduced?.messages.map((m) => ({ role: m.role, createdAt: m.createdAt, streaming: m.streaming }))).toEqual(full?.messages.map((m) => ({ role: m.role, createdAt: m.createdAt, streaming: m.streaming })))
      expect(reduced?.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['', ''])
      expect(reduced?.messages.filter((m) => m.role === 'assistant').map((m) => m.text)).toEqual(['newest answer with GOAL: done', '#7\n#7\nWAITING ON #7: the check'])
    } finally {
      fx.close()
    }
  })
})

/** The statements #4019 replaced, as they read before: every message row parsed for its text, and the goal query without the `payload_json` test. */
const OLD_MESSAGES = (marks: string): string => `SELECT thread_id, message_id, role, streaming, created_at, text, created_by FROM (
         SELECT thread_id, message_id, role, streaming, created_at,
           json_extract(payload_json, '$.text') AS text,
           json_extract(payload_json, '$.createdBy') AS created_by,
           ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY created_at DESC, message_id DESC) AS rn
         FROM orchestration_v2_projection_messages WHERE thread_id IN (${marks})) WHERE rn <= 6 ORDER BY thread_id, created_at DESC, message_id DESC`

function readerOver(dbPath: string, before: boolean) {
  return createT3ThreadReader({
    dbPath,
    now: () => NOW,
    warn: () => {},
    open: (path) => {
      const db = openT3Db(path)
      return {
        prepare: (sql: string) => {
          const rewritten = !before ? sql : sql.includes('ROW_NUMBER') && sql.includes('projection_messages') ? OLD_MESSAGES(sql.match(/thread_id IN \(([?, ]+)\)/)?.[1] ?? '') : sql.replace("payload_json LIKE '%GOAL:%' AND ", '')
          const statement = db.prepare(rewritten)
          return { all: (...params: Array<string | number>) => statement.all(...params) }
        },
        close: () => db.close(),
      }
    },
  })
}

describe('what each reader of the messages of a thread sees after the cut (#4019)', () => {
  it('the reader reports the same threads as with the statements it replaced: window, ties, GOAL outside the window, questions, waiting lines', async () => {
    const fx = createFixture()
    try {
      seed(fx)
      // thr-b: nine messages, so the newest six leave the first assistant message (the only one with a GOAL line) outside the window; two share a created_at.
      fx.thread('thr-b', T2)
      fx.message('thr-b', 'assistant', '2026-10-09T09:00:00.000Z', 'GOAL: build it')
      for (let i = 0; i < 8; i++) fx.message('thr-b', i % 2 === 0 ? 'user' : 'assistant', `2026-10-09T10:0${i}:00.000Z`, i % 2 === 0 ? `user ${i} ${USER_TEXT}` : `answer ${i}\nShall I continue?\nsee #${100 + i}`)
      fx.message('thr-b', 'assistant', '2026-10-09T10:07:00.000Z', 'tie answer\nWAITING ON CHECKS: the suite (t3_background_wait)')
      fx.thread('thr-c', '2026-10-09T10:30:00.000Z')
      fx.message('thr-c', 'user', T1, 'only a user message')
      const after = await readerOver(fx.dbPath, false).read()
      const before = await readerOver(fx.dbPath, true).read()
      expect([after.problem, before.problem]).toEqual([null, null])
      expect(after.threads).toHaveLength(3)
      expect(after.threads).toEqual(before.threads)
    } finally {
      fx.close()
    }
  })

  it('the source marks a thread whose GOAL line sits outside the six-message window, as with the statement it replaced', () => {
    const fx = createFixture()
    try {
      fx.thread('thr-b', T2)
      fx.message('thr-b', 'assistant', '2026-10-09T09:00:00.000Z', 'GOAL: build it')
      for (let i = 0; i < 7; i++) fx.message('thr-b', 'assistant', `2026-10-09T10:0${i}:00.000Z`, `answer ${i}`)
      fx.thread('thr-c', T2)
      fx.message('thr-c', 'assistant', '2026-10-09T09:00:00.000Z', 'no marker here, only goal: lowercase')
      const byId = new Map(recordingSource(fx.dbPath, true).source.snapshot().threads.map((t) => [t.threadId, t]))
      expect(byId.get('thr-b')?.goalLineSeen).toBe(true)
      expect(byId.get('thr-c')?.goalLineSeen).toBe(false)
    } finally {
      fx.close()
    }
  })
})
