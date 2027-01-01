import type { SeenSnapshot } from './seen-model.js'

/** What the store records per key: the status the row had when it was acknowledged (`rows-model.ts`'s `ackStatus`). */
export type AckStatus = string

/** Matches the shape of `window.localStorage` the page uses, kept narrow so tests can inject an in-memory stand-in. */
export interface AckStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  /** #896: merges the bridge's seen record (`GET /api/rows/seen`) into the stored acks and New markers without sending anything back. Absent: the storage keeps no seen record. */
  applySeen?(snapshot: SeenSnapshot): void
}

const STORAGE_KEY = 'picker:acks'
/** Projects whose options were already recorded as the first-visit baseline. */
const BASELINE_KEY = 'picker:ack-projects'

function loadBaselined(storage: AckStorage): Set<string> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(BASELINE_KEY) ?? '[]')
    return new Set(Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : [])
  } catch {
    return new Set()
  }
}

/**
 * First visit to `project`: records every current option (`entries`, keyed by
 * `ackKey`) as acknowledged, silently, and remembers the project. Later calls
 * for the same project change nothing, so only options that appear or change
 * status after the first visit show NEW or CHANGED.
 */
export function baselineProject(
  storage: AckStorage,
  acks: ReadonlyMap<string, AckStatus>,
  project: string,
  entries: ReadonlyArray<readonly [string, AckStatus]>,
): Map<string, AckStatus> {
  const baselined = loadBaselined(storage)
  if (baselined.has(project)) return new Map(acks)
  const next = new Map(acks)
  for (const [key, status] of entries) if (!next.has(key)) next.set(key, status)
  save(storage, next)
  baselined.add(project)
  storage.setItem(BASELINE_KEY, JSON.stringify([...baselined]))
  return next
}

function parse(raw: string): Map<string, AckStatus> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return new Map()
    const entries = Object.entries(parsed as Record<string, unknown>).filter(
      (entry): entry is [string, AckStatus] => typeof entry[1] === 'string',
    )
    return new Map(entries)
  } catch {
    return new Map()
  }
}

/** Reads every acknowledgement, keyed by `ackKey` (`row-format.ts`). Malformed or absent storage yields an empty map. */
export function loadAcks(storage: AckStorage): Map<string, AckStatus> {
  const raw = storage.getItem(STORAGE_KEY)
  return raw === null ? new Map() : parse(raw)
}

function save(storage: AckStorage, acks: ReadonlyMap<string, AckStatus>): void {
  storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(acks)))
}

/** Records `key` as acknowledged at `status`, persists it, and returns the updated map. */
export function acknowledge(
  storage: AckStorage,
  acks: ReadonlyMap<string, AckStatus>,
  key: string,
  status: AckStatus,
): Map<string, AckStatus> {
  const next = new Map(acks)
  next.set(key, status)
  save(storage, next)
  return next
}
