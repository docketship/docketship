// #1078: the contract test records every T3Client call as a fixture the shared FakeT3 serves. The recorder wraps a
// client, writes one entry per (method, input) with the last output, and normalizes volatile values (uuids, dates,
// temp paths) so two runs of the same scenario produce the same file — the nightly diff then only fires on a real
// protocol change.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { T3Client } from '../../../src/t3/client.js'

/** Where a fixture temp path points: the replay substitutes it with its own project root. */
const TMP_MARK = '<tmp>'
/** #2208: docketship's own checkout root, which a launch text names in `src/cli.js` and the pinned node's path. */
const REPO_MARK = '<repo>'
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '')
/** #2208: the `/goal` brief a launch sends; it changes with every edit of `src/templates/`, which is no protocol change. */
const BRIEF_MARK = '<brief>'
/** #1098: T3's global event counter answered by `deleteThread` and its siblings; its value depends on background events. */
const SEQ_MARK = '<n>'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// #1098: a uuid inside a longer string, as in a `dk.<base64 story>.<uuid>` thread id, is just as volatile.
const EMBEDDED_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/

interface T3FixtureCall {
  method: string
  input: unknown
  output: unknown
}
export interface T3Fixtures {
  t3code: string
  calls: T3FixtureCall[]
}

/** Replaces every uuid, ISO date, temp-dir path and docketship checkout path with a marker, so two runs of one scenario write the same file. */
function normalizeValue(value: unknown, tmpRoot?: string): unknown {
  if (typeof value === 'string') {
    let out = value
    if (tmpRoot !== undefined && out.startsWith(tmpRoot)) out = TMP_MARK
    else if (out.startsWith(tmpdir())) out = TMP_MARK
    if (UUID_RE.test(out)) return '<uuid>'
    if (ISO_RE.test(out)) return '<date>'
    return out.replace(EMBEDDED_UUID_RE, '<uuid>').replaceAll(REPO_ROOT, REPO_MARK)
  }
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item, tmpRoot))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, key === 'sequence' && typeof item === 'number' ? SEQ_MARK : key === 'text' && typeof item === 'string' && item.startsWith('/goal ') ? BRIEF_MARK : normalizeValue(item, tmpRoot)]))
  }
  return value
}

/** Substitutes the recorded markers back with the replay's own values. */
export function denormalizeValue(value: unknown, tmpRoot: string): unknown {
  if (value === TMP_MARK) return tmpRoot
  if (value === '<uuid>') return crypto.randomUUID()
  if (value === '<date>') return new Date().toISOString()
  if (value === SEQ_MARK) return 1
  if (typeof value === 'string' && value.includes('<uuid>')) return value.replaceAll('<uuid>', () => crypto.randomUUID())
  if (Array.isArray(value)) return value.map((item) => denormalizeValue(item, tmpRoot))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, denormalizeValue(item, tmpRoot)]))
  }
  return value
}

/**
 * Wraps a T3Client and appends one `{ method, input, output }` entry per call, keeping the last output for a repeated
 * (method, input) pair. `flush()` writes the normalized file; the workflow diffs it against the committed fixture.
 */
export function recordT3(inner: T3Client, path: string, tmpRoot?: string): T3Client & { flush(): Promise<void> } {
  const calls = new Map<string, T3FixtureCall>()
  const recorded = new Map<keyof T3Client, unknown>()
  for (const key of Object.keys(inner) as (keyof T3Client)[]) {
    const value = inner[key]
    if (typeof value !== 'function') continue
    recorded.set(key, async (...args: unknown[]) => {
      const output = await (value as (...a: unknown[]) => unknown).apply(inner, args)
      calls.set(`${String(key)}:${JSON.stringify(normalizeValue(args[0], tmpRoot)) ?? ''}`, {
        method: String(key),
        input: normalizeValue(args[0], tmpRoot),
        output: normalizeValue(output, tmpRoot),
      })
      return output
    })
  }
  return {
    ...inner,
    ...Object.fromEntries(recorded),
    async flush() {
      mkdirSync(dirname(path), { recursive: true })
      const fixtures: T3Fixtures = { t3code: process.env.T3_CONTRACT_T3CODE_COMMIT ?? 'unknown', calls: [...calls.values()] }
      writeFileSync(path, `${JSON.stringify(fixtures, null, 2)}\n`)
    },
  } as T3Client & { flush(): Promise<void> }
}

/** Reads the committed fixture file the nightly run records and the shared FakeT3 serves. */
export function loadFixtures(): T3Fixtures {
  return JSON.parse(readFileSync(new URL('../../../tests/fixtures/t3-contract/responses.json', import.meta.url), 'utf8')) as T3Fixtures
}

/** A fixture file that has been read from disk once more, for tests that write their own. */
export function normalizeFixture(raw: unknown): T3Fixtures {
  return raw as T3Fixtures
}
