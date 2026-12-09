import { isDeepStrictEqual } from 'node:util'

/**
 * docketship#2935: a schema parse copies every object it reads, so a hub that keeps both a decoded record and its parse holds each record twice (the copies' objects were about 5 MB of the live hub's heap
 * for the held threads alone). When the parse equals the record it read (the usual case: the record is an earlier parse's output), the record is the value to keep and the copy is garbage.
 * A record the parse changed (a default added, an unknown key dropped) keeps the parse.
 */
export function reuseIfUnchanged<T>(raw: unknown, parsed: T): T {
  return isDeepStrictEqual(raw, parsed) ? (raw as T) : parsed
}
