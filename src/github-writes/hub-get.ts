// docketship#2363, #3881: one authenticated `GET` on the hub, shared by the commands that read the hub (`explain`, the row-log readers).
import { z } from 'zod'
import { errorMessage } from '../util/errors.js'

/** Headers must arrive within 5 s. #4188: the body gets its own, longer limit, since a 21 MB row-log answer took 5.5 to 8.2 s after headers at 0.5 to 0.8 s. */
const HUB_HEADERS_TIMEOUT_MS = 5000
const HUB_BODY_TIMEOUT_MS = 60_000

/** The hub did not answer (connection refused, timeout, DNS). A non-200 answer is a plain Error: the hub is up. */
export class HubUnreachableError extends Error {}

/** One `GET` on the hub with its bearer token, parsed with `schema`. Throws with the hub's message on a non-200 answer. */
export async function hubGet<T>(hub: { url: string; token: string }, path: string, schema: z.ZodType<T>, fetcher: typeof fetch): Promise<T> {
  const base = hub.url.replace(/\/+$/, '')
  const abort = new AbortController()
  // One timer at a time: the headers limit runs until `fetcher` answers, then the body limit runs until the body is read.
  let timer = setTimeout(() => abort.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), HUB_HEADERS_TIMEOUT_MS)
  try {
    let res: Response
    try {
      res = await fetcher(`${base}${path}`, { headers: { authorization: `Bearer ${hub.token}` }, signal: abort.signal })
    } catch (error) {
      throw new HubUnreachableError(`the docketship hub is not reachable at ${base}: ${errorMessage(error)}`)
    }
    clearTimeout(timer)
    timer = setTimeout(() => abort.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), HUB_BODY_TIMEOUT_MS)
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => null)
      const message = z.object({ message: z.string() }).safeParse(body)
      throw new Error(`the hub at ${base} answered ${res.status}${message.success ? `: ${message.data.message}` : ''}`)
    }
    // #4187: the abort also covers the body read, and its error carries no hub or path.
    let payload: unknown
    try {
      payload = await res.json()
    } catch (error) {
      const aborted = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
      throw new Error(`the hub at ${base} ${aborted ? 'did not finish' : 'sent an answer that is not JSON for'} ${path}: ${errorMessage(error)}`)
    }
    return schema.parse(payload)
  } finally {
    clearTimeout(timer)
  }
}
