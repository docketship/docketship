import { isLaunchThreadId } from '../launch/ids.js'

const UUID_PATTERN = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const UUID = new RegExp(`^${UUID_PATTERN}$`, 'i')

/** PICKER-58: T3 routes the `threads` host (pingdotgg/t3code#18454); the singular `thread` host is ignored. */
export function threadUrl(environmentId: string, threadId: string): string {
  return `t3code://threads/${environmentId}/${threadId}`
}

const THREAD_URL = new RegExp(`^t3code://threads/(${UUID_PATTERN})/([^/]+)$`, 'i')

export interface ThreadRef {
  environmentId: string
  threadId: string
}

export function parseThreadUrl(url: string): ThreadRef | null {
  const match = THREAD_URL.exec(url)
  const [, environmentId, threadId] = match ?? []
  if (environmentId === undefined || threadId === undefined) return null
  // A thread id is a bare UUID or a docketship `dk.` launch id; anything else could reach `open` as a flag.
  return UUID.test(threadId) || isLaunchThreadId(threadId) ? { environmentId, threadId } : null
}
