// #1098: what T3's thread detail (`GET /api/orchestration/threads/:id`) holds for a probe thread that ended without an
// assistant message, as one bounded line for the nightly log. The shell lists only the newest visible message, so a
// thread that completed with none needs its detail read to name why.
const MAX_CHARS = 600
const QUOTE_CHARS = 120
const NEWEST = 3

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const clip = (value: unknown, max = QUOTE_CHARS): string => String(value ?? '').replace(/\s+/g, ' ').slice(0, max)

/** The first string field of an item among `keys`, so one summary reads the item shapes T3 uses without a schema per kind. */
const textOf = (item: unknown, keys: string[]): string => {
  if (!isRecord(item)) return ''
  const key = keys.find((k) => typeof item[k] === 'string' && item[k] !== '')
  return key === undefined ? '' : clip(item[key])
}

const newest = (list: unknown): unknown[] => (Array.isArray(list) ? list.slice(-NEWEST) : [])

export function summarizeDetail(body: unknown): string {
  const projection = isRecord(body) ? body['projection'] : undefined
  if (!isRecord(projection)) return 'detail has no projection'
  const counts = Object.entries(projection)
    .filter(([, value]) => Array.isArray(value))
    .map(([key, value]) => `${key}=${(value as unknown[]).length}`)
    .join(' ')
  const quotes = [
    ...newest(projection['messages']).map((m) => `${clip(isRecord(m) ? m['role'] : '')}: ${textOf(m, ['text'])}`),
    ...newest(projection['turnItems']).map((i) => `${clip(isRecord(i) ? i['type'] : '')} ${textOf(i, ['message', 'text', 'error', 'summary'])}`.trim()),
    ...newest(projection['activities']).map((a) => `${clip(isRecord(a) ? (a['kind'] ?? a['type']) : '')}: ${textOf(a, ['summary', 'message', 'detail'])}`),
  ]
  return `detail ${counts}; ${quotes.join(' | ')}`.slice(0, MAX_CHARS)
}

/** Reads one thread's detail from a live T3 and summarizes it; a failed read returns the failure, since the caller is already reporting one. */
export async function readDetail(baseUrl: string, token: string, threadId: string): Promise<string> {
  try {
    const res = await fetch(new URL(`/api/orchestration/threads/${encodeURIComponent(threadId)}`, baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-t3-orchestration-protocol': '2' },
    })
    if (!res.ok) return `detail read failed: ${res.status}`
    return summarizeDetail(await res.json())
  } catch (error) {
    return `detail read failed: ${error instanceof Error ? error.message : String(error)}`
  }
}

/** The newest assistant message text in a detail body, or null. The pinned T3 sets every shell row's `latestVisibleMessage` to null (ProjectionStore.ts, "Thread detail owns message bodies"), so a reply is read here. */
export function assistantTextOf(body: unknown): string | null {
  const projection = isRecord(body) ? body['projection'] : undefined
  const messages = isRecord(projection) && Array.isArray(projection['messages']) ? projection['messages'] : []
  for (const message of [...messages].reverse()) {
    if (isRecord(message) && message['role'] === 'assistant' && typeof message['text'] === 'string' && message['text'] !== '') return message['text']
  }
  return null
}

/** Reads one thread's newest assistant message text from a live T3's detail; a failed read returns null so the poll tries again. */
export async function readAssistantText(baseUrl: string, token: string, threadId: string): Promise<string | null> {
  try {
    const res = await fetch(new URL(`/api/orchestration/threads/${encodeURIComponent(threadId)}`, baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-t3-orchestration-protocol': '2' },
    })
    return res.ok ? assistantTextOf(await res.json()) : null
  } catch {
    return null
  }
}
