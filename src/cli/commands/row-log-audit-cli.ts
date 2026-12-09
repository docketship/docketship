// #1334. Wired as `docketship row-log audit [--since <iso date>] [--db <path>] [--json]`: reads the row log (#2132: the shared state store, or `state.db`
// beside the picker.db that `--db` names) and prints the patterns that broke the state machine before. It writes nothing and posts nowhere.
import { defaultLedgerPath } from '../../audit/ledger-source.js'
import { readRowLog, type RowLogStoreIo } from '../../audit/row-log-source.js'
import { DEFAULT_BUDGETS } from '../../core/model.js'

import { errorMessage } from '../../util/errors.js'
import { ownerName } from '../../core/owner.js'
export interface RowLogIo extends RowLogStoreIo {
  out(text: string): void
  err(text: string): void
}

const USAGE = 'usage: docketship row-log audit [--since <iso date>] [--db <path>] [--json]'

/** A label that flips A -> B -> A inside this window is a round trip. */
const ROUND_TRIP_WINDOW_MS = 30 * 60_000
/** The same op or rule failing this many times on one subject, with the same text, is a repeated failure. */
const REPEATED_FAILURE_MIN = 3
const UNREADABLE_SUFFIX = ' (T3 unreadable)'

/**
 * Automation rules whose `sent` count per subject has a cap. `nudge` reads `DEFAULT_BUDGETS.nudgeCap` (src/core/model.ts:417, enforced at
 * src/core/automation.ts:420). The other rules have no cap in the code: the `'stop-wakes': 4` at src/core/automation.ts:100 is a
 * priority rank, not a cap, so those rules are not checked. `nudgeCount` (src/core/work.ts:367) counts nudges since the owner's last message
 * in the thread, and the row log holds no thread messages, so an overrun here is a lead to check in T3, not proof the cap failed.
 */
const AUTOMATION_SENT_CAPS: Readonly<Record<string, number>> = { nudge: DEFAULT_BUDGETS.nudgeCap }

type FindingKind = 'round-trip' | 'done-exit' | 'repeated-failure' | 'cap-overrun'
const KIND_ORDER: readonly FindingKind[] = ['round-trip', 'done-exit', 'repeated-failure', 'cap-overrun']

interface Finding {
  kind: FindingKind
  subject: string
  count: number
  first: string
  last: string
  detail: string
}

interface LogRow {
  id: number
  subject: string
  at: string
  kind: string
  layer: string
  entry_json: string
}

type Json = Record<string, unknown>

function parse(raw: string): Json | null {
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null
  } catch {
    return null
  }
}

const labelOf = (row: unknown): string | null => {
  const label = typeof row === 'object' && row !== null ? (row as Json).label : undefined
  return typeof label === 'string' ? (label.endsWith(UNREADABLE_SUFFIX) ? label.slice(0, -UNREADABLE_SUFFIX.length) : label) : null
}
const sectionOf = (row: unknown): string | null => {
  const section = typeof row === 'object' && row !== null ? (row as Json).section : undefined
  return typeof section === 'string' ? section : null
}
/** A label can hold a pasted question with newlines; the text report keeps one finding on one line, cut at 200 characters. */
const oneLine = (value: string): string => {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > 200 ? `${flat.slice(0, 199)}...` : flat
}
const text = (value: unknown): string => (typeof value === 'string' && value !== '' ? value : '(no text)')

function bySubject(rows: readonly LogRow[]): Map<string, LogRow[]> {
  const map = new Map<string, LogRow[]>()
  for (const row of rows) map.set(row.subject, [...(map.get(row.subject) ?? []), row])
  return map
}

const byTime = (a: LogRow, b: LogRow): number => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id - b.id)

function roundTrips(rows: readonly LogRow[]): Finding[] {
  const found: Finding[] = []
  const core = rows.filter((r) => r.kind === 'transition' && r.layer === 'core')
  for (const [subject, entries] of bySubject(core)) {
    // The real label sequence: one point per entry that changed the label once the suffix is stripped.
    const seq: Array<{ label: string; at: string }> = []
    for (const row of [...entries].sort(byTime)) {
      const entry = parse(row.entry_json)
      if (entry === null) continue
      const after = labelOf(entry.after)
      if (after === null) continue
      if (seq.length === 0) {
        const before = labelOf(entry.before)
        if (before !== null && before !== after) seq.push({ label: before, at: row.at })
      }
      if (seq.length === 0 || seq[seq.length - 1]!.label !== after) seq.push({ label: after, at: row.at })
    }
    const trips: Array<{ detail: string; first: string; last: string }> = []
    for (let i = 0; i + 2 < seq.length; i++) {
      const [a, b, c] = [seq[i]!, seq[i + 1]!, seq[i + 2]!]
      if (a.label === c.label && Date.parse(c.at) - Date.parse(b.at) <= ROUND_TRIP_WINDOW_MS) trips.push({ detail: `${a.label} -> ${b.label} -> ${c.label}`, first: a.at, last: c.at })
    }
    if (trips.length === 0) continue
    found.push({ kind: 'round-trip', subject, count: trips.length, first: trips[0]!.first, last: trips[trips.length - 1]!.last, detail: [...new Set(trips.map((t) => t.detail))].join('; ') })
  }
  return found
}

function doneExits(rows: readonly LogRow[]): Finding[] {
  const found: Finding[] = []
  const core = rows.filter((r) => r.kind === 'transition' && r.layer === 'core')
  for (const [subject, entries] of bySubject(core)) {
    const exits = [...entries].sort(byTime).flatMap((row) => {
      const entry = parse(row.entry_json)
      const before = entry === null ? null : sectionOf(entry.before)
      const after = entry === null ? null : sectionOf(entry.after)
      return before === 'done' && after !== null && after !== 'done' ? [{ at: row.at, to: after }] : []
    })
    if (exits.length === 0) continue
    found.push({ kind: 'done-exit', subject, count: exits.length, first: exits[0]!.at, last: exits[exits.length - 1]!.at, detail: `done -> ${[...new Set(exits.map((e) => e.to))].join(', ')}` })
  }
  return found
}

function repeatedFailures(rows: readonly LogRow[]): Finding[] {
  const groups = new Map<string, { subject: string; name: string; why: string; ats: string[] }>()
  for (const row of [...rows].sort(byTime)) {
    if (row.kind !== 'attempt' || (row.layer !== 'action' && row.layer !== 'automation')) continue
    const entry = parse(row.entry_json)
    if (entry === null || entry.outcome !== 'failed') continue
    const name = text(row.layer === 'action' ? entry.op : entry.rule)
    const why = text(row.layer === 'action' ? (entry.error ?? entry.reason) : entry.detail)
    const key = [row.subject, row.layer, name, why].join('\u0000')
    const group = groups.get(key) ?? { subject: row.subject, name: `${row.layer} ${name}`, why, ats: [] }
    group.ats.push(row.at)
    groups.set(key, group)
  }
  return [...groups.values()]
    .filter((g) => g.ats.length >= REPEATED_FAILURE_MIN)
    .map((g) => ({ kind: 'repeated-failure' as const, subject: g.subject, count: g.ats.length, first: g.ats[0]!, last: g.ats[g.ats.length - 1]!, detail: `${g.name} failed: ${g.why}` }))
}

function capOverruns(rows: readonly LogRow[]): Finding[] {
  const groups = new Map<string, { subject: string; rule: string; ats: string[] }>()
  for (const row of [...rows].sort(byTime)) {
    if (row.kind !== 'attempt' || row.layer !== 'automation') continue
    const entry = parse(row.entry_json)
    if (entry === null || entry.outcome !== 'sent' || typeof entry.rule !== 'string' || !(entry.rule in AUTOMATION_SENT_CAPS)) continue
    const key = `${row.subject}\u0000${entry.rule}`
    const group = groups.get(key) ?? { subject: row.subject, rule: entry.rule, ats: [] }
    group.ats.push(row.at)
    groups.set(key, group)
  }
  return [...groups.values()]
    .filter((g) => g.ats.length > AUTOMATION_SENT_CAPS[g.rule]!)
    .map((g) => ({ kind: 'cap-overrun' as const, subject: g.subject, count: g.ats.length, first: g.ats[0]!, last: g.ats[g.ats.length - 1]!, detail: `${g.rule} sent ${g.ats.length} times, cap ${AUTOMATION_SENT_CAPS[g.rule]} per message from ${ownerName()}; check the thread for messages between` }))
}

/** Every finding in `rows`, grouped by kind (the order of `KIND_ORDER`), then by subject. */
function auditRows(rows: readonly LogRow[]): Finding[] {
  const all = [...roundTrips(rows), ...doneExits(rows), ...repeatedFailures(rows), ...capOverruns(rows)]
  return all.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.subject.localeCompare(b.subject))
}

interface Parsed {
  since: string | null
  db: string
  json: boolean
}

function parseArgs(args: readonly string[]): Parsed | null {
  const parsed: Parsed = { since: null, db: defaultLedgerPath(), json: false }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--json') parsed.json = true
    else if (arg === '--since' || arg === '--db') {
      const value = args[++i]
      if (value === undefined || value === '') return null
      if (arg === '--db') parsed.db = value
      else if (Number.isNaN(Date.parse(value))) return null
      else parsed.since = value
    } else return null
  }
  return parsed
}

/** Returns the exit code: 0 printed (findings or none), 1 the DB could not be read, 2 bad arguments. */
export async function rowLogMain(args: string[], io: RowLogIo): Promise<number> {
  const [sub, ...rest] = args
  const parsed = sub === 'audit' ? parseArgs(rest) : null
  if (parsed === null) {
    io.err(USAGE)
    return 2
  }
  let rows: LogRow[]
  try {
    const found = await readRowLog(parsed.db, parsed.since === null ? {} : { since: parsed.since }, io)
    rows = found.map(({ subject, entry }, index) => ({ id: index + 1, subject, at: entry.at, kind: entry.kind, layer: entry.layer, entry_json: JSON.stringify(entry.entry) }))
  } catch (err) {
    io.err(`row-log audit: cannot read the row log of ${parsed.db}: ${errorMessage(err)}`)
    return 1
  }
  const findings = auditRows(rows)
  if (parsed.json) {
    io.out(JSON.stringify({ db: parsed.db, since: parsed.since, findings }))
    return 0
  }
  for (const kind of KIND_ORDER) {
    const ofKind = findings.filter((f) => f.kind === kind)
    io.out(`${kind} (${ofKind.length})`)
    for (const f of ofKind) io.out(`  ${f.subject} x${f.count} first ${f.first} last ${f.last}: ${oneLine(f.detail)}`)
  }
  return 0
}
