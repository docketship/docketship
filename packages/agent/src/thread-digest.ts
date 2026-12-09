// docketship#4221 (reqts/lessons.md § Curator, step 1): the digest of a settled thread, built on the agent that holds its transcript. A script extracts and the hub's model reads the short result (principle 1):
// the user messages after the first (the corrections), each failed tool call with its first error line, and each `docketship:` question or answer line, capped at 6 KB. No model is called here, and nothing but the digest string leaves the machine.
import { defaultT3DbPath, queryThreadTranscript, withT3Db, type TranscriptRow } from '../../../src/t3/db.js'

/** The most UTF-8 bytes a digest holds. */
export const DIGEST_CAP_BYTES = 6 * 1024
/** The most characters one digest line keeps from a user message, an error line or a `docketship:` line. */
const USER_CHARS = 600
const ERROR_CHARS = 300
const MARKER_CHARS = 600
/** A `docketship:` line: the marker followed by a word character (`<!-- docketship:questions ...`, `docketship:status`, `docketship:answer ...`). */
const MARKER_RE = /docketship:\w/

/** One entry of a thread's transcript, oldest first. A tool entry is any tool call; only a failed one reaches the digest. */
export type TranscriptEntry =
  | { kind: 'message'; role: 'user' | 'assistant'; text: string }
  | { kind: 'tool'; name: string; failed: boolean; output: string }

/** `text` cut to `max` characters (whole code points), with an ellipsis when it was cut. */
function clip(text: string, max: number): string {
  const points = Array.from(text)
  return points.length <= max ? text : `${points.slice(0, max).join('')}…`
}

/** The first non-blank line of a tool's output, trimmed; `(no output)` for none. */
function firstErrorLine(output: string): string {
  const line = output.split('\n').map((l) => l.trim()).find((l) => l !== '')
  return line === undefined ? '(no output)' : clip(line, ERROR_CHARS)
}

/**
 * The digest of `entries`: the lines in transcript order, whole lines only, at most `DIGEST_CAP_BYTES` of UTF-8. The first user message is the brief and is skipped, both as a correction and as a source of
 * `docketship:` lines. A transcript with nothing to learn from returns an empty string, and the hub then makes no model call.
 */
export function buildThreadDigest(entries: readonly TranscriptEntry[]): string {
  const lines: string[] = []
  let briefSkipped = false
  for (const entry of entries) {
    if (entry.kind === 'tool') {
      if (entry.failed) lines.push(`tool failed: ${entry.name}: ${firstErrorLine(entry.output)}`)
      continue
    }
    if (entry.role === 'user' && !briefSkipped) {
      briefSkipped = true
      continue
    }
    const oneLine = entry.text.replace(/\s+/g, ' ').trim()
    if (entry.role === 'user' && oneLine !== '') lines.push(`user: ${clip(oneLine, USER_CHARS)}`)
    for (const line of entry.text.split('\n')) if (MARKER_RE.test(line)) lines.push(`docketship: ${clip(line.trim(), MARKER_CHARS)}`)
  }
  const kept: string[] = []
  let bytes = 0
  for (const line of lines) {
    const next = bytes + Buffer.byteLength(line, 'utf8') + (kept.length === 0 ? 0 : 1)
    if (next > DIGEST_CAP_BYTES) break
    kept.push(line)
    bytes = next
  }
  return kept.join('\n')
}

const TOOL_NAMES: Readonly<Record<string, string>> = { command_execution: 'Bash', file_change: 'Edit' }

/** The transcript entries of `rows` (T3's `queryThreadTranscript`): a message by its role, a failed item as a failed tool call named for its tool. */
function entriesOf(rows: readonly TranscriptRow[]): TranscriptEntry[] {
  return rows.map((row): TranscriptEntry =>
    row.kind === 'user' || row.kind === 'assistant'
      ? { kind: 'message', role: row.kind, text: row.text ?? '' }
      : { kind: 'tool', name: TOOL_NAMES[row.kind] ?? row.name ?? 'tool', failed: true, output: row.text ?? '' })
}

/** The digest of `threadId`, read from T3's database at `dbPath` (default: this machine's). A thread T3 does not hold, or has no transcript for, gives an empty string. */
export function readThreadDigest(dbPath: string = defaultT3DbPath(), threadId: string): string {
  return buildThreadDigest(entriesOf(withT3Db(dbPath, (db) => queryThreadTranscript(db, threadId))))
}
