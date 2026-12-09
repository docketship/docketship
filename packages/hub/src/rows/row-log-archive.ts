// STL-4: the row log's daily archive. The shared store trims each subject to `ROW_LOG_CAP` entries per layer and its write queue drops entries when it is full, so the store can lose
// a row's history. The archive appends every entry the log writes, as one JSON line, to `<UTC day of at>.jsonl` in a directory on the host's disk, and nothing trims or rewrites it.
// The journal archive (`journal.ts`) differs: it rewrites a finished day from its capped stream, so it can only hold what the stream still had.
import { appendFile, mkdir, open, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

const ArchivedEntrySchema = z.object({
  at: z.string().refine((at) => Number.isFinite(Date.parse(at))),
  subject: z.string(),
  // STL-6: `ci` holds one `check` entry per completed check run. The archive alone holds them; the shared store's row log has no `ci` layer.
  layer: z.enum(['core', 'action', 'automation', 'ci']),
  kind: z.enum(['transition', 'attempt', 'check']),
  /** The host that wrote the entry, as the row log's `host` names it. */
  host: z.string(),
  entry: z.record(z.string(), z.unknown()),
})

/** One archive line: a row log entry with the subject it belongs to and the host that wrote it. */
export type ArchivedEntry = z.infer<typeof ArchivedEntrySchema>

/** `since` is inclusive and `until` exclusive (ISO times, both optional); `subject` matches a log subject exactly. */
export interface RowLogArchiveRange {
  since?: string
  until?: string
  subject?: string
}

export interface RowLogArchive {
  /** Appends one line to the file of the UTC day of `line.at`. Rejects when the line cannot be written; appends do not overlap, so lines never interleave. */
  append(line: ArchivedEntry): Promise<void>
  /** The entries of the day files `range` can reach that match it, oldest first by `at`. */
  read(range?: RowLogArchiveRange): Promise<ArchivedEntry[]>
}

const DAY = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/
const DAY_FILE = /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\.jsonl$/

const isMissing = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'ENOENT'

/** The UTC day (`YYYY-MM-DD`) of an ISO time; throws for a string that is not a time. */
function dayOf(at: string): string {
  const time = Date.parse(at)
  const day = Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : ''
  if (!DAY.test(day)) throw new Error(`row log archive: "${at}" is not a time, so its entry has no day file`)
  return day
}

/** Epoch milliseconds of a range bound; throws for a bound that is not a time, since a filter on NaN would drop every entry without saying so. */
function boundOf(name: string, value: string | undefined): number | null {
  if (value === undefined) return null
  const time = Date.parse(value)
  if (!Number.isFinite(time)) throw new Error(`row log archive: ${name} "${value}" is not a time`)
  return time
}

function parseLine(text: string): ArchivedEntry | null {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return null
  }
  const parsed = ArchivedEntrySchema.safeParse(json)
  return parsed.success ? parsed.data : null
}

/**
 * The entries of `dir`'s day files that `range` reaches, oldest first by `at` (entries with one `at` keep the order they were written in). A line that is not an archived entry (a half-written
 * last line after a crash, say) is skipped, and each file with such lines warns once with their count. A missing directory reads as no entries.
 */
export async function readRowLogArchive(dir: string, range: RowLogArchiveRange = {}, warn: (message: string) => void = () => undefined): Promise<ArchivedEntry[]> {
  const since = boundOf('since', range.since)
  const until = boundOf('until', range.until)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  // A file holds one UTC day, so a day outside [day of since, day of until] cannot hold an entry in range.
  const firstDay = since === null ? null : new Date(since).toISOString().slice(0, 10)
  const lastDay = until === null ? null : new Date(until).toISOString().slice(0, 10)
  const days = names.flatMap((name) => DAY_FILE.exec(name)?.[1] ?? []).filter((day) => (firstDay === null || day >= firstDay) && (lastDay === null || day <= lastDay)).sort()
  const found: Array<{ time: number; entry: ArchivedEntry }> = []
  for (const day of days) {
    let text: string
    try {
      text = await readFile(join(dir, `${day}.jsonl`), 'utf8')
    } catch (error) {
      if (isMissing(error)) continue
      throw error
    }
    let skipped = 0
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      const entry = parseLine(line)
      if (entry === null) {
        skipped += 1
        continue
      }
      const time = Date.parse(entry.at)
      if ((since === null || time >= since) && (until === null || time < until) && (range.subject === undefined || entry.subject === range.subject)) found.push({ time, entry })
    }
    if (skipped > 0) warn(`row log archive: ${day}.jsonl: ${skipped} ${skipped === 1 ? 'line is' : 'lines are'} not an archived entry and ${skipped === 1 ? 'was' : 'were'} skipped`)
  }
  return found.sort((a, b) => a.time - b.time).map(({ entry }) => entry)
}

/** True when the file is missing, empty, or its last byte is a newline. */
async function endsInNewline(path: string): Promise<boolean> {
  let handle
  try {
    handle = await open(path, 'r')
  } catch (error) {
    if (isMissing(error)) return true
    throw error
  }
  try {
    const { size } = await handle.stat()
    if (size === 0) return true
    const { buffer } = await handle.read(Buffer.alloc(1), 0, 1, size - 1)
    return buffer[0] === 0x0a
  } finally {
    await handle.close()
  }
}

/** The archive on `dir`'s disk: the directory is made with its parents on the first append. `warn` receives the reader's skipped-line warnings. */
export function createNodeRowLogArchive(dir: string, warn: (message: string) => void): RowLogArchive {
  let made: Promise<void> | null = null
  // Days whose file this archive has seen end in a newline, so it checks each day once.
  const checked = new Set<string>()
  // Every append runs after the one before it, so two lines never interleave in a file.
  let chain: Promise<void> = Promise.resolve()
  const ensureDir = (): Promise<void> => {
    made ??= mkdir(dir, { recursive: true }).then(
      () => undefined,
      (error: unknown) => {
        // A directory that could not be made is tried again on the next append.
        made = null
        throw error
      },
    )
    return made
  }
  const write = async (day: string, text: string): Promise<void> => {
    await ensureDir()
    const path = join(dir, `${day}.jsonl`)
    // A crash can leave a day file ending in half a line. The next entry then starts a new line, so it is not glued to the half line and lost with it.
    const lead = checked.has(day) || (await endsInNewline(path)) ? '' : '\n'
    await appendFile(path, `${lead}${text}`)
    checked.add(day)
  }
  return {
    // The line is serialized when `append` is called, so a caller that changes its entry afterward does not change what is written.
    async append(line) {
      const day = dayOf(line.at)
      const text = `${JSON.stringify(line)}\n`
      const run = chain.then(() => write(day, text))
      chain = run.catch(() => undefined)
      return run
    },
    read: (range) => readRowLogArchive(dir, range, warn),
  }
}
