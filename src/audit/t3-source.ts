// docketship#824: reads one repo's threads from T3's statev2.sqlite, read-only. Ported from the 2026-10-24 run audit's extract.ts.
import { defaultT3DbPath, prepareAuditItems, queryAuditThreads, withT3Db } from '../t3/db.js'
import type { AuditWindow, T3AuditThread, T3Item } from './types.js'

const ITEM_TYPES = `'user_message','assistant_message','user_input_request','system_notice','notification','error'`

interface ThreadRow { thread_id: string; created_at: string }
interface ItemRow { type: string; status: string | null; updated_at: string; payload_json: string }

/** A picker thread id is `dk.<base64 of "story:owner/repo#N">.<uuid>`; any other id names no story. */
export function storyOfThreadId(threadId: string): { repo: string; number: number } | null {
  if (!threadId.startsWith('dk.')) return null
  const decoded = Buffer.from(threadId.split('.')[1] ?? '', 'base64').toString()
  const m = /^(?:story|epic):([^#\s]+\/[^#\s]+)#(\d+)$/.exec(decoded)
  return m === null ? null : { repo: m[1]!, number: Number(m[2]) }
}

function parsePayload(json: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(json)
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** Top-level threads of `repo` with any activity in the window, each with its message, question, notice and error items. */
export function readRepoThreads(repo: string, window: AuditWindow, dbPath = defaultT3DbPath()): T3AuditThread[] {
  return withT3Db(dbPath, (db) => {
    const threads = queryAuditThreads(db, window.since, window.until) as unknown as ThreadRow[]
    const readItems = prepareAuditItems(db, ITEM_TYPES)
    const out: T3AuditThread[] = []
    for (const t of threads) {
      const story = storyOfThreadId(t.thread_id)
      if (story === null || story.repo.toLowerCase() !== repo.toLowerCase()) continue
      const rows = readItems(t.thread_id) as unknown as ItemRow[]
      const mapped: T3Item[] = rows.map((r) => ({ type: r.type, status: r.status, at: r.updated_at, payload: parsePayload(r.payload_json) }))
      out.push({ threadId: t.thread_id, createdAt: t.created_at, repo: story.repo, story: story.number, items: mapped })
    }
    return out
  })
}
