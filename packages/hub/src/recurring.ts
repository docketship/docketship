// docketship#4090 (reqts/policy-guards.md, "Recurring stories"): a repo file's `recurring:` entry gets one `RowDeadlines` key, `recurring:<repo>:<id>`, armed at the entry's next due instant (UTC).
// When it fires, the hub claims `effect:recurring:<repo>:<id>:file:<dueAt>` in the shared store, so two hubs file once. Under the claim it reads the repo's open issues for the label `recurring:<id>`:
// one open issue records `skipped-open-duplicate` and files nothing; none files the story. Each due instant writes one `recurring` record (`key` is the instant, `value` is JSON with `kind` and its detail).
// A create that fails retries 5 minutes on, at most 3 times, then records `skipped` with the error. A hub that was down across several instants files for the newest one only: the older instants get no record.
// There is no global tick: the deadline is the only timer, and it is cancelled when the entry leaves the file or its cron changes.
import type { Params } from '@feathersjs/feathers'
import { z } from 'zod'
import { latestDue, nextDue, type RecurringEntry } from '../../../src/core/recurring.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import type { EffectClaims } from '../../../src/state/effect-claims.ts'
import type { GitHubPort } from '../../../src/ports/index.ts'
import { RECURRING_STORIES_EPIC } from '../../../src/github-writes/story-epics.ts'
import { ensureEpic, fileStory, StoryIncompleteError } from '../../../src/github-writes/story-file.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { RowDeadlines } from './row-deadlines.ts'

const RETRY_MS = 5 * 60_000
/** A failed create is tried again this many times after the first attempt. */
const MAX_RETRIES = 3
const RULE = 'recurring'

/** The issue the hub creates for one due instant. `labels[0]` is `recurring:<id>`. */
export interface RecurringFile {
  title: string
  body: string
  labels: string[]
}

export interface RecurringOptions {
  deadlines: RowDeadlines
  /** The effect claims the github class uses; two hubs over one store file one story per instant. */
  claims: Pick<EffectClaims, 'run'>
  /** The `recurring` records of one subject, from the maintained index. */
  recordsOf: (subject: string) => readonly AutomationRecord[]
  record: (record: AutomationRecord, commandId: string) => Promise<void>
  /** The numbers of the repo's open issues that carry `label`, read from the mirror. */
  openIssues: (repo: string, label: string) => Promise<number[]>
  /** Creates the issue and returns its number; it throws when GitHub refuses. */
  file: (repo: string, input: RecurringFile) => Promise<number>
  now: () => number
  newId: () => string
  warn?: (message: string) => void
}

export interface Recurring {
  /**
   * Makes `entries` the entries of `repo`: arms the deadline of each new entry, re-arms one whose cron changed, leaves an unchanged one alone, and cancels the deadline of each entry the repo's file no longer lists.
   * Call it when the repo file's etag changes and on hub start. An empty list cancels every entry of the repo.
   */
  sync(repo: string, entries: readonly RecurringEntry[]): void
  /** Resolves when every filing a deadline started has finished. */
  settled(): Promise<void>
}

const recurringSubject = (repo: string, id: string): string => `recurring:${repo.toLowerCase()}:${id}`
const recurringLabel = (id: string): string => `recurring:${id}`

export function createRecurring(options: RecurringOptions): Recurring {
  const warn = options.warn ?? (() => undefined)
  /** Per repo (lower case), the cron each armed entry id was armed with. */
  const armed = new Map<string, Map<string, string>>()
  const running = new Set<Promise<void>>()

  const write = (subject: string, dueAt: string, detail: object): Promise<void> =>
    options.record({ threadId: subject, rule: RULE, key: dueAt, value: JSON.stringify(detail), at: new Date(options.now()).toISOString() }, options.newId())

  const recorded = (subject: string, dueAt: string): boolean => options.recordsOf(subject).some((r) => r.rule === RULE && r.key === dueAt)

  /** The newest instant that has a record, or null. */
  const lastRecorded = (subject: string): Date | null => {
    const times = options.recordsOf(subject).filter((r) => r.rule === RULE && r.key !== null).map((r) => Date.parse(r.key ?? '')).filter((t) => !Number.isNaN(t))
    return times.length === 0 ? null : new Date(Math.max(...times))
  }

  const stillArmed = (repo: string, entry: RecurringEntry): boolean => armed.get(repo.toLowerCase())?.get(entry.id) === entry.cron

  function arm(repo: string, entry: RecurringEntry, due: Date): void {
    options.deadlines.set(recurringSubject(repo, entry.id), due.getTime(), () => start(repo, entry, due, 0))
  }

  /** Arms the instant after `due`, unless the entry left the file or changed while the filing ran. */
  function followOn(repo: string, entry: RecurringEntry, due: Date): void {
    if (stillArmed(repo, entry)) arm(repo, entry, nextDue(entry.cron, due))
  }

  function retryOrGiveUp(repo: string, entry: RecurringEntry, due: Date, attempt: number, reason: string, recordIt: boolean): Promise<void> {
    if (attempt < MAX_RETRIES) {
      if (stillArmed(repo, entry)) options.deadlines.set(recurringSubject(repo, entry.id), options.now() + RETRY_MS, () => start(repo, entry, due, attempt + 1))
      return Promise.resolve()
    }
    warn(`hub recurring: ${repo} ${entry.id} at ${due.toISOString()} was not filed after ${MAX_RETRIES} retries: ${reason}`)
    const done = recordIt ? write(recurringSubject(repo, entry.id), due.toISOString(), { kind: 'skipped', error: reason }) : Promise.resolve()
    return done.then(() => followOn(repo, entry, due))
  }

  async function fire(repo: string, entry: RecurringEntry, due: Date, attempt: number): Promise<void> {
    const subject = recurringSubject(repo, entry.id)
    const dueAt = due.toISOString()
    if (!stillArmed(repo, entry)) return
    if (recorded(subject, dueAt)) return followOn(repo, entry, due)
    const label = recurringLabel(entry.id)
    let outcome: Awaited<ReturnType<EffectClaims['run']>>
    try {
      outcome = await options.claims.run({ subject, kind: 'file', instance: dueAt }, async () => {
        const open = await options.openIssues(repo, label)
        if (open[0] !== undefined) return write(subject, dueAt, { kind: 'skipped-open-duplicate', open: open[0] })
        const issue = await options.file(repo, { title: entry.title, body: entry.body, labels: [label, ...entry.labels.filter((l) => l !== label)] })
        await write(subject, dueAt, { kind: 'filed', issue })
      })
    } catch (error) {
      return retryOrGiveUp(repo, entry, due, attempt, errorMessage(error), true)
    }
    // Another hub holds the claim and files this instant; this hub only arms the next one.
    if (!outcome.ran && outcome.reason === 'store-down') return retryOrGiveUp(repo, entry, due, attempt, outcome.detail, false)
    return followOn(repo, entry, due)
  }

  function start(repo: string, entry: RecurringEntry, due: Date, attempt: number): void {
    const run = fire(repo, entry, due, attempt).catch((error: unknown) => warn(`hub recurring: ${repo} ${entry.id} failed: ${errorMessage(error)}`))
    running.add(run)
    const release = (): void => void running.delete(run)
    void run.then(release, release)
  }

  return {
    sync(repo, entries) {
      const lower = repo.toLowerCase()
      const held = armed.get(lower) ?? new Map<string, string>()
      const next = new Map<string, string>()
      for (const id of held.keys()) if (!entries.some((e) => e.id === id)) options.deadlines.cancel(recurringSubject(repo, id))
      for (const entry of entries) {
        next.set(entry.id, entry.cron)
        if (held.get(entry.id) === entry.cron && options.deadlines.has(recurringSubject(repo, entry.id))) continue
        try {
          // The instants after the newest record, or after now for an entry with no record: an entry added today does not file last week's Monday.
          const after = lastRecorded(recurringSubject(repo, entry.id)) ?? new Date(options.now())
          arm(repo, entry, latestDue(entry.cron, after, new Date(options.now())) ?? nextDue(entry.cron, after))
        } catch (error) {
          next.delete(entry.id)
          options.deadlines.cancel(recurringSubject(repo, entry.id))
          warn(`hub recurring: ${repo} ${entry.id} is not armed: ${errorMessage(error)}`)
        }
      }
      if (next.size === 0) armed.delete(lower)
      else armed.set(lower, next)
    },
    async settled() {
      while (running.size > 0) await Promise.allSettled([...running])
    },
  }
}

/**
 * The `file` of {@link RecurringOptions} over `gh`: it creates the label `recurring:<id>` first (`--force` makes the call succeed when the label exists), then files the story through
 * `fileStory` (#4312) under {@link RECURRING_STORIES_EPIC}, so it has an epic and a `## Related` section, and returns the issue number. Another label of the entry that does not exist fails the
 * create, and the service retries and then records `skipped` with that error. A story whose epic link or Related write failed exists and carries the label, so its number is returned: a retry would file a second one.
 */
export function createRecurringFiler(gh: Pick<GitHubPort, 'run'>, now: () => Date): RecurringOptions['file'] {
  return async (repo, input) => {
    const own = input.labels[0]
    if (own !== undefined) await gh.run(['label', 'create', own, '--repo', repo, '--force', '--description', 'Filed by a recurring entry of .github/docketship.yml', '--color', 'ededed'], { repo })
    const parent = await ensureEpic(gh, repo, RECURRING_STORIES_EPIC, { repo })
    try {
      return (await fileStory(gh, { repo, parent, title: input.title, body: input.body, labels: input.labels }, now(), { repo })).number
    } catch (error) {
      const number = error instanceof StoryIncompleteError ? Number(/\/issues\/(\d+)\s*$/.exec(error.url)?.[1]) : NaN
      if (Number.isInteger(number)) return number
      throw error
    }
  }
}

/** What {@link RecurringListService} reads: a repo file's `recurring:` entries and the `recurring` records of one subject. */
export interface RecurringListSource {
  entriesOf: (repo: string) => readonly RecurringEntry[]
  recordsOf: (subject: string) => readonly AutomationRecord[]
}

/** The value of a `recurring` record, as {@link createRecurring} writes it. */
const RecordValueSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('filed'), issue: z.number().int() }),
  z.object({ kind: z.literal('skipped-open-duplicate'), open: z.number().int() }),
  z.object({ kind: z.literal('skipped'), error: z.string() }),
])

interface RecurringResult { kind: z.infer<typeof RecordValueSchema>['kind']; dueAt: string; issue?: number; error?: string }
interface ListedEntry { id: string; cron: string; title: string; nextDue: string | null; last: RecurringResult | null }

function valueOf(text: string | null): z.infer<typeof RecordValueSchema> | null {
  try {
    const parsed = RecordValueSchema.safeParse(JSON.parse(text ?? ''))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** The result at the newest due instant with a record; null when there is none, or its value does not read. */
function lastResultOf(records: readonly AutomationRecord[]): RecurringResult | null {
  const timed = records.flatMap((r) => (r.rule === RULE && r.key !== null && !Number.isNaN(Date.parse(r.key)) ? [{ dueAt: r.key, value: r.value }] : []))
  const newest = timed.sort((a, b) => Date.parse(b.dueAt) - Date.parse(a.dueAt))[0]
  const value = newest === undefined ? null : valueOf(newest.value)
  if (newest === undefined || value === null) return null
  const { dueAt } = newest
  switch (value.kind) {
    case 'filed': return { kind: value.kind, dueAt, issue: value.issue }
    case 'skipped-open-duplicate': return { kind: value.kind, dueAt, issue: value.open }
    case 'skipped': return { kind: value.kind, dueAt, error: value.error }
  }
}

function nextDueOf(cron: string, now: Date): string | null {
  try {
    return nextDue(cron, now).toISOString()
  } catch {
    return null
  }
}

/** docketship#4092: the `recurring` service, a repo page's list of the repo file's entries. It reads only; {@link createRecurring} arms and files. Absent source: no repo lists an entry. */
export class RecurringListService {
  constructor(private readonly source: RecurringListSource | undefined, private readonly now: () => Date) {}

  async find(params: Params): Promise<{ repo: string; entries: ListedEntry[] }> {
    const repo = String(params.query?.repo)
    const now = this.now()
    const entries = (this.source?.entriesOf(repo) ?? []).map((entry) => ({
      id: entry.id,
      cron: entry.cron,
      title: entry.title,
      nextDue: nextDueOf(entry.cron, now),
      last: lastResultOf(this.source?.recordsOf(recurringSubject(repo, entry.id)) ?? []),
    }))
    return { repo, entries }
  }
}
