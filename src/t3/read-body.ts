import { T3Error } from './errors.js'

/** `code: message` of an error, or its `String()` when it carries neither. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const code = 'code' in error && typeof error.code === 'string' ? `${error.code}: ` : ''
  return `${code}${error.message}`
}

/**
 * #477: the T3Error for a body that was cut mid-read. undici throws `TypeError: terminated` when the socket drops mid-body; the
 * real reason sits in `err.cause` (`UND_ERR_SOCKET`, `other side closed`). A cut body is `unreachable`: the caller got no answer.
 * Logs the cause to stderr once, so the bridge log names what `terminated` hides.
 */
export function cutBodyError(error: unknown, status: number, url: URL, method: string): T3Error {
  const cause = error instanceof Error && error.cause !== undefined ? ` (cause ${describeError(error.cause)})` : ''
  const detail = `${describeError(error)}${cause}`
  console.error(`T3 ${method} ${url.pathname} response body cut after ${status}: ${detail}`)
  return new T3Error(`T3 ${method} ${url.pathname} response body cut: ${detail}`, { cause: error, outcome: 'unreachable' })
}

/** #477: reads a T3 response body; a cut body throws `cutBodyError`. */
export async function readBody(res: Response, url: URL, method: string): Promise<string> {
  try {
    return await res.text()
  } catch (error) {
    throw cutBodyError(error, res.status, url, method)
  }
}
