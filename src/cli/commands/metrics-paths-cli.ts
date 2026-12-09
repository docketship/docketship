// STL-5: `docketship metrics paths` reads the row log's daily archive (STL-4, `<stateDir>/row-log-archive`) and reports the paths stories take through the state machine, how often they loop, and how long they sit
// in each state. The numbers come from `computePathMetrics` (packages/core/src/story-metrics.ts); this file reads the archive, builds the points and prints. It writes nothing and calls no hub or GitHub.
// STL-6: it also reports thread hours and CI minutes per state. Hours come from the budget's run events in the hub journal's day files (`<stateDir>/hub-journal`), minutes from the archive's `ci` check entries; the attribution
// is `computeAttribution` (packages/core/src/story-compute.ts).
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { parseCommandArgs } from '../args.js'
import { loadConfig } from '../../config/config.js'
import { errorMessage } from '../../util/errors.js'
import { readRowLogArchive, type ArchivedEntry, type RowLogArchiveRange } from '../../../packages/hub/src/rows/row-log-archive.js'
import { computePathMetrics, kindOfSubject, type PathMetrics, type PathPoint, type PathStat, type StateStat } from '../../../packages/core/src/story-metrics.js'
import { computeAttribution, normalizedStory, pairRuns, type AttributionResult, type CheckRun, type RunEvent } from '../../../packages/core/src/story-compute.js'
import { ports } from '../../ports/index.js'
import { readJournalRunEvents, parseRunEventLines } from '../../../packages/hub/src/journal-runs.js'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'

export interface MetricsIo {
  out(text: string): void
  err(text: string): void
}

export interface MetricsDeps extends HubTargetSource {
  /** Reads the hub's journal for today's run events. Absent: today's run events are not read. The real caller passes the ports' `fetch`. */
  fetch?: typeof fetch
  /** The clock `--until`-less reads take the day from. Default: the ports' clock. */
  now?(): Date
}

const HUB_TIMEOUT_MS = 30_000
const DAY_MS = 24 * 60 * 60 * 1000

const USAGE = 'usage: docketship metrics paths [--since <iso date>] [--until <iso date>] [--repo <owner/repo>] [--kind story|epic] [--top <n>] [--archive <dir>] [--journal <dir>] [--json] [--config <path>]'
const DEFAULT_TOP = 10
const MAX_NAMED_SUBJECTS = 20

type Kind = 'story' | 'epic'

/** A log subject that is a story or an epic: `owner/repo#N`. A PR's subject (`pr:owner/repo#N`) does not match. */
const SUBJECT = /^([^/\s:#]+\/[^/\s#]+)#\d+$/

/** The parts of a core transition entry the report reads. `before` is null on the log's first look at a row, and an entry written before the log carried states has no state name to read. */
const TransitionSchema = z.object({
  before: z.object({ state: z.string() }).nullable().catch(null),
  after: z.object({ state: z.string(), rowKind: z.enum(['story', 'epic']).optional().catch(undefined) }),
  window: z.object({ since: z.string().nullable(), until: z.string() }).optional().catch(undefined),
})

/** STL-13: the row kind alone, read from any core transition entry of a subject, whether or not the entry has a state name. */
const RecordedKindSchema = z.object({ after: z.object({ rowKind: z.enum(['story', 'epic']) }) })

/** A check entry's subject: the PR the check ran for (`pr:owner/repo#N`), or `repo:owner/repo` when the delivery named no PR. */
const CHECK_SUBJECT = /^(?:pr:([^/\s:#]+\/[^/\s#]+)#\d+|repo:([^/\s:#]+\/[^/\s#]+))$/

/** The parts of a `ci` check entry the report reads. `closes` are the stories (`owner/repo#N`) the check's PR closed when the hub wrote the entry. */
const CheckEntrySchema = z.object({
  durationMs: z.number().finite().min(0),
  name: z.string().optional().catch(undefined),
  deliveryId: z.string().optional().catch(undefined),
  closes: z.array(z.string()).catch([]),
})

interface ArchivedCheck extends CheckRun {
  repo: string
}

/** The completed checks of the `ci` entries, one for each delivery id, and how many entries repeated a delivery or could not be read. */
function checksOf(entries: readonly ArchivedEntry[]): { checks: ArchivedCheck[]; duplicates: number; skipped: number } {
  const seen = new Set<string>()
  const checks: ArchivedCheck[] = []
  let duplicates = 0
  let skipped = 0
  for (const entry of entries) {
    if (entry.layer !== 'ci' || entry.kind !== 'check') continue
    const subject = CHECK_SUBJECT.exec(entry.subject)
    const repo = subject?.[1] ?? subject?.[2]
    const parsed = CheckEntrySchema.safeParse(entry.entry)
    if (repo === undefined || !parsed.success) {
      skipped += 1
      continue
    }
    const key = parsed.data.deliveryId ?? [entry.subject, entry.at, parsed.data.name ?? ''].join('\u0000')
    if (seen.has(key)) {
      duplicates += 1
      continue
    }
    seen.add(key)
    checks.push({ at: entry.at, durationMs: parsed.data.durationMs, stories: parsed.data.closes, repo })
  }
  return { checks, duplicates, skipped }
}

function windowMsOf(window: { since: string | null; until: string } | undefined): number | null {
  if (window === undefined || window.since === null) return null
  const ms = Date.parse(window.until) - Date.parse(window.since)
  return Number.isFinite(ms) && ms >= 0 ? ms : null
}

/** The points of the core transition entries of stories and epics, and how many such entries had no state name. */
function pointsOf(entries: readonly ArchivedEntry[]): { points: Array<PathPoint & { repo: string }>; skipped: number } {
  const points: Array<PathPoint & { repo: string }> = []
  let skipped = 0
  for (const entry of entries) {
    const repo = SUBJECT.exec(entry.subject)?.[1]
    if (entry.layer !== 'core' || entry.kind !== 'transition' || repo === undefined) continue
    const parsed = TransitionSchema.safeParse(entry.entry)
    if (!parsed.success) {
      skipped += 1
      continue
    }
    const point = { subject: entry.subject, repo, at: entry.at, from: parsed.data.before?.state ?? null, to: parsed.data.after.state, windowMs: windowMsOf(parsed.data.window) }
    points.push(parsed.data.after.rowKind === undefined ? point : { ...point, rowKind: parsed.data.after.rowKind })
  }
  return { points, skipped }
}

/** STL-13: the row kinds each story or epic subject's core transition entries record, in `entries` whatever their state names or time. */
function recordedKindsOf(entries: readonly ArchivedEntry[]): Map<string, Set<Kind>> {
  const kinds = new Map<string, Set<Kind>>()
  for (const entry of entries) {
    if (entry.layer !== 'core' || entry.kind !== 'transition' || !SUBJECT.test(entry.subject)) continue
    const parsed = RecordedKindSchema.safeParse(entry.entry)
    if (!parsed.success) continue
    const held = kinds.get(entry.subject) ?? new Set<Kind>()
    held.add(parsed.data.after.rowKind)
    kinds.set(entry.subject, held)
  }
  return kinds
}

interface Options {
  since: string | undefined
  until: string | undefined
  repo: string | undefined
  kind: Kind
  top: number
  archive: string | undefined
  journal: string | undefined
  json: boolean
  configPath: string
}

/** A state's stats with the thread hours and CI minutes attributed to it; null is unknown (no journal run events, or no check entries). */
interface StateReport extends StateStat {
  threadHours: number | null
  ciMinutes: number | null
}

/** A path's stats with the mean thread hours and CI minutes of the stories that completed it. */
interface PathReport extends PathStat {
  meanThreadHours: number | null
  meanCiMinutes: number | null
}

interface Report extends Omit<PathMetrics, 'states' | 'paths'> {
  states: StateReport[]
  paths: PathReport[]
  /** Thread hours and attributed CI minutes over the stories in the report. */
  totals: AttributionResult['totals']
  /** CI minutes in no state, with the reason: a check that names no story, or a story the report shows no state for at the check's completion time. */
  unattributed: AttributionResult['unattributed']
  /** The journal the hours came from: its directory (null when none was named), the runs paired, the runs with a start and no end (they count no hours), and the run ends with no start. */
  journal: { dir: string | null; runs: number; openRuns: number; endsWithoutStart: number }
  /** The completed checks read from the archive range, the repeated deliveries ignored, and the `ci` entries that could not be read. */
  ci: { checks: number; duplicates: number; skipped: number }
  /** STL-13: the hub whose journal gave today's run events (null when none was read), the run events it answered, and why it was not read. Today's run events are in the hub, not in a day file. */
  live: { hub: string | null; events: number; error: string | null }
  archive: string
  kind: Kind
  since: string | null
  until: string | null
  repo: string | null
  top: number
  /** Core transition entries of stories and epics with no state name; they are in no count. */
  skipped: number
  /** Subjects with no kind: their entries record both kinds, or none records one and their states fit neither a story nor an epic. They are in no count. */
  unclassified: number
  /** Subjects in the report whose entries record no row kind (written before STL-5), so their kind was read from their state names. */
  kindFromStateNames: number
  /** STL-13: those subjects, as `owner/repo#N`. No entry of theirs in the whole archive records a kind, so the story or epic reading of each is a guess. */
  kindFromStateNamesSubjects: string[]
}

function parseOptions(args: string[], io: MetricsIo): Options | null {
  const parsed = parseCommandArgs(
    args,
    { options: { since: { type: 'string' }, until: { type: 'string' }, repo: { type: 'string' }, kind: { type: 'string' }, top: { type: 'string' }, archive: { type: 'string' }, journal: { type: 'string' }, json: { type: 'boolean' } }, allowPositionals: true },
    io,
    USAGE,
  )
  if (parsed === undefined) return null
  const { values, positionals, configPath } = parsed
  const fail = (message: string): null => {
    io.err(`${message}\n${USAGE}`)
    return null
  }
  if (positionals.length !== 1 || positionals[0] !== 'paths') return fail(positionals.length === 0 ? 'metrics: name a report (paths)' : `metrics: unknown report "${positionals.join(' ')}"`)
  if (values.since !== undefined && Number.isNaN(Date.parse(values.since))) return fail(`--since "${values.since}" is not a date`)
  if (values.until !== undefined && Number.isNaN(Date.parse(values.until))) return fail(`--until "${values.until}" is not a date`)
  if (values.repo !== undefined && !/^[^/\s#]+\/[^/\s#]+$/.test(values.repo)) return fail(`--repo "${values.repo}" is not owner/repo`)
  const kind = values.kind ?? 'story'
  if (kind !== 'story' && kind !== 'epic') return fail(`--kind "${kind}" is not story or epic`)
  const top = values.top === undefined ? DEFAULT_TOP : /^[1-9]\d*$/.test(values.top) ? Number(values.top) : null
  if (top === null) return fail(`--top "${values.top}" is not a positive whole number`)
  return { since: values.since, until: values.until, repo: values.repo, kind, top, archive: values.archive, journal: values.journal, json: values.json === true, configPath }
}

/** 90 seconds read `2m`, 90 minutes `1h 30m`, 30 hours `1d 6h`; null reads `-`. */
function duration(ms: number | null): string {
  if (ms === null) return '-'
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`
}

/** Rows as aligned lines: the columns in `left` are left-aligned, the rest right-aligned, and the last column is not padded. */
function table(rows: readonly string[][], left: readonly number[]): string[] {
  const widths = (rows[0] ?? []).map((_, column) => Math.max(...rows.map((row) => (row[column] ?? '').length)))
  return rows.map((row) => row.map((cell, column) => (left.includes(column) ? cell.padEnd(widths[column] ?? 0) : cell.padStart(widths[column] ?? 0))).join('  ').trimEnd())
}

const hoursText = (hours: number | null): string => (hours === null ? '-' : hours.toFixed(2))
const minutesText = (minutes: number | null): string => (minutes === null ? '-' : minutes.toFixed(1))
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`

/** The unattributed CI minutes on one line, with how many checks had no story and how many named a story the report shows no state for. */
function unattributedText(u: Report['unattributed']): string {
  if (u.ciMinutes === null) return 'Unattributed CI minutes: -'
  const reasons = [
    u.noStory.checks === 0 ? null : `${u.noStory.checks} ${u.noStory.checks === 1 ? 'names' : 'name'} no story`,
    u.noVisit.checks === 0 ? null : `${u.noVisit.checks} ${u.noVisit.checks === 1 ? 'names' : 'name'} a story with no state at the check's completion time`,
  ].filter((text) => text !== null)
  return `Unattributed CI minutes: ${minutesText(u.ciMinutes)} in ${plural(u.checks, 'check', 'checks')}${reasons.length === 0 ? '' : ` (${reasons.join(', ')})`}`
}

/** Where the thread hours and the CI minutes came from, or why they read `-`. */
function computeNotes(report: Report): string[] {
  const { journal, ci } = report
  const known = journal.runs + journal.openRuns + journal.endsWithoutStart > 0
  const hours = known
    ? `Thread hours: ${plural(journal.runs, 'paired run', 'paired runs')} from ${journal.dir ?? 'the journal'}; ${plural(journal.openRuns, 'open run counts', 'open runs count')} no hours${journal.endsWithoutStart === 0 ? '' : `; ${plural(journal.endsWithoutStart, 'run end has', 'run ends have')} no start in the files read`}. A run's hours go to the states its story was in while the run went, from the story's first state in this range to the newest time the data shows.`
    : `Thread hours: no budget run events read${journal.dir === null ? ' (pass --journal <dir>)' : ` in ${journal.dir}`}; shown as -.`
  const minutes =
    ci.checks > 0
      ? `CI minutes: ${plural(ci.checks, 'completed check', 'completed checks')} from the archive${ci.duplicates === 0 ? '' : `, ${plural(ci.duplicates, 'repeated delivery', 'repeated deliveries')} ignored`}${ci.skipped === 0 ? '' : `, ${plural(ci.skipped, 'entry', 'entries')} not read`}. A check's minutes go to the state its story was in when the check completed; a check that closes several stories is split between them.`
      : 'CI minutes: no check entries in the archive range; shown as -.'
  const why = report.live.error ?? 'no hub is configured'
  const today = report.live.hub !== null && report.live.error === null ? [] : [`Today's run events are not read: ${why}. Set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN, or run where the hub is reachable, to add the hub's journal to the day files.`]
  return [hours, minutes, ...today]
}

function filtersOf(options: Options): string {
  return [options.since === undefined ? null : `since ${options.since}`, options.until === undefined ? null : `until ${options.until}`, options.repo === undefined ? null : `repo ${options.repo}`].filter((text) => text !== null).join(', ')
}

function textReport(report: Report, options: Options): string[] {
  const noun = report.kind === 'story' ? (report.subjects === 1 ? 'story' : 'stories') : report.subjects === 1 ? 'epic' : 'epics'
  const filters = filtersOf(options)
  const lines = [`${report.kind === 'story' ? 'Story' : 'Epic'} paths from ${report.archive}`]
  if (filters !== '') lines.push(`Filters: ${filters}`)
  lines.push(`${report.subjects} ${noun}: ${report.completed} completed, ${report.open} open. ${report.visits} visits${report.sameState > 0 ? `; ${report.sameState} entries kept the state and are not visits` : ''}.`)
  if (report.skipped > 0) lines.push(`${report.skipped} transition entries have no state name and were skipped.`)
  if (report.unclassified > 0) lines.push(`${report.unclassified} ${report.unclassified === 1 ? 'subject has' : 'subjects have'} no kind (the entries record both, or the states fit neither a story nor an epic) and ${report.unclassified === 1 ? 'was' : 'were'} left out.`)

  lines.push('', `Top ${report.paths.length} paths of ${report.pathCount}`)
  lines.push(...table([['count', 'done', 'median', 'p90', 'loops', 'path'], ...report.paths.map((p) => [String(p.subjects), String(p.completed), duration(p.medianMs), duration(p.p90Ms), String(p.loops), p.path.join(' > ')])], [5]))

  lines.push('', 'States')
  lines.push(...table([['state', 'class', 'visits', 'loops', 'finished', 'median', 'p90', 'total'], ...report.states.map((s) => [s.state, s.waitClass ?? 'none', String(s.visits), String(s.loops), String(s.finished), duration(s.medianMs), duration(s.p90Ms), duration(s.totalMs)])], [0, 1]))

  lines.push('', 'Wait classes')
  lines.push(...table([['class', 'visits', 'total', 'share'], ...report.waitClasses.map((c) => [c.waitClass, String(c.visits), duration(c.totalMs), `${(c.share * 100).toFixed(1)}%`])], [0]))

  lines.push('', 'Thread hours and CI minutes per state')
  lines.push(...table([['state', 'thread hours', 'CI minutes'], ...report.states.map((s) => [s.state, hoursText(s.threadHours), minutesText(s.ciMinutes)]), ['total', hoursText(report.totals.threadHours), minutesText(report.totals.ciMinutes)]], [0]))

  lines.push('', 'Mean per completed story, by path')
  lines.push(...table([['done', 'thread hours', 'CI minutes', 'path'], ...report.paths.map((p) => [String(p.completed), hoursText(p.meanThreadHours), minutesText(p.meanCiMinutes), p.path.join(' > ')])], [3]))
  lines.push('', unattributedText(report.unattributed))

  const timing = report.timingError
  lines.push('', timing.n === 0 ? 'Timing error: no state change carries a known window.' : `Timing error: median ${duration(timing.medianMs)}, p90 ${duration(timing.p90Ms)} (${timing.n} state ${timing.n === 1 ? 'change' : 'changes'} with a known window)`)
  lines.push('', 'Paths start at the first state the archive shows for a subject in this range; time before it is not counted. A subject\'s last visit is open and has no dwell.')
  lines.push(...computeNotes(report))
  const named = report.kindFromStateNames
  lines.push(
    named === 0
      ? 'Story or epic is read from the row kind each entry records.'
      : `Story or epic is read from the row kind each entry records, except for ${named} ${named === 1 ? 'subject' : 'subjects'} with no recorded row kind in the whole archive (entries from before STL-5): their kind is read from their state names, so an epic that never reached Proposed or Verify counts as a story. Subjects: ${report.kindFromStateNamesSubjects.slice(0, MAX_NAMED_SUBJECTS).join(', ')}${named > MAX_NAMED_SUBJECTS ? `, and ${named - MAX_NAMED_SUBJECTS} more (see --json)` : ''}.`,
  )
  return lines
}

interface HubRunEvents {
  hub: string | null
  events: RunEvent[]
  error: string | null
}

/** The `budget.run-start` and `budget.run-end` events of the running hub's journal since the start of the previous UTC day (a day file can lag the day's end), by `GET /api/journal?rule=<kind>&format=jsonl`. Never throws. */
async function readHubRunEvents(deps: MetricsDeps): Promise<HubRunEvents> {
  const env = deps.env
  const target = deps.hub ?? (env === undefined ? null : hubTargetOf({ env, ...(deps.envFile === undefined ? {} : { envFile: deps.envFile }) }, () => env))
  if (target === null || deps.fetch === undefined) return { hub: null, events: [], error: null }
  const base = target.url.replace(/\/+$/, '')
  const nowMs = (deps.now?.() ?? new Date(ports().clock.now())).getTime()
  const since = new Date(Math.floor(nowMs / DAY_MS) * DAY_MS - DAY_MS).toISOString()
  const events: RunEvent[] = []
  try {
    for (const kind of ['budget.run-start', 'budget.run-end']) {
      const res = await deps.fetch(`${base}/api/journal?rule=${encodeURIComponent(kind)}&format=jsonl&since=${encodeURIComponent(since)}&limit=10000`, { headers: { authorization: `Bearer ${target.token}` }, signal: AbortSignal.timeout(HUB_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`answered ${res.status}`)
      events.push(...parseRunEventLines(await res.text()))
    }
  } catch (err) {
    return { hub: base, events: [], error: `the hub at ${base} could not be read (${errorMessage(err)})` }
  }
  return { hub: base, events, error: null }
}

/** Returns the exit code: 0 printed (a report, or a line saying there is nothing to report), 1 the archive or config could not be read, 2 bad arguments. */
export async function metricsMain(args: string[], io: MetricsIo, deps: MetricsDeps = {}): Promise<number> {
  const options = parseOptions(args, io)
  if (options === null) return 2
  let archive = options.archive
  // With no --archive the config's state directory names both the archive and the journal; with --archive alone there is no journal to read unless --journal names one.
  let defaultJournal: string | undefined
  if (archive === undefined) {
    try {
      const { stateDir } = loadConfig(options.configPath)
      archive = join(stateDir, 'row-log-archive')
      defaultJournal = join(stateDir, 'hub-journal')
    } catch (err) {
      io.err(`metrics paths: no --archive given and the config at ${options.configPath} cannot be read (${errorMessage(err)}); pass --archive <dir>`)
      return 1
    }
  }
  const range: RowLogArchiveRange = { ...(options.since === undefined ? {} : { since: options.since }), ...(options.until === undefined ? {} : { until: options.until }) }
  let entries: ArchivedEntry[]
  try {
    entries = await readRowLogArchive(archive, range, (message) => io.err(message))
  } catch (err) {
    io.err(`metrics paths: cannot read the row log archive at ${archive}: ${errorMessage(err)}`)
    return 1
  }

  const journalDir = options.journal ?? defaultJournal
  let runEvents: Awaited<ReturnType<typeof readJournalRunEvents>> = []
  if (journalDir !== undefined) {
    try {
      runEvents = await readJournalRunEvents(journalDir, (message) => io.err(message))
    } catch (err) {
      io.err(`metrics paths: cannot read the journal at ${journalDir}: ${errorMessage(err)}`)
      return 1
    }
  }

  // STL-13: today's run events. The hub writes a day file after the UTC day ends, so the day files lack today's events and the running hub's journal service holds them. An unreachable hub leaves them out and the rest prints.
  const live = await readHubRunEvents(deps)
  runEvents = [...runEvents, ...live.events]

  const { points: found, skipped } = pointsOf(entries)
  const inRepo = found.filter((point) => options.repo === undefined || point.repo.toLowerCase() === options.repo.toLowerCase())
  const bySubject = new Map<string, Array<PathPoint & { repo: string }>>()
  for (const point of inRepo) bySubject.set(point.subject, [...(bySubject.get(point.subject) ?? []), point])
  // STL-13: an entry that records the kind may lie outside --since/--until, or have no state name; the subject's kind comes from every entry of the archive, and only a subject none of them places is read from its state names.
  const recordedKinds = recordedKindsOf(range.since === undefined && range.until === undefined ? entries : await readRowLogArchive(archive, {}, () => undefined))
  const kindOf = new Map(
    [...bySubject].map(([subject, subjectPoints]) => {
      const extra = [...(recordedKinds.get(subject) ?? [])].map((rowKind) => ({ to: '', rowKind }))
      return [subject, kindOfSubject([...subjectPoints, ...extra])]
    }),
  )
  const kept = inRepo.filter((point) => kindOf.get(point.subject)?.kind === options.kind)
  const points: PathPoint[] = kept.map(({ repo: _repo, ...point }) => point)

  // Thread hours and CI minutes. A check whose PR closes only stories of another kind or repo is not this report's; a check that closes none, or whose stories this report knows nothing of, is unattributed.
  const inScope = new Set(points.map((point) => normalizedStory(point.subject)))
  const otherKind = new Set(inRepo.map((point) => normalizedStory(point.subject)).filter((story) => !inScope.has(story)))
  const archived = checksOf(entries)
  const checks = archived.checks
    .filter((check) => options.repo === undefined || check.repo.toLowerCase() === options.repo.toLowerCase())
    .flatMap((check): CheckRun[] => {
      if (check.stories.length === 0) return [check]
      const stories = check.stories.filter((story) => !otherKind.has(normalizedStory(story)))
      return stories.length === 0 ? [] : [{ at: check.at, durationMs: check.durationMs, stories }]
    })
  const paired = pairRuns(runEvents)
  const runs = paired.runs
  // The observed range ends at --until, else at the newest time in the transition points, the checks and the paired runs.
  const horizonMs = options.until === undefined ? [...points.map((point) => Date.parse(point.at)), ...checks.map((check) => Date.parse(check.at)), ...runs.map((run) => run.endMs)].reduce((newest, time) => Math.max(newest, time), 0) : Date.parse(options.until)
  const attribution = computeAttribution({ points, runs, checks, horizonMs, runsKnown: runEvents.length > 0, checksKnown: archived.checks.length > 0 })
  const metrics = computePathMetrics(points, { top: options.top })
  const byState = new Map(attribution.states.map((state) => [state.state, state]))
  const byPath = new Map(attribution.paths.map((path) => [path.path.join('\u0000'), path]))
  const byStateNames = [...kindOf].filter(([, result]) => result.kind === options.kind && !result.recorded).map(([subject]) => subject).sort()
  const report: Report = {
    archive,
    kind: options.kind,
    since: options.since ?? null,
    until: options.until ?? null,
    repo: options.repo ?? null,
    top: options.top,
    skipped,
    unclassified: [...kindOf.values()].filter((result) => result.kind === null).length,
    kindFromStateNames: byStateNames.length,
    kindFromStateNamesSubjects: byStateNames,
    ...metrics,
    states: metrics.states.map((state) => ({ ...state, threadHours: byState.get(state.state)?.threadHours ?? null, ciMinutes: byState.get(state.state)?.ciMinutes ?? null })),
    paths: metrics.paths.map((path) => ({ ...path, meanThreadHours: byPath.get(path.path.join('\u0000'))?.meanThreadHours ?? null, meanCiMinutes: byPath.get(path.path.join('\u0000'))?.meanCiMinutes ?? null })),
    totals: attribution.totals,
    unattributed: attribution.unattributed,
    journal: { dir: journalDir ?? null, runs: paired.runs.length, openRuns: paired.open, endsWithoutStart: paired.endsWithoutStart },
    ci: { checks: archived.checks.length, duplicates: archived.duplicates, skipped: archived.skipped },
    live: { hub: live.hub, events: live.events.length, error: live.error },
  }

  if (options.json) {
    io.out(JSON.stringify(report))
    return 0
  }
  if (!existsSync(archive)) {
    io.out(`No row log archive at ${archive}: the directory does not exist.`)
    return 0
  }
  if (points.length === 0) {
    const filters = filtersOf(options)
    io.out(`No ${options.kind} transitions found in ${archive}${filters === '' ? '' : ` (${filters})`}.`)
    return 0
  }
  for (const line of textReport(report, options)) io.out(line)
  return 0
}

/** `docketship metrics paths` as the CLI runs it: today's run events come from the hub the other hub-reading commands use (`DOCKETSHIP_HUB_URL` and token, or `~/.config/docketship/env`). */
export function metricsCommand(args: string[], io: MetricsIo): Promise<number> {
  return metricsMain(args, io, { env: ports().env.all(), fetch: (url, init) => ports().env.fetch(url, init) })
}
