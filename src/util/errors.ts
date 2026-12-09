/** The message of a thrown value: an Error's own message, otherwise the value as a string. Self-contained (no imports, no module references) so `ERROR_MESSAGE_SOURCE` can ship it to a worker. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `errorMessage` as source text, for the worker programs that ship as `toString()` source and cannot import it (t3-http-worker.ts, t3-sqlite-worker.ts). */
export const ERROR_MESSAGE_SOURCE = errorMessage.toString()

/** The thrown value as an Error: an Error passes through, anything else is wrapped with `String(value)` as its message. */
export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/** The first line of an Error's message, for a one-line report; a thrown non-Error is stringified whole. */
export function errorFirstLine(error: unknown): string {
  if (error instanceof Error) return error.message.split('\n')[0] ?? ''
  return String(error)
}
