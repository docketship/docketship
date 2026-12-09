import { isDeepStrictEqual } from 'node:util'
import { canonicalJson } from '../../../src/core/canonical-json.ts'

/**
 * docketship#2787: whether a state-store copy and a SQLite copy hold the same data, as their canonical JSON compares. Two deeply equal values always write the same canonical JSON (it sorts the keys
 * deep equality ignores), so a match is found with no text written; only values that are not deeply equal are written out and compared as before.
 */
export const sameStoredData = (held: unknown, stored: unknown): boolean => isDeepStrictEqual(held, stored) || canonicalJson(held) === canonicalJson(stored)
