import { ThreadSchema } from '@docketship/contracts'
import { z } from 'zod'
import { SERVER_STOP_MAX } from '../../../src/core/server-stop.ts'
import { MAX_ATTEMPTS, MIN_ATTEMPTS } from '../../../src/core/attempt-launch.ts'
import { JournalQuerySchema, JournalReviewDataSchema, ThreadExportQuerySchema } from './journal-export.ts'
import { JournalEventSchema } from './journal-event.ts'
import { CheckRunSchema } from './github-read/check-runs.ts'
import { CommitStatusSchema } from './github-read/commit-statuses.ts'
import { StoryBudgetSaveSchema } from '../../../src/budget/story-budget-limits.ts'
import { TIERS } from '../../../src/core/bug-budget.ts'
import { lineCommentFields } from '../../../src/core/diff-hunk.ts'
import { SHOWN_STATES } from '../../../src/core/shown-states.ts'
import { RepoTokenSchema } from './repo-token.ts'

/** The type name of a zod schema after its optional, nullable and default wrappers are removed. */
const baseOf = (field: z.ZodType): z.ZodType => {
  const def = field._zod.def
  return 'innerType' in def && (def.type === 'optional' || def.type === 'nullable' || def.type === 'default') && def.innerType instanceof z.ZodType ? baseOf(def.innerType) : field
}

const SCALAR_TYPES = new Set(['string', 'number', 'boolean', 'enum', 'literal'])

/** A scalar field (or a union of scalars) can be filtered and sorted; an object or array field can only be selected. */
const isScalar = (field: z.ZodType): boolean => {
  const def = baseOf(field)._zod.def
  if (def.type === 'union' && 'options' in def && Array.isArray(def.options)) return def.options.every((option) => option instanceof z.ZodType && isScalar(option))
  return SCALAR_TYPES.has(def.type)
}

/** A field as a query string carries it: a number arrives as text, so it is coerced; a boolean arrives as 'true' or 'false' and the evaluator matches either spelling. */
const queryValue = (field: z.ZodType): z.ZodType => {
  const base = baseOf(field)
  // An empty string would coerce to 0, so it is turned into NaN, which `base` rejects.
  if (base instanceof z.ZodNumber) return z.preprocess((value) => (value === '' ? Number.NaN : value), z.coerce.number().pipe(base))
  if (base instanceof z.ZodBoolean) return z.union([base, z.enum(['true', 'false'])])
  return base
}

/** Operators Feathers query syntax accepts on a field; any other `$` key is a 400. */
const operators = <T extends z.ZodType>(field: T) =>
  z.union([
    field,
    z.strictObject({
      $in: z.array(field),
      $nin: z.array(field),
      $lt: field,
      $lte: field,
      $gt: field,
      $gte: field,
      $ne: field,
    }).partial(),
  ])

/**
 * The strict Feathers `find` query for a row shape: $limit, $skip, $sort, $select, $or and per-field operators.
 * Scalar fields of the shape take operators and sort; every field of the shape can be selected. `extra` adds filter-only fields
 * (a computed value, or a field with its own matching rule); each also sorts. A key outside that list fails validation.
 */
const findQuery = <S extends Record<string, z.ZodType>>(shape: S, extra: Record<string, z.ZodType> = {}) => {
  const filterable = Object.entries(shape).filter(([, field]) => isScalar(field)).map(([key, field]): [string, z.ZodType] => [key, queryValue(field)])
  const fields = Object.fromEntries([...filterable.map(([key, field]): [string, z.ZodType] => [key, operators(field)]), ...Object.entries(extra)])
  const sortKeys = Object.fromEntries([...filterable.map(([key]) => key), ...Object.keys(extra)].map((key) => [key, z.coerce.number().pipe(z.union([z.literal(1), z.literal(-1)]))]))
  const fieldQuery = z.strictObject(fields).partial()
  const keys = Object.keys(shape)
  // A shape with no fields has nothing to sort, select or match, so it takes only $limit and $skip; z.enum([]) would emit a schema no value matches.
  const control: Record<string, z.ZodType> = {
    $limit: z.coerce.number().int().min(0),
    $skip: z.coerce.number().int().min(0),
    ...(keys.length === 0 ? {} : { $sort: z.strictObject(sortKeys).partial(), $select: z.array(z.enum(keys as [string, ...string[]])), $or: z.array(fieldQuery) }),
  }
  const optionalControl = Object.fromEntries(Object.entries(control).map(([key, schema]) => [key, schema.optional()]))
  return z.strictObject({ ...optionalControl, ...fieldQuery.shape })
}

/** The Feathers page `find` returns when the service paginates. */
const page = <T extends z.ZodType>(item: T) => z.object({ total: z.number().int(), limit: z.number().int(), skip: z.number().int(), data: z.array(item) })

/** `SECTIONS` in `src/core/model.ts`; a test holds the two lists equal (this file stays free of `src/` imports so the spec generator runs on it alone). */
export const ROW_SECTIONS = ['needs-you', 'running', 'ready', 'draft', 'waiting', 'held', 'proposed', 'epics', 'snoozed', 'tidy', 'done'] as const
const ROW_KINDS = ['story', 'epic', 'pr', 'env', 'branch', 'lesson'] as const

/**
 * A row as the picker page reads it (`PageRow` in `packages/hub/src/rows/page-rows-types.ts`): the core `Row` `deriveRows` builds plus the display fields `buildPageRows` adds.
 * `state`, `presentation` and `annotations` carry more fields than the documented ones; each is a discriminated shape in the core.
 */
export const RowSchema = z.object({
  key: z.string().describe('The subject key, such as story:owner/repo#7'),
  kind: z.enum(ROW_KINDS),
  repo: z.string(),
  title: z.string(),
  url: z.string(),
  state: z.looseObject({ kind: z.string() }).describe('The row state; `kind` names the state, the other fields depend on it'),
  presentation: z.looseObject({ section: z.enum(ROW_SECTIONS), label: z.string(), actions: z.array(z.looseObject({})) }),
  annotations: z.looseObject({}),
  decided: z.object({ by: z.string().describe('The id of the table row that decided the state'), state: z.string().describe('The state name the table row decided') }).optional().describe('Story and epic rows only: the state and the table row that decided it'),
  rowKind: z.enum(['story', 'epic']).optional().describe('Story and epic rows only: the kind the row log records as `rowKind`'),
  hidden: z.boolean(),
  attempts: z.array(z.object({ index: z.number().int(), subject: z.string(), threadId: z.string(), branch: z.string(), model: z.string(), work: z.looseObject({ kind: z.string() }), pr: z.string().nullable(), kept: z.literal(true).optional().describe('The attempt the owner kept'), abandoned: z.literal(true).optional().describe('The group\'s stored decision is abandoned'), settled: z.literal(true).optional().describe('The attempt\'s thread has no live life left in T3'), keepable: z.literal(true).optional().describe('The attempt has an open PR and its group is comparing: the page offers Keep this one') })).optional().describe('A story with an attempt group only: one sub-row per attempt, in index order'),
  project: z.string().describe('The registry project path whose tracker repo is the row repo; empty when none is known'),
  number: z.number().int().describe('The issue or PR number in the key; 0 for an env row'),
  epic: z.looseObject({ key: z.string(), title: z.string(), url: z.string() }).nullable(),
  blockedBy: z.array(z.looseObject({})),
  filedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  labels: z.array(z.string()),
  labelColors: z.record(z.string(), z.string()).describe('Hex color without # by label name'),
  ladderId: z.string().nullable(),
  epicCode: z.string().nullable(),
  about: z.string().nullable(),
  goal: z.string().nullable(),
  why: z.string().nullable(),
  reviewScreenshotUrl: z.string().nullable(),
  closes: z.array(z.string()),
  refs: z.array(z.string()).optional().describe('A PR row with no closes only: the issues its body names with "refs #N", as owner/repo#N'),
  waitingOn: z.string().nullable(),
  carriedLessons: z.looseObject({
    thisThread: z.boolean(),
    lessons: z.array(z.looseObject({ id: z.string(), title: z.string(), helped: z.number().int(), harmed: z.number().int(), state: z.string(), fetchedAt: z.string().nullable() })),
  }).optional().describe("The lessons a story row's brief carried, with their counters; thisThread is false when the brief went to an earlier thread than the row's current one"),
  fixNote: z.string().nullable(),
  staleNote: z.string().nullable().optional(),
  threadUrl: z.string().nullable(),
  threadMachine: z.string().nullable(),
  threadNote: z.string().nullable(),
  threadStartedAt: z.string().nullable(),
  launchEnvironmentId: z.string().nullable(),
  lagging: z.boolean(),
  unreadable: z.string().nullable().optional(),
  questions: z.array(z.string()),
  children: z.array(z.looseObject({})),
  headSha: z.string().nullable(),
})
export type Row = z.infer<typeof RowSchema>

/** The rows `find` query: the scalar row fields with Feathers operators plus `section` (the presentation section), $select, $or, $sort, $skip and $limit. `repo` compares in any case and `project` ignores trailing slashes. Any other key is a 400. */
export const RowsQuerySchema = findQuery(RowSchema.shape, { section: operators(z.enum(ROW_SECTIONS)) })

/** `policy` (additive, docketship#2161): whether the hub has a policy configured, so a reader knows if a missing fix note means none or unknown. */
const SystemHealthSchema = z.object({ ok: z.boolean(), version: z.string(), policy: z.boolean(), buildId: z.string().optional().describe('The commit the hub was built from (docketship#2363); absent when the hub was started with none. `docketship verify-live` compares it with a merge commit') })
const SourceProblemSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('rate-limited'), resetAt: z.string() }),
  z.object({ kind: z.literal('auth') }),
  z.object({ kind: z.literal('network') }),
  z.object({ kind: z.literal('server-error') }),
  z.object({ kind: z.literal('lagging') }),
  z.object({ kind: z.literal('repo-unreadable'), repo: z.string(), tracker: z.string().nullable(), message: z.string() }),
  z.object({ kind: z.literal('t3-db-missing') }),
  z.object({ kind: z.literal('t3-db-locked') }),
  z.object({ kind: z.literal('t3-schema-changed') }),
])
/** docketship#5123: the hub's relay as it is now (src/github-app/relay-health.ts). */
const RelayHealthSchema = z.object({
  configured: z.boolean(),
  status: z.enum(['off', 'down', 'up']).describe('`off`: no relay configured. `down`: configured and not connected. A connected relay stays `up` through a quiet day'),
  connected: z.boolean(),
  connectedAt: z.string().nullable(),
  lastDeliveryAt: z.string().nullable(),
  deliveries: z.number().describe('Deliveries since the hub started'),
  repos: z.array(z.string()),
  sessionPath: z.string().nullable(),
  reason: z.string().nullable().describe('Why a configured relay is not connected'),
})
/** docketship#5122: the last probe of the hub's state store (src/state/store-health.ts). */
const StoreHealthSchema = z.object({
  backend: z.enum(['sqlite', 'memory']),
  status: z.enum(['up', 'degraded', 'down']).describe('`down`: the probe read or write threw. `degraded`: over 500 ms, under 512 MB free, or no write for five minutes'),
  latencyMs: z.number().nullable(),
  lastOkAt: z.string().nullable(),
  lastWriteAt: z.string().nullable(),
  freeBytes: z.number().nullable(),
  path: z.string().nullable(),
  reason: z.string().nullable(),
})
/** The body of `GET /api/system/health` (`system.get('health')`): the page's `PageHealth` (packages/hub/src/rows/page-rows-types.ts). */
const PageHealthSchema = z.object({
  github: SourceProblemSchema.nullable(),
  t3: z.array(SourceProblemSchema),
  asOf: z.string(),
  environments: z.array(z.object({ key: z.string(), repo: z.string(), branch: z.string(), sha: z.string(), checks: z.enum(['success', 'failure', 'pending', 'none']), project: z.string() })),
  unreachable: z.array(z.object({ id: z.string(), label: z.string(), reason: z.string() })),
  environmentLabels: z.record(z.string(), z.string()),
  down: z.array(z.object({ id: z.string(), reason: z.string(), since: z.string() })),
  tier: z.record(z.string(), z.object({ kind: z.enum(['live', 'forward', 'poll']), label: z.string(), reason: z.string().nullable() })),
  buildError: z.string().nullable(),
  autoMergeNoPrRows: z.array(z.string()),
  automations: z.array(z.object({ name: z.string(), enabled: z.boolean(), started: z.number(), answered: z.number(), lastStartedAt: z.string().nullable(), reason: z.string().nullable(), ruleVersion: z.string().optional() })).optional(),
  cards: z.object({ checked: z.number(), failing: z.number(), examples: z.array(z.object({ key: z.string(), problems: z.array(z.string()) })) }).optional(),
  relay: RelayHealthSchema.nullable().describe('Null where nothing watches a relay: the rows\' own health'),
  store: StoreHealthSchema.nullable().describe('Null where nothing probes the store: the rows\' own health'),
})
/** docketship#133: one check's result in the readiness list. */
const ReadinessResultSchema = z.object({
  status: z.enum(['ok', 'warn', 'fail', 'skip', 'n/a']).describe('`n/a`: the hub has no probe for the check. `skip`: it ran and found nothing to do. `warn`: degraded, not failed'),
  summary: z.string(),
  fix: z.string().nullable().describe('What the owner runs to clear a failure; null when nothing failed'),
  lines: z.array(z.string()).optional(),
  data: z.unknown().optional(),
})
/** The body of `GET /api/system/readiness`. */
const ReadinessReportSchema = z.object({
  checkedAt: z.string().describe('When the run that produced `results` finished'),
  results: z.record(z.string(), ReadinessResultSchema).describe('One result per check id in the readiness list'),
})
/** The `system` `get('health')` query: `project` is a registry project path (a trailing slash is ignored). Any other key is a 400. */
export const SystemHealthQuerySchema = z.strictObject({ project: z.string().optional() })

/** The records `system` serves by id. */
const SystemRecordSchema = z.enum(['health']).describe('`health`: the page header health')

/** docketship#2363: the Stop hook's turn, as the bridge's `POST /api/limits/budget:turn` takes it. */
const BudgetTurnDataSchema = z.strictObject({ story: z.string().regex(/^[\w.-]+\/[\w.-]+#[1-9]\d*$/, 'story: expected owner/repo#N') })
/** docketship#4162: the scorecard backfill, run inside the hub process so its store writes fire the hub's own `onCommit`. */
const ScorecardBackfillDataSchema = z.strictObject({
  dryRun: z.boolean().optional().describe('True: count the open PR rows and read nothing'),
  sinceDays: z.number().int().positive().optional().describe('docketship#4095: the day rows are written for the window of this many days ending at `until`; absent: no day rows'),
  until: z.string().datetime().optional().describe('docketship#4095: the end of the day-row window, an ISO time; absent: now'),
})
/** docketship#4097: `GET /api/scorecard`. The window is the `days` UTC days ending today; a day with no event has no row. */
const ScorecardQuerySchema = z.strictObject({
  repo: z.string().min(1).optional().describe('One repo as `owner/name`, matched without regard to case; absent: every repo'),
  days: z.coerce.number().int().min(1).max(90).optional().describe('The window, in UTC days ending today; default 14, at most 90'),
  events: z.enum(['true', 'false']).optional().describe('docketship#4098: `true` also answers `events`, the counted events of the window (needs `repo`: 400 without it)'),
})
const ScorecardRowsResultSchema = z.strictObject({
  rows: z.array(z.strictObject({
    repo: z.string().describe('Lowercase `owner/name`'),
    day: z.string().describe('The UTC day, `YYYY-MM-DD`'),
    metric: z.enum(['hands-off-merge', 'fix-first-try', 'answer-time', 'merge-reverted']),
    hits: z.number().int().describe('The numerator of the rate; 0 for `answer-time`'),
    total: z.number().int().describe('The denominator of the rate, or the count of answered questions for `answer-time`'),
    sumMs: z.number().int().describe('`answer-time`: the sum of the waits in milliseconds; 0 for every other metric'),
  })).describe('One row per repo, day and metric, ascending by repo, then day, then metric'),
  events: z.array(z.strictObject({
    repo: z.string(),
    day: z.string().describe('The UTC day the event counted on'),
    metric: z.enum(['hands-off-merge', 'fix-first-try', 'answer-time', 'merge-reverted']),
    number: z.number().int().describe('The PR or issue the event is about'),
    title: z.string().nullable(),
    detail: z.string().nullable().describe('A short note on what happened, such as `Fix 1, green`'),
    hit: z.boolean().nullable().describe('Whether the event counted toward the rate\'s numerator; null for `answer-time`'),
    sumMs: z.number().int().describe('`answer-time`: the wait in milliseconds; 0 for every other metric'),
    url: z.string().describe('The GitHub link of the PR or issue'),
  })).optional().describe('docketship#4098: present under `events=true`: one entry per counted event of the repo\'s window, ascending by day, then metric, then number'),
  auditEvents: z.array(z.strictObject({
    repo: z.string(),
    day: z.string().describe('The UTC night the launch or the skipped launch was decided'),
    audit: z.enum(['tests-and-ci', 'stale-items']).describe('The audit whose score drifted'),
    kind: z.enum(['launched', 'skipped']),
    limit: z.enum(['live-work', 'weekly-cap', 'nightly-cap', 'load']).nullable().describe('The limit that skipped the launch; null for a launch'),
    threadId: z.string().nullable().describe('The launched thread; null for a skip'),
    detail: z.string().describe('The trigger numbers, and for a skip the limit\'s reason'),
  })).optional().describe('docketship#409: present under `events=true`: the audit launches and skipped launches of the repo\'s window, ascending by day, then audit'),
})
const ScorecardBackfillResultSchema = z.strictObject({
  read: z.number().int().describe('Open PR rows the hub serves, each read back from GitHub (counted without a read under `dryRun`)'),
  wrote: z.number().int().describe('Of those rows, how many now hold `ext.humanCommits`; 0 under `dryRun`'),
  dayRows: z.number().int().describe('docketship#4095: day rows the run added or changed; 0 under `dryRun` or when the request names no day-row window'),
  failed: z.array(z.string()).describe('One message per PR whose read failed, as `owner/repo pr#N: <reason>`; a repo whose day-row read failed adds its message too'),
})
const BudgetLimitsSchema = z.object({ launches: z.number(), turns: z.number(), hours: z.number() })
const BudgetTurnResultSchema = z.object({
  stop: z.boolean().describe('True when the story\'s window has hit a limit; the hub has then parked the story'),
  reason: z.string().optional(),
  spend: z.looseObject({ launches: z.number(), turns: z.number(), hours: z.number() }),
  budget: BudgetLimitsSchema,
})

const SystemRefreshDataSchema = z.object({ whole: z.boolean().optional() }).passthrough()
const SystemRefreshResultSchema = z.object({ queued: z.literal(true) })
const SystemRevokeResultSchema = z.object({ revoked: z.literal(true) })
/** docketship#2362: a page tells the hub whether it is visible, as the bridge's `POST /api/presence` took it. A visible page repeats the report every 20 seconds. */
const SystemPresenceDataSchema = z.strictObject({ clientId: z.string().min(1).describe('The page\'s random id for this open tab'), visible: z.boolean() })
const SystemPresenceResultSchema = z.object({ ok: z.literal(true) })

/** docketship#2362: the toast a page showed, as the bridge's `POST /api/errors/fix` took it. One `key` names one worktree, so a second press gets the first press's thread. */
const ErrorFixDataSchema = z.strictObject({ key: z.string().min(1).describe('The toast\'s key; one key names one worktree'), text: z.string().min(1).describe('The error text the page showed'), detail: z.string().optional().describe('The toast\'s longer detail line'), investigate: z.boolean().optional().describe('True for a Pace chip\'s Investigate: the thread reports what changed and opens no pull request') })
const ErrorFixResultSchema = z.looseObject({ threadId: z.string(), existing: z.boolean().optional().describe('True when a live thread already held the toast\'s branch') })

/** docketship#2984: the brief of the orange pace chip a user tapped (`askWhyBrief` in `src/page/components/env-panel.tsx`). The thread belongs to no story, so the body names no row. */
const EnvAskWhyDataSchema = z.strictObject({ brief: z.string().trim().min(1).describe('The first message of the Ask-why thread: the chip, the day and the numbers it compares') })
const EnvRerunReleaseDataSchema = z.strictObject({
  repo: z.string().trim().min(1).describe('`owner/name` of the repo whose release is held'),
  kind: z.enum(['ci', 'smoke']).describe('`ci`: rerun the failed jobs of develop\'s red runs (the release is held by develop CI); `smoke`: rerun develop\'s smoke run (held by the staging smoke test)'),
})
const EnvRerunReleaseResultSchema = z.object({ repo: z.string(), kind: z.enum(['ci', 'smoke']), reran: z.number().int().describe('How many workflow runs on develop\'s head the hub reran') })
const EnvAskWhyResultSchema = z.object({ threadId: z.string().describe('The thread the default machine\'s agent started'), threadUrl: z.string().nullable().describe('docketship#5321: the T3 link that opens that thread (`t3code://threads/<environment id>/<thread id>`); null when the machine\'s agent reported no T3 environment id') })

/** docketship#2362: one repo the hub serves, as the Settings card shows it: its switch (the bridges\' shared `repos:disabled` pref) and how its last GitHub read went. */
const RepoSettingSchema = z.object({
  repo: z.string().describe('`owner/name` in the allowlist\'s spelling'),
  enabled: z.boolean().describe('False when Settings turned the repo off: no GitHub read, no rows, no thread'),
  tracker: z.string().describe('The registry tracker\'s name, `github <repo>`'),
  readAt: z.string().nullable().describe('When this hub last read the repo\'s issues and PRs successfully; null when it has not since it started'),
  error: z.string().nullable().describe('The last failed read\'s first line, null when the repo reads clean or is only rate limited'),
  failingSince: z.string().nullable().describe('When the current run of failed reads began; null with no failure'),
  rateLimited: z.boolean().describe('True when the last failed read was a GitHub rate limit'),
  rateLimitedResetAt: z.string().nullable().describe('When the rate limit resets, when the last good read reported it'),
})
const RepoSwitchSetSchema = z.strictObject({ repo: z.string().min(1).describe('`owner/repo` as the hub serves it, any case'), enabled: z.boolean(), remind: z.boolean().optional().describe('With `enabled: false`: raise a Needs-you card that offers to turn an autostart repo back on. The unreadable-repo banner sends it; a press of the repo\'s own switch does not') })
const RepoSettingsRecordSchema = z.enum(['offered']).describe('`offered`: the GitHub repos the registry lacks')
const RepoOfferedSchema = z.object({
  offered: z.array(z.string()).describe('`owner/name` of each GitHub repo the hub machine\'s gh lists that the registry does not'),
  problem: z.string().nullable().describe('Why the GitHub list is empty or partial (gh failed); null when gh answered cleanly'),
})
const RepoAddSetSchema = z.strictObject({ repos: z.array(z.string().min(1)).min(1).describe('`owner/name` of each repo to add: one the registry lists or one the GitHub list offers (any case)') })

/** A thread as the hub serves it: the agent's thread plus the machine that holds it. */
const HeldThreadSchema = ThreadSchema.extend({ machineId: z.string(), stale: z.boolean() })

/** The strict `find` query of `threads`: the scalar thread fields with Feathers operators (machineId, projectId and stale included), $select, $or, $sort, $skip and $limit. `stale` is `true` for threads of machines whose new agent process has not sent its snapshot yet. */
export const ThreadsQuerySchema = findQuery(HeldThreadSchema.extend({ stale: z.boolean() }).shape)

const ThreadIdSchema = z.string().min(1)
/** docketship#2339: what a review verb answers: the thread it started (null when the agent named none), its title and the events its brief carries. */
const ReviewStartedSchema = z.object({ threadId: z.string().nullable(), title: z.string(), events: z.number().int() })
const JournalResultSchema = z.object({ total: z.number().int(), threads: z.number().int(), events: z.array(JournalEventSchema) })
const ThreadExportSchema = z.object({ threadId: z.string(), events: z.array(JournalEventSchema) })
const ThreadMessageDataSchema = z.strictObject({ text: z.string() })

/** docketship#2958: one typed ask a thread left the owner (`GET /api/asks`), as the picker's card reads it. */
const AskOptionViewSchema = z.object({ label: z.string(), pros: z.string(), cons: z.string(), evidence: z.array(z.string()).describe('Links the owner opens to check the option') })
const AskCardSchema = z.object({
  threadId: z.string(),
  repo: z.string().describe('`owner/repo` of the thread\'s story; empty for a thread bound to no story'),
  ask: z.object({
    class: z.string().describe('A class on the repo\'s owner-only list'),
    question: z.string(),
    why: z.string().describe('Why the question matters'),
    blocks: z.array(z.string()).describe('Story refs the question holds up'),
    options: z.array(AskOptionViewSchema),
    pick: z.string().describe('The label of the option Claude recommends'),
  }),
  frees: z.number().int().describe('Stories the answer frees (`blocks.length`); the queue sorts by it, most first'),
  askedAt: z.string().describe('When T3 opened the pending request this ask came with'),
  untyped: z.literal(true).optional().describe('docketship#2997: set on a card for a question with no `docketship_ask` block that the answer pass left to the owner; its `ask` holds the question text and no options'),
  parked: z.literal(true).optional().describe('docketship#3446: set on the card of a thread the hub parked: its run was interrupted after the question waited past `parkAfterMinutes`, and an answer resumes the session'),
})
const AskAnswerDataSchema = z.strictObject({
  label: z.string().min(1).optional().describe('The label of the option the owner tapped'),
  more: z.string().min(1).optional().describe('Ask more: text for the thread, which answers it and asks again'),
}).refine((data) => (data.label === undefined) !== (data.more === undefined), { message: 'give exactly one of label or more' })
const AskBackfillResultSchema = z.object({ answered: z.number().int().describe('Open questions the hub answered from the option their thread marked (Recommended)'), remaining: z.number().int().describe('Open questions the hub left with the owner because their thread marked no option') })
const AskAnsweredSchema = z.object({ threadId: z.string(), text: z.string().describe('What the hub sent the thread'), delivered: z.literal('message').optional().describe('docketship#3453: `message` when the thread\'s question had closed, so the hub sent the text as a user message that starts a new run; absent when it answered the open question') })

/** docketship#2341: the strict `find` query of `threads/:id/replay`. `detail` adds the record behind each item. */
export const ThreadReplayQuerySchema = z.strictObject({ level: z.enum(['summary', 'detail']).optional().describe('`summary` (the default) answers one line per item; `detail` adds the record behind each item') })

/** One step of a thread's timeline, from one of the records docketship keeps. */
const ThreadReplayItemSchema = z.object({
  at: z.string().describe('When it happened, as the source recorded it'),
  source: z.enum(['rowlog', 'launch', 'automation', 't3']),
  kind: z.string().describe('`<layer>.<kind>` for a row log entry, `launch.<launch kind>`, `rule.<rule>`, `message.<role>` or `run.<status>`'),
  subject: z.string().describe('The subject key the item concerns; the thread id when the thread has no known subject'),
  summary: z.string().describe('One line of text'),
  detail: z.record(z.string(), z.unknown()).optional().describe('The record behind the item; present only with `level=detail`'),
})
const ThreadNoDataSchema = z.object({}).passthrough()
const RowCloseDataSchema = z.strictObject({ as: z.enum(['done', 'dropped']).optional().describe('`done` closes the issue as completed (default); `dropped` closes it as not planned') })
const RowMergeDataSchema = z.strictObject({ headSha: z.string().min(1).optional().describe('The PR head the page showed; the merge is refused when the head moved. Absent: the head the row holds'), shownState: z.enum(SHOWN_STATES).optional().describe('The PR state the page showed (`mergeable`, `needs-review`, ...). A PR that now reads `needs-review` is refused unless the page showed `needs-review`') })
const RowAcceptItemDataSchema = z.strictObject({ itemText: z.string().min(1).describe('The review item to mark accepted') })
const RowFollowUpDataSchema = z.strictObject({ itemText: z.string().min(1).describe('The review item to file a follow-up story for'), text: z.string().min(1).describe('the owner\'s note for the follow-up') })
const RowAnswerInputDataSchema = z.strictObject({ input: z.string().min(1).describe('The owner input being answered: its text up to the first colon, as the approve card lists it'), text: z.string().min(1).describe('the owner\'s answer; never a secret') })
const RowFlagDataSchema = z.strictObject({ note: z.string().optional().describe('the owner\'s one-line note on what is wrong with the card'), cardText: z.string().min(1).describe('the card\'s rendered text, as the page showed it'), bucket: z.string().optional().describe('the bucket the page showed the card in') })
const RowFlagResultSchema = RowSchema.extend({ flaggedIssue: z.strictObject({ number: z.number().int(), url: z.string() }).describe('the issue the flag filed in docketship/docketship') })
const RowCommentLineDataSchema = z.strictObject(lineCommentFields)
const RowReplyDataSchema = z.strictObject({ text: z.string().refine((text) => text.trim() !== '', 'text must hold a non-blank character') })

const MirrorLabelSchema = z.object({ name: z.string(), color: z.string().optional() })
const EdgeStateSchema = z.enum(['open', 'closed'])

/** An issue as the hub serves it: the mirror's record without the consumer's own `ext` fields. */
export const MirrorIssueSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  state: EdgeStateSchema,
  stateReason: z.string().nullable(),
  body: z.string(),
  url: z.string(),
  updatedAt: z.string(),
  createdAt: z.string().optional(),
  closedAt: z.string().nullable().optional(),
  labels: z.array(MirrorLabelSchema),
  assignees: z.array(z.string()).optional(),
  comments: z.array(z.object({ id: z.number().int().nullable(), body: z.string(), createdAt: z.string().optional(), author: z.string().nullable().optional() })),
  parent: z.object({ number: z.number().int(), state: EdgeStateSchema, labels: z.array(z.string()) }).nullable().optional(),
  blockedBy: z.array(z.object({ number: z.number().int(), state: EdgeStateSchema, repo: z.string().optional() })).optional(),
  subIssues: z.array(z.object({ number: z.number().int(), title: z.string(), state: EdgeStateSchema, stateReason: z.string().nullable().optional(), body: z.string(), labels: z.array(z.string()), repo: z.string().optional(), updatedAt: z.string().optional() })).optional(),
})

const PullChecksStateSchema = z.enum(['success', 'failure', 'pending', 'neutral', 'unknown'])

/** An open or merged PR as the hub serves it, without the consumer's own `ext` fields. */
export const MirrorPullSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  state: z.enum(['open', 'closed', 'merged']),
  draft: z.boolean(),
  headSha: z.string(),
  headRef: z.string(),
  baseRef: z.string(),
  updatedAt: z.string(),
  labels: z.array(MirrorLabelSchema),
  checks: PullChecksStateSchema,
})

/** docketship#4014, #4029: a PR's head sha, the aggregate state the mirror holds for it, the newest run of each check on that head, and the newest legacy commit status of each context. */
export const PullChecksSchema = z.object({
  number: z.number().int(),
  headSha: z.string(),
  state: PullChecksStateSchema,
  runs: z.array(CheckRunSchema),
  statuses: z.array(CommitStatusSchema),
})

/** The Feathers operators that make sense on a field with no order: equality, `$in`, `$nin`, `$ne`. */
const membership = <T extends z.ZodType>(field: T) => z.union([field, z.strictObject({ $in: z.array(field), $nin: z.array(field), $ne: field }).partial()])

/** The strict `find` query of `repos/.../issues`: the scalar issue fields with Feathers operators, `label` (a label name or `$in`, `$nin`, `$ne` over names), $select, $or, $sort, $skip and $limit. */
export const IssuesQuerySchema = findQuery(MirrorIssueSchema.shape, { label: membership(z.string().min(1)) })

/** The strict `find` query of `repos/.../pulls`: the same as issues, over the pull fields. */
export const PullsQuerySchema = findQuery(MirrorPullSchema.shape, { label: membership(z.string().min(1)) })

const IssueNumberSchema = z.coerce.number().int().positive()

/** What an error response carries (a Feathers error serialized as JSON). */
export const FeathersErrorSchema = z.object({
  name: z.string(),
  message: z.string(),
  code: z.number().int(),
  className: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
})

/** A row's id: its subject key (`story:owner/repo#7`, `epic:`, `pr:`, `hand:<threadId>`, `env:owner/repo@branch`), URL-encoded in the path. Shared by `GET /api/rows/{id}` and `GET /api/rows/{id}/log`. */
export const RowIdSchema = z
  .string()
  .regex(/^(story|epic|pr|hand|env|lesson):./, 'A row id is a subject key such as story:owner/repo#7')
  .describe('The row subject key, such as story:owner/repo#7 (URL-encode the #)')

/** The strict `find` query of `rows/:id/log`: `format=text` answers the log as text lines. */
export const RowLogQuerySchema = z.strictObject({ format: z.enum(['text', 'json']).optional() })

/** docketship#3881: `GET /api/row-log` query. `layers` is a comma list of `core`, `action` and `automation`; `since` is inclusive, `until` exclusive. */
export const RowLogAllQuerySchema = z.strictObject({
  since: z.string().optional(),
  until: z.string().optional(),
  subjectPrefix: z.string().optional(),
  layers: z.string().regex(/^(core|action|automation)(,(core|action|automation))*$/, 'layers is a comma list of core, action and automation').optional(),
  /** docketship#4191: `1` keeps only each subject's newest entry of each layer. */
  latest: z.literal('1').optional(),
})

/** One row log entry as the bridge serves it: transitions carry `before` and `after` snapshots, attempts the op or rule and its outcome. */
const RowLogEntrySchema = z.object({
  id: z.number().int(),
  at: z.string(),
  kind: z.enum(['transition', 'attempt']),
  layer: z.enum(['core', 'action', 'automation']),
  entry: z.record(z.string(), z.unknown()),
})
const RowLogAllSchema = z.object({ entries: z.array(z.object({ subject: z.string(), entry: RowLogEntrySchema })) })
// docketship#2340: per-step statistics over the event journal.
const ReplayStatsQuerySchema = z.strictObject({ since: z.iso.datetime().optional() })
const StatRowSchema = z.object({
  kind: z.string(),
  step: z.string(),
  name: z.string(),
  count: z.number().int(),
  medianMs: z.number(),
  p90Ms: z.number(),
  failureRate: z.number(),
  refusedRate: z.number(),
  loopRate: z.number().nullable(),
  threadIds: z.array(z.string()),
  failedThreadIds: z.array(z.string()),
  refusedThreadIds: z.array(z.string()),
  loopThreadIds: z.array(z.string()),
  subjects: z.record(z.string(), z.string()),
  recentFailures: z.array(z.object({ at: z.string(), threadId: z.string(), subject: z.string(), outcome: z.string(), message: z.string().nullable() })),
})
const ReplayStatsSchema = z.object({ since: z.string().nullable(), rows: z.array(StatRowSchema) })
const RowLogSchema = z.object({ subject: z.string(), entries: z.array(RowLogEntrySchema) })

/** docketship#4216: the `find` query of `rows/:id/files` takes no key. */
const RowFilesQuerySchema = z.strictObject({})
const RowFilesSchema = z.object({ files: z.array(z.string()) })

/** docketship#4105: the `find` query of `rows/:id/attempt-room` takes no key. */
const AttemptRoomQuerySchema = z.strictObject({})
const AttemptRoomSchema = z.object({ launchesLeft: z.number().int().min(0).nullable().describe('The launches the story\'s budget window has left; null when the hub keeps no story budget') })

/** STL-7: the `find` query of `rows/:id/path` takes no key. */
const RowPathQuerySchema = z.strictObject({})

/** STL-7: one step of a row's path through its state machine (`StoryPathStep`, packages/core/src/story-path.ts). */
const RowPathStepSchema = z.object({
  n: z.number().int().describe('1 for the first step'),
  at: z.string().describe('When the row log saw the move (ISO time)'),
  from: z.string().nullable().describe('The phase the row left; null on the log\'s first look at it'),
  to: z.string().describe('The phase entered: Queued, Working, Waiting or Stalled while the state is Ready, the state itself otherwise'),
  decidedBy: z.string().nullable().describe('The id of the table row that decided the entry\'s state'),
  reason: z.string().nullable().describe('For a step whose state stayed Ready and only the work changed, what the work change means (for example "a thread started"); otherwise the guard text of the `decidedBy` row in the story or epic table; the id itself when it is in neither; null when the entry names no row'),
  cause: z.array(z.object({ kind: z.string(), ref: z.string(), at: z.string(), detail: z.string().optional() })).describe('Events that may have caused the move; the log lists candidates and claims no cause'),
  windowMs: z.number().nullable().describe('How long the log watched before it saw the move, so how far off `at` can be; null when the log did not know when it started'),
  dwellMs: z.number().nullable().describe('Time to the next step; null for the last'),
  sincePreviousMs: z.number().nullable().describe('Time from the previous step to this one; null for the first'),
})
const RowPathSummarySchema = z.object({
  phase: z.string().nullable().describe('The phase of the last step; null when there are no steps'),
  sinceMs: z.number().nullable().describe('Time in that phase up to the hub clock; null when there are no steps'),
  totals: z.object({
    owner: z.number().describe('Milliseconds in Answer, Approve, Review, Repro, Define, Stopped, DoneClaimed, Waiting, Proposed and Verify'),
    queued: z.number().describe('Milliseconds in Queued'),
    working: z.number().describe('Milliseconds in Working and InReview'),
    held: z.number().describe('Milliseconds in the Held states, Blocked, Deferred and Stalled'),
    closed: z.number().describe('Milliseconds in the Closed states'),
  }),
  loops: z.array(z.object({ phase: z.string(), count: z.number().int() })).describe('Each outcome phase the row reached more than once from Working, with its count; Queued is not listed, see emptyTurns'),
  emptyTurns: z.number().int().describe('Turns that ended with no outcome: Working followed by Queued'),
  emptyRun: z.number().int().describe('How many of the latest turns in a row ended with no outcome'),
  looping: z.boolean().describe('True when the last 3 turns ended alike, with an outcome or with none'),
})
const RowPathSchema = z.object({
  subject: z.string(),
  kind: z.enum(['story', 'epic']).nullable().describe('The row id\'s kind; null for a pull request, hand thread or env row'),
  current: z.string().nullable().describe('The phase of the last step; null when there are no steps'),
  steps: z.array(RowPathStepSchema),
  summary: RowPathSummarySchema,
})

/** STL-10: the `find` query of `rows/:id/lifecycle` takes no key. */
const RowLifecycleQuerySchema = z.strictObject({})
const StageSchema = z.enum(['Shaping', 'Building', 'PR & CI', 'Merge', 'Needs you', 'Held', 'Done'])
const LabelSchema = z.enum(['working', 'waiting', 'stalled', 'queued'])
const LifecycleCauseSchema = z.object({
  kind: z.string(),
  ref: z.string(),
  at: z.string(),
  detail: z.string().optional(),
  actor: z.object({ login: z.string(), type: z.string().optional(), marker: z.string().optional() }).optional(),
})
const LifecycleSchema = z.object({
  subject: z.string(),
  kind: z.enum(['story', 'epic']).nullable().describe('The row id\'s kind; null for a pull request, hand thread or env row'),
  current: z.object({
    stage: StageSchema,
    label: LabelSchema,
    status: z.string().describe('The state name, or the PR status for a story in review'),
    prStatus: z.string().nullable(),
    sinceMs: z.number().describe('Time in the stage up to the hub clock'),
  }).nullable().describe('Null when there are no entries'),
  segments: z.array(z.object({
    stage: StageSchema,
    status: z.string().describe('The status that entered the stage'),
    enter: z.string(),
    leave: z.string().nullable().describe('Null while the story is in the stage'),
    durationMs: z.number(),
    enteredBy: z.string().nullable().describe('The kind of the cause that entered the stage; null on the log\'s first look or when the entry lists none'),
    labels: z.array(z.object({ label: LabelSchema, enter: z.string(), leave: z.string().nullable(), durationMs: z.number() })),
  })).describe('Stage segments, oldest first, each with its label sub-segments'),
  moves: z.array(z.object({
    at: z.string(),
    from: StageSchema,
    to: StageSchema,
    verb: z.string().describe('An expected-move verb (approve, open PR, merge, ...), or unusual'),
    actor: z.string().describe('you (an owner press), a login or event (a webhook), hub (timer or sweep), thread (a thread ending), unknown'),
    causeKind: z.string().nullable(),
    cause: z.array(LifecycleCauseSchema),
    gapMs: z.number().nullable().describe('How long the log watched before it saw the move; null when unknown'),
    fromDwellMs: z.number().nullable().describe('Time in the stage left up to the move'),
  })),
  loops: z.array(z.object({
    kind: z.enum(['ci-retry', 'recheck', 'empty-turn', 'stall', 'queue-wait']),
    stage: StageSchema.nullable(),
    count: z.number().int(),
    totalMs: z.number().nullable(),
  })).describe('Inner loops: CI retries (Red back to Checking), rechecks after green, empty turns, stalls, and queue wait per stage'),
  flags: z.array(z.object({
    kind: z.enum(['loop', 'flip-flop', 'regression', 'unusual', 'dead-end']),
    at: z.string(),
    stage: StageSchema.nullable(),
    detail: z.string(),
    ageMs: z.number().nullable().describe('For a dead end, how long the story has sat there up to the hub clock'),
    limitMs: z.number().optional().describe('For a dead end, the limit the story passed'),
  })),
  stageMs: z.record(z.string(), z.number()).describe('Milliseconds in each stage, the last segment running to the hub clock'),
})

/** STL-10: the `find` query of `lifecycle`. */
const LifecycleQuerySchema = z.strictObject({
  since: z.iso.datetime().optional().describe('Read the archive from this time (ISO); 30 days before the hub clock when absent'),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/).optional().describe('Only the subjects of this repo (owner/repo)'),
})
const KindCountSchema = z.object({ kind: z.string(), stories: z.number().int(), total: z.number().int() })
const NeedsYouGroupSchema = z.object({ key: z.string(), entries: z.number().int(), totalMs: z.number() })
const StagePathSummarySchema = z.object({ path: z.array(StageSchema), stories: z.number().int(), medianTotalMs: z.number() })
const LifecycleSummarySchema = z.object({
  stories: z.number().int().describe('Stories with a lifecycle in the range'),
  stageMoves: z.array(z.object({ from: StageSchema, to: StageSchema, verb: z.string(), count: z.number().int(), stories: z.number().int(), medianFromMs: z.number().nullable() })).describe('Stage-to-stage moves, most moves first, with the median time in the stage left'),
  topPaths: z.array(StagePathSummarySchema).describe('The stage paths most stories took'),
  slowestPaths: z.array(StagePathSummarySchema).describe('The stage paths with the longest median total time'),
  loops: z.array(KindCountSchema).describe('Inner loops by kind'),
  flags: z.array(KindCountSchema).describe('Flags by kind'),
  needsYou: z.object({ entries: z.number().int(), totalMs: z.number(), byStatus: z.array(NeedsYouGroupSchema), byCause: z.array(NeedsYouGroupSchema) }).describe('Time and entries in Needs you, by status and by the cause kind that entered it'),
  stuck: z.array(z.object({ subject: z.string(), stage: StageSchema.nullable(), label: LabelSchema, reason: z.string(), ageMs: z.number(), limitMs: z.number() })).describe('Dead ends, oldest first'),
  board: z.array(z.object({ stage: StageSchema, label: LabelSchema, count: z.number().int() })).describe('Stories now in each stage and label'),
  boardStatuses: z.array(z.object({ stage: StageSchema, status: z.string(), count: z.number().int() })).describe('Stories now in each stage by status (the state name, or the PR status for InReview)'),
  stages: z.array(z.object({
    stage: StageSchema,
    stories: z.array(z.object({
      subject: z.string().describe('The log subject, `owner/repo#N`'),
      repo: z.string(),
      number: z.number().int(),
      title: z.string().optional().describe('The story row\'s title; absent when the hub holds no row for it'),
      label: LabelSchema.describe('The processing label the story is in now'),
      status: z.string(),
      sinceMs: z.number().describe('Time in the stage up to the hub clock'),
      pastDwell: z.boolean().describe('True when `sinceMs` passes the median time stories spent in this stage before leaving it, or the story is a dead end'),
    })).describe('Newest first (least time in the stage), at most 20'),
  })).optional().describe('The stories now in each stage that holds any, in stage order; the flow board\'s cards. `board` and `boardStatuses` keep the counts'),
})

/** STL-9: the `find` query of `flow`. */
const FlowQuerySchema = z.strictObject({
  since: z.iso.datetime().optional().describe('Read the archive from this time (ISO); 30 days before the hub clock when absent'),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/).optional().describe('Only the subjects of this repo (owner/repo)'),
  kind: z.enum(['story', 'epic']).optional().describe('Stories when absent'),
})
const FlowSchema = z.object({
  kind: z.enum(['story', 'epic']),
  stories: z.number().int().describe('Subjects of that kind that have a path in the range'),
  edges: z.array(z.object({
    from: z.string(),
    to: z.string(),
    count: z.number().int().describe('Moves made, over all subjects'),
    stories: z.number().int().describe('Subjects that made the move at least once'),
    medianFromMs: z.number().nullable().describe('Median time in `from` before the move; null when no move has a known time'),
  })).describe('Each move between two phases, most moves first'),
  loops: z.array(z.object({
    outcome: z.string(),
    stories: z.number().int().describe('Subjects that reached the outcome more than once from Working'),
    total: z.number().int().describe('Times reached, over those subjects'),
    maxPerStory: z.number().int().describe('The most times one subject reached it'),
  })).describe('Outcomes subjects loop on, most subjects first, then most times'),
  emptyTurns: z.object({ turns: z.number().int(), stories: z.number().int() }).describe('Turns that ended with no outcome, and the subjects that had one'),
  loopingNow: z.array(z.object({
    subject: z.string(),
    kind: z.enum(['story', 'epic']),
    current: z.string(),
    timeInCurrentMs: z.number().describe('Time in the current phase up to the hub clock'),
    loopText: z.string().describe('What the last 3 turns did alike, for example "asked 3 times"'),
  })).describe('Subjects whose last 3 turns ended alike, longest in their phase first'),
  totals: z.object({ owner: z.number(), queued: z.number(), working: z.number(), held: z.number(), closed: z.number() }).describe('Milliseconds in each bucket, summed over the subjects (buckets as in the row path summary)'),
})

/** docketship#2229: `snooze` takes an ISO time in the future, or none (until the row's facts change). */
const RowSnoozeDataSchema = z.object({ until: z.string().nullable().optional().describe('An ISO time in the future; absent or null snoozes until the row changes') })
const RowNoDataSchema = z.object({}).passthrough()
/** docketship#2231: what a launch press may carry, as the bridge's action body: the model (`options` as a list of `{ id, value }`), Auto, the runtime mode, the T3 environment the hub maps to a machine, and an idempotency key. */
const RowLaunchDataSchema = z
  .object({
    environmentId: z.string().optional().describe('The T3 environment id of the machine to launch on; absent or `local` runs on the hub\'s default machine'),
    modelSelection: z.object({ instanceId: z.string().min(1), model: z.string().min(1), options: z.array(z.object({ id: z.string().min(1), value: z.union([z.string(), z.boolean()]) })).optional() }).optional(),
    modelMode: z.literal('auto').optional().describe('Run the model selector'),
    runtimeMode: z.string().optional(),
    requestId: z.string().min(1).optional().describe('A repeat of the same press (same row and requestId) answers the first answer and launches nothing'),
  })
  .passthrough()
/** docketship#4101: a `start-attempts` press: one model per attempt. Strict, so an autostart flag is refused: only the owner starts a group. */
const RowAttemptsDataSchema = z.strictObject({
  models: z.array(z.object({ instanceId: z.string().min(1), model: z.string().min(1), options: z.array(z.object({ id: z.string().min(1), value: z.union([z.string(), z.boolean()]) })).optional() }))
    .min(MIN_ATTEMPTS, 'start-attempts takes 2 to 4 models').max(MAX_ATTEMPTS, 'start-attempts takes 2 to 4 models').describe('One model per attempt, 2 to 4'),
  environmentId: z.string().optional().describe('The T3 environment id of the machine to launch on; absent or `auto` picks a machine per attempt'),
  runtimeMode: z.string().optional(),
  requestId: z.string().min(1).optional().describe('A repeat of the same press (same row and requestId) answers the first answer and launches nothing'),
})
/** docketship#4212: a `relaunch-attempt` press: the attempt of the story's group to start again after its thread ended on a quota error. `autostart` is the hub's own quota rule, which the story budget then gates. */
const RowRelaunchAttemptDataSchema = z.strictObject({
  index: z.number().int().min(1).max(MAX_ATTEMPTS).describe('The attempt to relaunch, 1 to 4'),
  autostart: z.literal(true).optional().describe('The hub\'s quota rule pressed this: the story budget refuses it when spent, and no new budget window opens'),
  requestId: z.string().min(1).optional().describe('A repeat of the same press (same row and requestId) answers the first answer and launches nothing'),
})
/** docketship#4103: a `keep-attempt` press: the attempt to keep. A group that is already kept takes no index: the press is the Retry of the settles and closes it still owes, and an index must name the kept attempt. */
const RowKeepAttemptDataSchema = z.strictObject({
  index: z.number().int().min(1).max(MAX_ATTEMPTS).optional().describe('The attempt to keep, 1 to 4; absent only on the Retry of a group already kept'),
})
const RowLaunchTextDataSchema = RowLaunchDataSchema.extend({ text: z.string().trim().min(1).describe('The answer to send to the row\'s thread, or to start an Answer thread with') })
const RowBindDataSchema = z.object({ threadId: z.string().trim().min(1).describe('The id of a thread the agent link holds') })

/** A viewer's seen record, as the bridge's `GET /api/rows/seen` answers: the entries of each kind, by row key. */
const SeenSnapshotSchema = z.object({ ack: z.record(z.string(), z.string()), 'new-clicked': z.record(z.string(), z.string()), 'new-cleared': z.record(z.string(), z.string()) })
const SeenViewerSchema = SeenSnapshotSchema.extend({ login: z.string().describe('The hub viewer\'s lowercase GitHub login, or `local` when the hub resolves no viewer') })
const SeenLoginSchema = z.string().min(1).describe('The viewer\'s GitHub login, any case')
const SeenPatchSchema = z.strictObject({ kind: z.enum(['ack', 'new-clicked', 'new-cleared']), entries: z.record(z.string(), z.string().nullable()).describe('Each key set to its value; a null deletes the key') })

const BindingCreateSchema = z.strictObject({ threadId: z.string().trim().min(1), subject: z.string() })
const BindingSchema = z.object({ threadId: z.string(), subject: z.string(), bound: z.boolean().describe('False when the thread was already bound to this subject'), row: RowSchema })

/** docketship#2359: the page's settings reads and the pref write, with the bridge's response bodies. */
const PrefsMapSchema = z.record(z.string(), z.string()).describe('Every shared pref, key to value text')
const PrefWriteSchema = z.strictObject({ key: z.string().min(1).describe('The pref key; it travels in the body because a key may contain a colon'), value: z.string() })
const PrefWrittenSchema = z.object({ key: z.string(), value: z.string() })
const ViewerAccessSchema = z.object({
  login: z.string().nullable().describe('The signed-in `gh` login, or null when `gh` reports none'),
  role: z.enum(['maintainer', 'member', 'guest']),
  readOnly: z.boolean().describe('True for a guest: the page\'s buttons are read-only'),
  notListed: z.literal(true).optional().describe('Set when the member list has entries and none is this viewer'),
})
const UpdaterSchema = z.object({ problem: z.string().nullable().describe('Why this hub may be behind develop, or null') })
const ProjectSummarySchema = z.object({ project: z.string(), label: z.string(), ready: z.number().int(), total: z.number().int() })
const ProjectsSchema = z.object({ projects: z.array(ProjectSummarySchema) })
const TouchpointsQuerySchema = z.strictObject({ since: z.string().datetime({ offset: true }).optional().describe('ISO time; classes first seen at or after it are listed in `newSince`. Rows older than it still count while open'), dryRun: z.enum(['true', 'false']).optional().describe('true lists each class that would get a self-heal story (wouldFile: true, story: null) and makes no gh call and no write') })
const TouchpointsSchema = z.object({
  asOf: z.string(),
  since: z.string().nullable(),
  total: z.number().int().describe('Open touchpoints across every repo'),
  repos: z.record(z.string(), z.object({
    classes: z.record(z.string(), z.number().int()).describe('Open rows per class: `owner-only:<class>`, `answer:not-owner-only`, `fix-exhausted`, `fix:other`, `brief-defect`, `review`, `approve`, `hold:owner`, `hold:untrusted-author`, `external-reviewer`, `root-blocker`'),
    rootBlockers: z.array(z.object({ key: z.string(), holds: z.number().int().describe('Rows blocked on this root, directly or through other rows'), held: z.array(z.string()) })).describe('Roots of "Blocked on #N" chains that nothing automatic moves and that sat unchanged over 24 h; each counts once under `root-blocker`, and the rows it holds are not counted'),
    total: z.number().int(),
    firstSeen: z.record(z.string(), z.string()).describe('When the hub first counted each class above zero in this repo, from the stored record'),
    newSince: z.array(z.string()).describe('Classes whose `firstSeen` is at or after `since`; empty without `since`'),
    selfHeal: z.array(z.object({ class: z.string(), story: z.string().nullable().describe('The open self-heal story URL; null when none could be filed'), wouldFile: z.boolean().optional().describe('Set only under dryRun=true: the class has 3 or more open rows and a normal call would look for or file its story') })).describe('Classes with 3 or more open rows (not owner-only, not approve) and the story each has'),
  })),
})
const ModelSelectionBodySchema = z.object({ instanceId: z.string(), model: z.string(), options: z.array(z.object({ id: z.string(), value: z.union([z.string(), z.boolean()]) })).optional() })
const ProvidersQuerySchema = z.strictObject({ project: z.string().optional().describe('A registry project path; the defaults are that project\'s settings') })
const ProviderInstanceSchema = z.object({ instanceId: z.string(), label: z.string(), models: z.array(z.object({ model: z.string(), label: z.string() }).passthrough()) })
const ProvidersPayloadSchema = z.object({
  providers: z.array(ProviderInstanceSchema),
  auto: z.object({ threshold: z.number(), table: z.record(z.string(), z.record(z.string(), ModelSelectionBodySchema)) }).describe('What Auto picks per tier and lane'),
  runtimeModes: z.array(z.string()),
  defaults: z.object({ modelSelection: ModelSelectionBodySchema, runtimeMode: z.string() }),
  policyModels: z.record(z.string(), ModelSelectionBodySchema.extend({ policyModel: z.string() }).nullable()).describe('The model a Start in each project runs with no saved choice; null when the repo policy names none'),
  environments: z.array(z.object({ id: z.string(), label: z.string() })).describe('The machines a Start may name, the hub\'s default machine first as `local`'),
})

/** docketship#2360: the Settings cards' reads and writes, with the bridge's response bodies. A write answers `{ ok: true }`; the page reads the card again. */
const OkSchema = z.object({ ok: z.literal(true) })
const ThreadLimitBlockSchema = z.object({ maxThreads: z.number().int().positive().optional(), autostartsPerHour: z.number().int().min(0).optional(), autostartPausedAt: z.string().optional().describe('ISO time autostart was paused at; absent is not paused') })
const ThreadMachineBlockSchema = ThreadLimitBlockSchema.extend({ maxLoad: z.number().positive().optional().describe('docketship#2500: starts wait while the machine\'s 1-minute load average is above this; unset is twice the machine\'s cores'), admitLoadPerCore: z.number().positive().optional().describe('docketship#2890: the hub admits a thread while the machine\'s load per core is under this; unset is 0.7'), admitCpuBusy: z.number().positive().max(1).optional().describe('docketship#3005: the hub admits a thread while the machine\'s measured CPU busy share (0 to 1, from its agent) is under this; unset is 0.75'), minFreeMemoryGb: z.number().min(0).optional().describe('docketship#2890: the hub admits a thread while the machine has at least this many GB free; unset is 4') })
const ThreadTotalBlockSchema = ThreadLimitBlockSchema.extend({ reserveSlots: z.number().int().min(0).optional().describe('docketship#2951: thread slots, across machines, that automation never fills, kept for the owner\'s own threads; unset is 2'), parkAfterMinutes: z.number().int().min(0).optional().describe('docketship#3446: minutes a thread\'s pending question may wait before the hub parks the thread (interrupts its run, keeps the question on the needs-you card); unset is 30, 0 turns parking off') })
const ThreadLimitsBodySchema = z.object({ machine: ThreadMachineBlockSchema.optional(), total: ThreadTotalBlockSchema.optional(), peerUrl: z.string().optional() })
const NullableCountSchema = z.number().int().nullable()
const LimitsViewSchema = z.object({
  limits: ThreadLimitsBodySchema.describe('The saved limits: `total` and `peerUrl` from `settings:thread-limits`, `machine` from `forMachine`\'s `settings:thread-limits:<host>`'),
  forMachine: z.string().describe('docketship#3005: the machine whose block `limits.machine` is and whose numbers `effective` reads; the hub machine unless a read or save named another'),
  machines: z.array(z.string()).describe('docketship#3005: the hub machine and each connected machine, the names `forMachine` takes'),
  effective: z.object({
    machineMaxThreads: z.number().int(),
    totalMaxThreads: z.number().nullable(),
    machineAutostartsPerHour: z.number().nullable(),
    totalAutostartsPerHour: z.number().nullable(),
    autostartPausedAt: z.string().nullable(),
    reserveSlots: z.number().int().describe('docketship#2951: the thread slots automation leaves free for the owner\'s own threads'),
    maxLoad: z.number().optional().describe('docketship#2500: the machine\'s load limit; present once its agent has reported a load'),
    loadHold: z.string().optional().describe('docketship#2500: "Starts wait: load <n> is above <limit>"; present only while the load is above the limit'),
    savedMachineAutostartsPerHour: z.number().optional().describe('docketship#4934: the saved machine rate, present only while `machineAutostartsPerHour` (the rate in force) is below it'),
    savedTotalAutostartsPerHour: z.number().optional().describe('docketship#4934: the saved total rate, present only while `totalAutostartsPerHour` is below it'),
    usagePace: z.string().optional().describe('docketship#4934: why the rates in force are below the saved ones; present only while every Claude account runs ahead of its weekly pace'),
    usageHold: z.string().optional().describe('docketship#4934: why automation launches nothing; present only while every Claude account is at the launch cap or has no current reading'),
  }).describe('The four numbers the hub enforces; null is no limit'),
  usage: z.object({ running: z.number().int(), autostartsLastHour: NullableCountSchema }),
  peer: z.object({ url: z.string().nullable(), state: z.enum(['none', 'ok', 'stale', 'unreachable']) }).passthrough().describe('The hub has no peer: the state is `none`'),
  owner: z.boolean().describe('True: the hub runs the automation'),
  problems: z.array(z.string()).describe('Why a saved limit or a count cannot be trusted'),
  file: z.string().describe('Where the limits live'),
})
/** docketship#3005: `forMachine` names the connected machine whose block the save writes; absent, the hub machine's. */
const LimitsSaveSchema = ThreadLimitsBodySchema.extend({ forMachine: z.string().min(1).optional().describe('docketship#3005: the connected machine whose `settings:thread-limits:<host>` block this save writes; absent is the hub machine') }).strict()
const SelectedModelSchema = ModelSelectionBodySchema
const ModelSelectTableSchema = z.record(z.string(), z.record(z.string(), SelectedModelSchema))
const ModelSelectViewSchema = z.object({
  threshold: z.number(),
  table: ModelSelectTableSchema,
  accounts: z.record(z.string(), z.string()).optional().describe('The `accounts` map in force: the saved override over `config.json`'),
  kinds: z.record(z.string(), z.enum(['coding', 'general'])).optional().describe('The repo kinds in force: the saved override over `config.json`'),
  overridden: z.boolean().describe('True when `settings:model-select` holds an override'),
  defaults: z.object({ threshold: z.number(), table: ModelSelectTableSchema }),
  providers: z.array(ProviderInstanceSchema),
  subscriptions: z.array(z.string()).describe('The provider ids that run on a claude-swap subscription'),
})
/** docketship#2347: the story budget's three limits, as the `story-budget` service answers and takes them. */
const StoryBudgetLimitsViewSchema = z.object({ launches: z.number(), turns: z.number(), hours: z.number() })
const StoryBudgetViewSchema = z.object({
  limits: StoryBudgetLimitsViewSchema.describe('The limits in force: each saved limit over the defaults'),
  defaults: StoryBudgetLimitsViewSchema,
  overridden: z.boolean().describe('True when `settings:story-budget` holds a usable override'),
  problems: z.array(z.string()).describe('Why a saved value is not used'),
})
const StoryBudgetSaveDataSchema = StoryBudgetSaveSchema
/** docketship#303: the daily status review's setting and its newest reports. */
const StatusReviewSettingSchema = z.object({ enabled: z.boolean().describe('True when the hub runs the review each day'), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).describe('The UTC time of day the review runs, HH:MM') })
const StatusReviewSaveSchema = z.strictObject(StatusReviewSettingSchema.shape)
const StallSchema = z.object({
  kind: z.enum(['owner-blocker', 'stale-review', 'checks-disagree', 'ready-no-thread', 'needs-approval', 'start-failed', 'thread-outlives-subject', 'thread-superseded', 'thread-ended-silent', 'owner-step-waiting', 'after-merge-step']),
  subject: z.string().describe('The subject key of the story or PR the stall sits on'),
  threadId: z.string().optional().describe('The thread a thread kind is about; absent on an owner step no thread carries'),
  repair: z.enum(['settle', 'restart', 'review', 'retry']).optional().describe('The repair that clears it; the review makes every one but `restart`'),
  headSha: z.string().optional().describe('The PR head a stale-review stall names'),
  failure: z.string().optional().describe('The failure code of a start-failed launch'),
  held: z.number().int().optional().describe('How many open stories an owner-blocker holds'),
  since: z.string().optional().describe('The instant (ISO) an owner step began to wait; set on owner-blocker, owner-step-waiting and after-merge-step'),
  detail: z.string(),
  clears: z.string().describe('The hub verb or owner step that clears the stall'),
})
const RepairResultSchema = z.object({
  repair: z.enum(['settleFinished', 'settleReplaced', 'restartReview', 'retryStart']),
  subject: z.string(),
  threadId: z.string().optional(),
  result: z.enum(['repaired', 'skipped', 'failed', 'capped', 'left']).describe('`left` is a repair a cap left for the next run'),
  detail: z.string(),
})
/** docketship#405: one night of the eval harness: each case's score next to the last scored night's, or a night with no score and its reason. */
const EvalNightSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('scored'),
    costUsd: z.number(),
    cases: z.array(z.object({ id: z.string(), passed: z.number().int(), conclusive: z.number().int(), previous: z.object({ passed: z.number().int(), conclusive: z.number().int() }).nullable().describe('The score on the last night that scored this case; null when there is none') })),
  }),
  z.object({ kind: z.literal('no-score'), reason: z.string().describe('Why the night has no score: a run that failed or ended with every trial inconclusive') }),
])
const StatusReviewReportSchema = z.discriminatedUnion('kind', [
  z.object({ dueAt: z.string(), kind: z.literal('report'), stalls: z.array(StallSchema), repairs: z.array(RepairResultSchema).default([]).describe('Each repair the run made or left, with its result'), stories: z.array(z.string()).default([]).describe('The URL of each docketship story the run filed'), evals: EvalNightSchema.optional().describe('The night\'s eval scores; absent while the hub runs no evals') }),
  z.object({ dueAt: z.string(), kind: z.literal('skipped'), error: z.string() }),
])
const StatusReviewViewSchema = StatusReviewSettingSchema.extend({
  defaults: StatusReviewSettingSchema,
  reports: z.array(StatusReviewReportSchema).describe('The newest reports, newest first'),
})
/** docketship#350: how long a thread's preview servers stay up once the thread is quiet. */
const ServerStopSettingSchema = z.strictObject({
  minutes: z.number().int().min(1).max(SERVER_STOP_MAX.minutes).describe('Quiet minutes before the preview servers of an ordinary thread stop'),
  pinnedHours: z.number().int().min(1).max(SERVER_STOP_MAX.pinnedHours).nullable().describe('Quiet hours before the preview servers of a pinned thread stop; null: never'),
})
const ServerStopViewSchema = ServerStopSettingSchema.extend({ defaults: ServerStopSettingSchema })
/** docketship#2347: what the setup page shows. */
const SetupViewSchema = z.object({
  github: z.object({ ok: z.boolean(), login: z.string().nullable(), problem: z.string().nullable() }).describe('Whether the hub machine is signed in to GitHub, and as whom'),
  githubApp: z.boolean().describe('Whether the hub holds a usable GitHub App key; false: the hub reads every repo through the gh login'),
  hubOnly: z.boolean().describe('Whether the hub machine runs no agent of its own (`setup --hub-only`); a T3 machine joins it with a pairing code'),
  machines: z.array(z.object({ id: z.string(), label: z.string(), connected: z.boolean() })).describe('Each machine whose agent reported to the hub, connected ones first'),
  defaults: z.object({ machineMaxThreads: z.number(), machineAutostartsPerHour: z.number(), storyBudget: StoryBudgetLimitsViewSchema }).describe('The values each limit field resets to'),
  models: z.object({
    table: ModelSelectTableSchema.describe('The model table with each cell T3 does not list replaced by a model it does'),
    changed: z.array(z.string()).describe('Each replaced cell as `tier/lane`'),
    providers: z.number().int().describe('How many providers T3 reports'),
  }),
  repos: z.array(z.object({ repo: z.string(), watching: z.boolean(), inRegistry: z.boolean() })).describe('Every registry repo, then each of the signed-in user\'s GitHub repos the registry does not list, with whether `autostart:repos` lists it and whether the registry does'),
  reposProblem: z.string().nullable().describe('Why `gh repo list` (for the user or for one organisation) gave no GitHub repos, or null'),
  completedAt: z.string().nullable().describe('When Go last ran, or null'),
})
const SetupGoDataSchema = z.strictObject({ repos: z.array(z.string().min(1)).min(1) })
const SetupPairDataSchema = z.strictObject({ hubUrl: z.string().min(1).describe('The http or https URL the other machine reaches this hub at: a LAN address, a tailnet name or a public HTTPS URL') })
const SetupPairResultSchema = z.object({ code: z.string(), expiresAt: z.string().describe('When the code stops working: 15 minutes after it was issued'), command: z.string().describe('The command to run on the other machine') })
const SetupGoResultSchema = z.object({ ok: z.literal(true), watching: z.array(z.string()), completedAt: z.string() })
/** docketship#2350 (reqts/first-run-walkthrough.md): the first-run walkthrough on the home page. */
const WalkthroughStorySchema = z.object({
  repo: z.string().describe('The repo the sample was filed on, in the registry\'s spelling'),
  number: z.number().int().describe('The sample story\'s issue number'),
  url: z.string(),
  epicNumber: z.number().int(),
  epicUrl: z.string(),
  filedAt: z.string(),
})
const WalkthroughViewSchema = z.object({
  offer: z.boolean().describe('True when `setup:completed-at` is set and the walkthrough was not dismissed'),
  repos: z.array(z.string()).describe('The repos the setup page watches (`autostart:repos`): the ones the sample may be filed on'),
  sample: z.object({ epicTitle: z.string(), storyTitle: z.string() }).describe('The titles of the two issues `file` files'),
  story: WalkthroughStorySchema.nullable().describe('The recorded sample story, or null before `file` ran'),
  stage: z.enum(['filed', 'ready', 'running', 'pr-open', 'done']).nullable().describe('Where the story stands, read from its row; null with no story'),
  label: z.string().nullable().describe('The label of the story\'s row (or its PR\'s row at `pr-open`)'),
  prUrl: z.string().nullable().describe('The open PR that closes the story, or null'),
})
const WalkthroughFileDataSchema = z.strictObject({ repo: z.string().min(1).describe('A repo the setup page watches, as `owner/repo` in any case') })
const WalkthroughFileResultSchema = z.object({ story: WalkthroughStorySchema })
const ModelSelectSaveSchema = z.object({
  threshold: z.number().min(0).max(100).optional(),
  overflow: z.boolean().optional(),
  accounts: z.record(z.string(), z.string().min(1)).optional(),
  kinds: z.record(z.string(), z.enum(['coding', 'general'])).describe('docketship#5100: owner/repo (any case) -> coding | general. A kind:general or kind:coding label on the issue wins over this entry').optional(),
  table: z.record(z.string(), z.record(z.string(), SelectedModelSchema)).optional(),
})
const ModelSelectSavedSchema = ModelSelectViewSchema.extend({ warnings: z.array(z.string()).describe('A model the provider catalog does not list; the override is saved anyway') })
/** docketship#4092: one repo's `auto_merge` and `risk`. */
const CeilingGateSchema = z.object({ auto_merge: z.boolean(), risk: z.string() })
const PolicyCeilingViewSchema = z.object({
  ceiling: z.object({ auto_merge: z.boolean().optional(), risk: z.string().optional() }).describe('The default config\'s `ceiling`; a key it does not set is absent'),
  repos: z.array(z.object({ repo: z.string(), declared: CeilingGateSchema.describe('What the registry entry and the repo file resolve to before the ceiling'), effective: CeilingGateSchema.describe('The values in force'), capped: z.boolean().describe('True when the ceiling changed `auto_merge` or `risk`') })),
})
const RecurringQuerySchema = z.strictObject({ repo: z.string().min(1).describe('One repo as `owner/name`, matched without regard to case') })
const RecurringViewSchema = z.object({
  repo: z.string(),
  entries: z.array(z.object({
    id: z.string(),
    cron: z.string().describe('Five fields, UTC'),
    title: z.string(),
    nextDue: z.string().nullable().describe('The next instant the cron matches; null for a cron that never matches'),
    last: z.object({ kind: z.enum(['filed', 'skipped-open-duplicate', 'skipped']), dueAt: z.string(), issue: z.number().int().optional().describe('The issue filed, or the open one that made the hub skip'), error: z.string().optional() }).nullable().describe('The result at the newest due instant the hub recorded; null when it recorded none'),
  })),
})
const AutostartReposViewSchema = z.object({
  set: z.boolean().describe('False when `autostart:repos` is unset and policy alone decides'),
  repos: z.array(z.object({ repo: z.string(), position: z.number().int(), max: z.number(), labels: z.array(z.string()), running: z.number().int(), backlog: z.object({ open: z.number().int(), max: z.number() }).nullable().describe('The open story PRs and `autostart.pr_backlog_max` while the count is over the cap, which starts no story in the repo; null otherwise') })),
})
const AutostartReposSaveSchema = z.strictObject({ repos: z.array(z.string()).describe('`owner/repo` names in start order') })
const TemplateActionSchema = z.enum(['start', 'answer', 'review', 'unblock', 'thread', 'wake', 'reconfirm', 'verify', 'define', 'repro'])
const TemplatesQuerySchema = z.strictObject({ project: z.string().optional().describe('A registry project path; its repo\'s committed templates are the second layer') })
const TemplatesViewSchema = z.object({
  repo: z.string().nullable(),
  templates: z.array(z.object({ action: TemplateActionSchema, label: z.string(), source: z.string(), text: z.string(), variables: z.array(z.object({ kind: z.enum(['issue', 'pr', 'any']), names: z.array(z.string()), some: z.array(z.string()).optional() })) })),
})
const TemplateSaveSchema = z.strictObject({ action: TemplateActionSchema, text: z.string().describe('The personal copy; not empty') })
const TemplateRemoveSchema = z.strictObject({ action: TemplateActionSchema })
const SavedViewBodySchema = z.strictObject({
  name: z.string().trim().min(1),
  view: z.string().nullable(),
  viewEpic: z.string().nullable(),
  groupBy: z.enum(['state', 'epic', 'deps']),
  sort: z.strictObject({ key: z.enum(['id', 'age', 'state']), dir: z.enum(['asc', 'desc']) }).nullable(),
  filter: z.string(),
  needsMe: z.boolean().optional(),
  oldestFirst: z.boolean().optional(),
})
const ListedViewSchema = SavedViewBodySchema.extend({ source: z.enum(['personal', 'shared']) })
const ViewsViewSchema = z.object({ views: z.array(ListedViewSchema) })
const ViewRemoveSchema = z.strictObject({ name: z.string().min(1), source: z.enum(['personal', 'shared']).optional().describe('Default: personal; a shared delete commits the default config') })
const ViewPublishSchema = z.strictObject({ name: z.string().min(1) })

/** The marker write an `issue-status` thread reports; the row log holds it as an `action` attempt. */
const MarkerWriteSchema = z.object({
  status: z.string().trim().min(1),
  reason: z.string().optional(),
  until: z.string().optional(),
  refs: z.array(z.string()).optional(),
  outcome: z.enum(['accepted', 'failed']),
  text: z.string().optional(),
})

/** The wall frame's supply block (`FrameSupply` in `src/frame/supply.ts`): counts and one timestamp, no title or body. */
const FrameSupplySchema = z.object({
  queue: z.number().describe('Stories autostart could start now, plus stories that wait only on blocked_by chains no human gates'),
  closesPerHour: z.number().describe('Story issues closed as completed over the last 7 days, per hour'),
  runwayH: z.number().nullable().describe('queue / closesPerHour to one decimal; null while nothing closed in the window'),
  dryAt: z.string().nullable().describe('ISO time the queue runs dry at the recent close rate; null with runwayH'),
  autostartFull: z.boolean().describe('True when the running thread count has reached the thread cap'),
  startsToday: z.object({ auto: z.number(), manual: z.number() }).describe('Launches since local midnight, split by autostart'),
  loadHold: z.string().optional().describe('docketship#2500: "Starts wait: load <n> is above <limit>" while the machine load is above its limit; absent otherwise'),
})
/** The wall frame's token outlook (`FrameTokens` in `src/tokens/outlook.ts`); account labels carry no email or org name. */
const FrameTokensSchema = z.object({
  accounts: z.array(z.object({ label: z.string(), leftPct: z.number().nullable(), resetAt: z.string().nullable(), lastSeenMin: z.number().nullable() })).nullable(),
  burnPctPerH: z.number().nullable(),
  tokensLastTo: z.string().nullable(),
  sevenDayWarning: z.boolean(),
})
/** The times stories closed as completed in the last 8 days; the wall frame's pace reads these and nothing else of an issue. */
const FrameClosesSchema = z.object({ closes: z.array(z.object({ closedAt: z.string() })) })
const FrameRecordSchema = z.enum(['supply', 'tokens', 'closes']).describe('`supply`: stories startable and the close rate. `tokens`: the `cswap list` outlook from the agents\' token samples (503 before one). `closes`: when stories closed as completed in the last 8 days')

/** The body of `GET /api/limits/usage` and the answer of `POST /api/limits:autostart` (the bridge's `limits` and `usage`): what runs now, the hour's autostarts and the stored thread limits. */
/** docketship#3517: `GET /api/limits/usage?machine=<name>` answers for that machine; absent is the hub machine. */
const LimitsUsageQuerySchema = z.strictObject({ machine: z.string().min(1).optional().describe('docketship#3517: a machine the hub lists (the `id` of an entry in `GET /api/setup-page` machines, or the hub machine); the body is that machine\'s usage. Absent is the hub machine') })
const LimitsUsageSchema = z.object({
  running: z.number().int(),
  autostartsLastHour: z.number().int().nullable(),
  limits: z.object({ machine: ThreadLimitBlockSchema.optional(), total: ThreadLimitBlockSchema.optional(), peerUrl: z.string().optional() }),
  host: z.string().describe('The machine whose `machine` block `limits` carries'),
  autostartsPerHourInForce: z.number().int().optional().describe('docketship#4934: the machine\'s hourly autostart rate in force; present only while it is below the saved rate because the Claude accounts\' weekly use runs ahead of pace'),
  usageReason: z.string().optional().describe('docketship#4934: why the rate is below the saved one, or why automation launches nothing; present only then'),
  usageHold: z.boolean().optional().describe('docketship#4934: true while every Claude account is at the launch cap and autostart, Fix, retry and cleanup launch nothing'),
})
const LimitsRecordSchema = z.enum(['usage']).describe('`usage`: running threads, the hour\'s autostarts and the stored limits')
const AutostartPauseDataSchema = z.strictObject({
  scope: z.enum(['machine', 'total']),
  machine: z.string().min(1).optional().describe('docketship#3321: with scope `machine`, the machine to pause or resume: any machine the hub lists (the `id` of an entry in `GET /api/setup-page` machines, or the hub machine); absent is the hub machine. Not allowed with scope `total`'),
  paused: z.boolean().describe('True pauses new autostarts from now; false resumes them'),
})

/** docketship#4082: one merge lane switch in force: the reason the PR rows show after `paused:` and when the switch was pressed. */
const LanePauseSchema = z.object({ reason: z.string(), at: z.string() })
const LaneToneSchema = z.enum(['green', 'blue', 'amber', 'red', 'gray'])
/** docketship#4086: one batch PR on the lane card. `actions` is the PR row's own list without `merge` and `merge-now`: a PR leaves a batch only through the lifecycle. */
const LanePrSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  tag: z.string().describe('The chip at the right of the row: `in batch`, `suspect`, `lands (prefix 2 green)`, `guilty: Fix thread`'),
  tagAt: z.string().optional().describe('ISO instant the tag names (a forming batch\'s `due`), for the page to print in the viewer\'s time zone'),
  tone: LaneToneSchema,
  actions: z.array(z.object({ op: z.string(), disabled: z.string().optional(), confirm: z.string().optional(), href: z.string().optional() })).describe('What the PR\'s row offers, from the server; the page derives none'),
})
const LaneBatchSchema = z.object({
  id: z.string(),
  base: z.string(),
  state: z.enum(['forming', 'testing', 'green', 'landing', 'bisecting']),
  tone: LaneToneSchema,
  since: z.string().describe('When the batch entered its state'),
  prs: z.array(LanePrSchema),
  branch: z.string().optional().describe('The candidate branch `docketship/batch/<id>`'),
  candidateSha: z.string().optional(),
  baseSha: z.string().optional(),
  deadline: z.string().optional().describe('ISO instant: the form deadline while forming, the test deadline while testing or bisecting'),
  checks: z.array(z.object({ name: z.string(), state: z.enum(['passed', 'running', 'queued', 'failed']) })).describe('One entry per `checks.batch` name while the batch tests its candidate, from the hub\'s last read; empty otherwise'),
  progress: z.number().optional().describe('Share of the required checks that passed, 0 to 1'),
  bisect: z.object({ greenPrefix: z.number().int(), redPrefix: z.number().int(), probe: z.number().int(), redAt: z.string(), rounds: z.number().int(), steps: z.array(z.object({ label: z.string(), kind: z.enum(['ok', 'bad', 'now']) })) }).optional().describe('Set while the batch bisects: the green and red prefixes, the probe running, and a step for each'),
  guilty: z.number().int().optional().describe('The PR a bisect blamed, once it did'),
  outcome: z.string().optional(),
})
const LaneSchema = z.object({
  repo: z.string(),
  paused: z.object({ scope: z.enum(['repo', 'workspace']), reason: z.string(), at: z.string() }).nullable().describe('The repo\'s switch, else the workspace\'s; null when the lane is not paused'),
  frozen: z.object({ until: z.string(), reason: z.string() }).nullable().describe('The `merge_freeze` window in force now, or null'),
  checks: z.array(z.string()).describe('The `checks.batch` names a candidate must pass'),
  formWindowMs: z.number(),
  testTimeoutMs: z.number(),
  batches: z.array(LaneBatchSchema).describe('The open batches: forming, testing, green, landing, bisecting'),
  waiting: z.number().int().optional().describe('PRs eligible for the lane (auto PR rows of the repo) that sit in none of its open batches; the v2 status line\'s "M PRs waiting"'),
})
const MergeLaneViewSchema = z.object({
  lanes: z.array(LaneSchema).describe('docketship#4086: one lane per repo that batches or holds an open batch, sorted by repo'),
  workspace: LanePauseSchema.nullable().describe('The switch that holds every repo\'s lane, or null when it is not pressed'),
  repos: z.array(z.object({ repo: z.string(), reason: z.string(), at: z.string() })).describe('Each repo whose own switch is pressed, sorted by repo'),
})

/** docketship#2610: one repair the hub made (`heal:<invariant>` record), as the page's list shows it. */
const HealEntrySchema = z.object({
  invariant: z.string(),
  subject: z.string().describe('The row or record the repair acted on'),
  repair: z.string(),
  key: z.string().nullable().describe('The cause that broke the invariant, from the record\'s key'),
  reversal: z.string().describe('How to undo the repair'),
  story: z.string().nullable().describe('The URL of the defect story the invariant filed, or null'),
  at: z.string(),
})
/** The body of `GET /api/hub-resource/heap` (docketship#3986): the hub process's own memory figures. */
const HeapReadingSchema = z.object({
  uptimeSeconds: z.number().int().describe('Whole seconds since the hub process started'),
  heapUsedBytes: z.number().int().describe('V8 heap in use; read after one garbage collection when `gc=true`'),
  heapTotalBytes: z.number().int().describe('V8 heap committed'),
  rssBytes: z.number().int().describe('Resident set size of the hub process'),
  collectMs: z.number().int().optional().describe('docketship#4360: milliseconds the last-resort collection took; present only after `gc=last-resort`'),
})
const HubResourceRecordSchema = z.enum(['heap']).describe('`heap`: the hub\'s own heap figures')

/** The body of `GET /api/doctor` (docketship#2610): the hub's self-heal repairs. */
const DoctorSchema = z.object({
  asOf: z.string(),
  heal: z.object({
    windowDays: z.number().int().describe('The window `byInvariant` counts over'),
    byInvariant: z.record(z.string(), z.number().int()).describe('Repairs per invariant over `windowDays`; a story filing is not a repair'),
    entries: z.array(HealEntrySchema).describe('The repairs of the last 24 h, newest first'),
  }),
})

/** docketship#2951: `GET /api/env`, the picker home's environment state (reqts/picker-home-redesign.md piece 2 items 1 to 3). */
const PaceStateSchema = z.enum(['ok', 'off', 'learning'])
const EnvViewSchema = z.object({
  owner: z.object({ login: z.string(), name: z.string() }).describe('The owner of this install, from the config (or `gh api user` at boot); page strings and briefs name `owner.name`'),
  machines: z.array(z.object({
    machine: z.string(),
    state: z.enum(['ok', 'hot']).describe('`hot` when loadOne exceeds maxLoad, the test that holds launches'),
    loadOne: z.number(),
    maxLoad: z.number().nullable(),
    cores: z.number(),
    loadPerCore: z.number(),
    cpuBusy: z.number().nullable().describe('The share of CPU time not idle, 0 to 1, that the agent reported (the reading launches admit on); null when it sent none'),
    freeMemoryPct: z.number().nullable(),
    slots: z.object({ total: z.number().int(), busy: z.number().int(), reserved: z.number().int().describe('Open slots kept for the owner\'s own threads'), waiting: z.number().int().describe('docketship#3446: parked threads, each waiting on the owner with its run stopped; they are outside `busy`') }).nullable().describe('Null for a machine with no maxThreads'),
  })),
  reserveSlots: z.number().int(),
  chips: z.array(z.object({
    id: z.enum(['merges', 'stories', 'epics']),
    label: z.string(),
    state: PaceStateSchema.describe('`learning` under 7 days of history or a normal of 0; `off` outside 10% of the 14-day median'),
    deltaPct: z.number().nullable(),
    today: z.number().describe('The count so far on the judged day (today, UTC, up to the hub\'s clock)'),
    normal: z.number().describe('The median of the 14 days before it, each counted up to the same time of day (docketship#5327)'),
    day: z.string().describe('The judged day, YYYY-MM-DD UTC: today (docketship#5327)'),
  })),
  ci: z.array(z.object({ repo: z.string(), deltaMin: z.number(), lastWeekMin: z.number(), thisWeekMin: z.number() })).describe('Repos whose weekly median CI run time moved at least 10% and 1 minute'),
  releases: z.array(z.object({ repo: z.string(), blocker: z.string() })).describe('Repos with merges waiting on develop whose release is held, each with the check that holds it (docketship#2956)'),
  develop: z.array(z.object({ repo: z.string(), sha: z.string().describe('The full commit sha of develop\'s head, from the mirror\'s last work read') })).describe('docketship#3489: develop\'s head per served repo that has one in the mirror; the home\'s "Why isn\'t it live?" card compares the live build with it'),
  series: z.object({
    days: z.array(z.string()).describe('docketship#5083: the 14 complete UTC days ending the day before the judged day (`chips[].day`), `YYYY-MM-DD`, oldest first'),
    repos: z.array(z.object({
      repo: z.string(),
      prs: z.array(z.number().int()).describe('PRs merged into the repo\'s default branch on each day of `days`'),
      issues: z.array(z.number().int()).describe('Stories closed as completed on each day of `days`'),
    })).describe('One entry per repo with a PR or a closed story in the window, or listed in `workLeft.repos`, in name order; the repo choice narrows it'),
  }).describe('docketship#5083: the 14-day daily series behind the home\'s By repo sparklines and Moving chart'),
  workLeft: z.object({
    days: z.number().int().nullable().describe('Open stories in the owner-written epics × the growth factor ÷ stories done per day, rounded; null when no story was done per day'),
    estimate: z.boolean().describe('True while a repo with open stories has fewer than 3 closed epics with a Build record, so its growth factor is 1.0'),
    addEpicBy: z.string().nullable().describe('The UTC date the work runs out, YYYY-MM-DD: by when to add an epic to keep slots full; null with no days'),
    epics: z.array(z.object({ epic: z.string(), title: z.string(), days: z.number().int() })).describe('Each open the owner-written epic in priority order, with the day it finishes at the same pace'),
    repos: z.array(z.object({ repo: z.string(), open: z.number().int().describe('Open stories in the repo\'s open owner-written epics'), outside: z.number().int().optional().describe('Open issues in no open epic: not an epic, a bug (label `bug`) or a `standing` issue (reqts/adopt-orphan-issues.md)') }).passthrough()).optional().describe('One row per repo the runner reads, with its own pace'),
  }),
})

/** The body of `GET /api/system/activity`: each machine's once-a-minute running-thread counts and thread events, from the shared `activity` stream the agents append to. */
const ActivitySchema = z.object({
  machines: z.array(z.object({ host: z.string(), points: z.array(z.object({ t: z.number(), running: z.number() })), events: z.array(z.object({ t: z.number(), kind: z.enum(['opened', 'closed', 'paused']) })) })),
  expected: z.array(z.string()).describe('The machines whose agent is connected'),
})
/** #3318: `GET /api/runway`. The projections are `projectRunway`'s (#3317); an account label is the owner's alias or `Account N`, and no email is in the body. */
const RunwayExhaustionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('in'), hours: z.number(), at: z.string(), label: z.string() }),
  z.object({ kind: z.literal('steady') }),
  z.object({ kind: z.literal('out') }),
  z.object({ kind: z.literal('lasts past reset'), resetAt: z.string() }),
  z.object({ kind: z.literal('unknown') }),
])
const RunwayThrottleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('throttled'), inHours: z.number(), until: z.string().nullable(), label: z.string() }),
  z.object({ kind: z.literal('after reset') }),
  z.object({ kind: z.literal('steady') }),
  z.object({ kind: z.literal('unknown') }),
])
const RunwayQuerySchema = z.strictObject({ series: z.literal('24h').optional().describe('`24h` adds each account\'s 7-day readings of the last 24 hours to `series`, one per 5 minutes at most (288 points); absent leaves `series` empty') })
export const RunwayResponseSchema = z.object({
  accounts: z.array(z.object({
    key: z.string().describe('The account\'s stable id across machines: a salted hash of the signed-in email and workspace for a Claude account, of the key\'s identity for OpenRouter; holds no part of an email'),
    label: z.string().describe('The owner\'s alias for the account (`usage.aliases`), else `<plan> account <n>`, for example `Ultra account 1`'),
    kind: z.enum(['claude-subscription', 'openrouter', 'antigravity']).describe('A Claude subscription read from T3, an OpenRouter key, or an Antigravity quota pool'),
    sources: z.array(z.object({ machineId: z.string(), instanceId: z.string() })).describe('The machines and T3 provider instances that read the account; the first holds the reading the windows show. Empty for OpenRouter'),
    usdLeft: z.number().nullable().describe('Dollars left in the period of an OpenRouter key\'s newest reading; null for a Claude account, and for a reading stored before the field existed'),
    windows: z.array(z.object({ name: z.enum(['5h', '7d', '7d-model', 'week-allowance']), label: z.string().optional(), usedPct: z.number(), resetAt: z.string().nullable() })).describe('The windows of the newest reading'),
    projection: z.object({
      used7dPct: z.number(),
      launches: RunwayExhaustionSchema.describe('When the 7-day window reaches the account\'s launch cap (70 until `reserve.measured`, then 100 minus the owner\'s reserve)'),
      interactive: RunwayExhaustionSchema.describe('When the 7-day window reaches 100'),
      throttle: RunwayThrottleSchema.describe('Whether the 5-hour window throttles before its reset'),
      inputs: z.object({ slope7dPctPerH: z.number().nullable(), readings7d: z.number().int(), slope5hPctPerH: z.number().nullable(), readings5h: z.number().int(), windowMinutes: z.number() }).describe('What the projection was fitted from'),
    }).nullable().describe('Null for an account with no 7-day reading'),
  })),
  signInProblems: z.array(z.object({ machineId: z.string(), instanceId: z.string(), message: z.string().nullable() })).describe('T3 Claude instances that are not signed in, by machine and instance id with T3\'s message; they are in no account'),
  providers: z.array(z.object({ machineId: z.string(), instanceId: z.string(), driver: z.string(), name: z.string(), status: z.string().nullable(), message: z.string().nullable() })).describe('Every enabled T3 provider instance besides the Claude logins, by machine, with T3\'s state (ready, warning, error) and message (the owner, 2026-11-25)'),
  machineProblems: z.array(z.object({ machineId: z.string(), message: z.string() })).describe('The machines whose T3 report is missing or stale (agent not connected, or no report for 15 minutes), with why; their sources are an error, not a drop-out (the owner, 2026-11-25)'),
  reserve: z.object({
    windowDays: z.literal(14).describe('The days of per-thread usage the average runs over'),
    dataDays: z.number().int().describe('Days between the oldest stored turn and now, at most 14; 0 with no thread usage'),
    measured: z.boolean().describe('True once 14 days of thread usage exist; each launch cap is 100 minus the reserve only then, and 70 before'),
    accounts: z.array(z.object({
      key: z.string().describe('The account key, as in `accounts[].key`'),
      label: z.string(),
      ownerDailyPct: z.number().nullable().describe('the owner\'s average daily use of the account over the last 14 days, in percent of its week: his tokens a day times the account\'s percent per token (its used percent over the tokens of every thread on it since its window began). Null when the account has no reading or no thread tokens in its window to calibrate against'),
      reservePct: z.number().nullable().describe('`ownerDailyPct` times the days to the account\'s weekly reset; null when `ownerDailyPct` is null'),
      launchCap: z.number().describe('The account\'s launch cap: 100 minus `reservePct` (never below 0) while `measured`, else 70'),
      resetAt: z.string().nullable().describe('When the account\'s 7-day window resets'),
    })).describe('One entry per Claude subscription account with a 7-day reading'),
  }).describe('the owner\'s measured daily burn and the reserve it sets on each account\'s launch cap (docketship#5026); a thread counts as the owner\'s unless its launch record carries `autostart`'),
  pool: z.object({
    launches: RunwayExhaustionSchema,
    interactive: RunwayExhaustionSchema,
    throttle: RunwayThrottleSchema,
    inputs: z.object({ slope7dPctPerH: z.number().nullable(), slope5hPctPerH: z.number().nullable(), windowMinutes: z.number(), accountsWithoutBurn: z.array(z.string()) }),
  }),
  openrouter: z.object({
    kind: z.enum(['in', 'steady', 'lasts past reset', 'unknown']),
    usdLeft: z.number(),
    allowanceUsd: z.number().describe('The week\'s allowance in dollars: the key\'s spend this week plus `usdLeft`'),
    usdPerHour: z.number().nullable(),
    hours: z.number().nullable(),
    label: z.string(),
  }).nullable().describe('Null when the hub has no OpenRouter weekly budget'),
  series: z.record(z.string(), z.array(z.tuple([z.number(), z.number()]))).describe('By account key: `[epoch ms, 7-day used percent]`, oldest first, at most 288 points, none older than 24 hours'),
})
// docketship#2361: machine-local facts and the setup writes. The agent on the machine answers each; the bodies are the bridge routes' (`src/onboard/routes.ts`, `src/app/page-routes.ts`).
const MachineRecordSchema = z.enum(['t3-theme', 'host-appearance', 'tailnet-access', 'theme-setup']).describe('`t3-theme`: the theme T3 reports. `host-appearance`: the Mac\'s light or dark setting. `tailnet-access`: the addresses another tailnet device opens the picker at. `theme-setup`: when the saved T3 theme report arrived')
const MachineRecordResultSchema = z.union([
  z.object({ theme: z.string().nullable() }).describe('`t3-theme`'),
  z.object({ appearance: z.enum(['light', 'dark']).nullable() }).describe('`host-appearance`'),
  z.object({ state: z.enum(['ready', 'tailscale-stopped', 'no-serve-mapping', 'host-not-allowed']), bridgePort: z.number().int(), addresses: z.array(z.object({ kind: z.enum(['ip', 'hostname']), origin: z.string() })), missingAllowedHosts: z.array(z.string()) }).describe('`tailnet-access`'),
  z.object({ reportedAt: z.string().nullable() }).describe('`theme-setup`'),
])
const MachineNoDataSchema = z.object({}).passthrough()
const MachineIdSchema = z.string().min(1).describe('The machine id its agent reports (the `id` of an entry in `GET /api/setup-page` machines)')
const MachineStatusSchema = z.object({ machineId: z.string(), connected: z.boolean(), tokens: z.number().int().min(0).describe('How many agent tokens a pairing code redeemed for this machine and the hub still accepts') })
const MachineJourneyDataSchema = z.object({
  ref: z.string().regex(/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/).describe('The journey, `<feature>/<name>`, as `verify/features/` names it'),
  sha: z.string().regex(/^[0-9a-f]{40}$/).describe('The commit to check out, build and run the journey at; the machine must hold it'),
})
const MachineJourneyResultSchema = z.object({
  ref: z.string().describe('The journey that ran'),
  sha: z.string().regex(/^[0-9a-f]{40}$/).describe('The commit the run\'s scratch checkout held'),
  ok: z.boolean().describe('True when every step of the journey held on the sandbox page'),
  detail: z.string().describe('The failing step and what the page showed; the passing step list when ok'),
  ms: z.number().describe('The run\'s time in ms, queue time excluded'),
  buildMs: z.number().describe('The build\'s time in ms; 0 for a run that reused its sha\'s build'),
})
const MachineProbeResultSchema = z.object({
  machineId: z.string(),
  reachable: z.boolean().describe('True when the machine\'s agent answered the probe in time'),
  lastSeenAgeS: z.number().int().min(0).nullable().describe('Seconds since the hub last received a message from the machine\'s agent (the probe\'s own reply counts); null when the hub has no time for the machine'),
  t3: z.enum(['ok', 'error']).nullable().describe('`ok` when T3 on the machine answered its host-resource read; null when the agent did not answer'),
  load: z.number().nullable().describe('The machine\'s 1-minute load average; null when the agent did not answer'),
  freeMemMb: z.number().nullable().describe('Free memory on the machine in MB; null when the agent did not answer'),
})
const MachineRevokeResultSchema = z.object({ machineId: z.string(), tokens: z.number().int().min(0).describe('How many agent tokens were deleted'), disconnected: z.boolean().describe('True when a socket of the machine was ended') })
const ThemeSyncResultSchema = z.object({ threadId: z.string() })
const SessionIdSchema = z.string().min(1).describe('The `id` of an entry in `GET /api/sessions`: the SHA-256 digest of the session id the browser\'s cookie carries')
const SessionViewSchema = z.object({
  id: SessionIdSchema,
  createdAt: z.string().describe('ISO time of the sign-in'),
  lastSeenAt: z.string().describe('ISO time of the session\'s latest request, to the minute'),
  userAgent: z.string().describe('The `User-Agent` the sign-in sent, cut at 300 characters; empty when it sent none'),
  method: z.string().describe('How the owner signed in: `password` or `passkey`'),
  current: z.boolean().describe('True for the session whose cookie made this request; always false for a bearer token'),
})
const SessionsViewSchema = z.object({ sessions: z.array(SessionViewSchema) })
const ApiTokenIdSchema = z.string().min(1).describe('The `id` of an entry in `GET /api/api-tokens`: the SHA-256 digest of the token')
const ApiTokenScopeSchema = z.enum(['read', 'write']).describe('`read` reaches the GET routes; `write` also reaches the verbs and writes. Neither reaches the installation token route or the credential routes (docs/security.md)')
const ApiTokenViewSchema = z.object({ id: ApiTokenIdSchema, name: z.string(), scope: ApiTokenScopeSchema, createdAt: z.string().describe('ISO time the token was created') })
const ApiTokensViewSchema = z.object({ tokens: z.array(ApiTokenViewSchema) })
const ApiTokenCreateDataSchema = z.object({ name: z.string().trim().min(1).max(80).describe('What the token is for, such as the script or machine that holds it'), scope: ApiTokenScopeSchema })
const ApiTokenCreatedSchema = ApiTokenViewSchema.extend({ token: z.string().describe('The token text. Shown in this answer only; the hub keeps its digest') })
const ApiTokenRevokeResultSchema = z.object({ id: ApiTokenIdSchema, revoked: z.literal(true) })
const SessionRevokeResultSchema = z.object({ id: SessionIdSchema, revoked: z.literal(true) })

const SetupStepSchema = z.looseObject({ id: z.enum(['who', 'machine', 'repos', 'repo-setup', 'events', 'first-view']), title: z.string(), runsIn: z.enum(['cli', 'page']), detection: z.looseObject({ status: z.enum(['done', 'gap', 'blocked']) }) })
const SetupStateSchema = z.object({
  steps: z.array(SetupStepSchema),
  resumeAt: z.string().nullable().describe('The first step with a gap, or a blocked step among steps 1 to 4; null when nothing is left to ask'),
  tiers: z.record(z.string(), z.number().int()).describe('Each registry repo\'s event tier (1 relay, 3 polling)'),
  signIn: z.object({ pending: z.boolean(), error: z.string().nullable() }),
})
const SetupReposDataSchema = z.object({ repos: z.array(z.string().min(1)).min(1) })
const SetupReposResultSchema = z.object({ added: z.array(z.string()) })
const SetupRepoSetupDataSchema = z.object({ rows: z.array(z.object({ repo: z.string().min(1), label: z.boolean(), epic: z.object({ doneWhen: z.string().min(1) }).optional() })) })
const SetupRepoSetupResultSchema = z.object({ results: z.array(z.object({ repo: z.string(), ok: z.boolean(), message: z.string().optional(), labelCreated: z.boolean().optional(), epicUrl: z.string().optional() })) })
const SetupChoiceDataSchema = z.object({ declinedApp: z.string().min(1).optional(), untracked: z.string().min(1).optional() })
const SetupSignInResultSchema = z.object({ verificationUri: z.string(), userCode: z.string() })
const SetupFirstViewResultSchema = z.object({ view: z.literal('needs-me'), url: z.string() })

// docketship#4070: a lesson one thread learned, stored in the hub's SQLite (reqts/lessons.md).
const LessonIdSchema = z.string().regex(/^L-[1-9][0-9]*$/).describe('A lesson id: `L-` and the row\'s decimal rowid, such as `L-41`')
const LessonStoredStateSchema = z.enum(['proposed', 'active', 'promoting', 'promoted', 'superseded', 'retired']).describe('The stored state. `promotable` is derived from `active` plus the counters and never stored')
const LessonSchema = z.object({
  id: LessonIdSchema,
  text: z.string().describe('The lesson: one imperative sentence of 1 to 240 characters. Never edited'),
  title: z.string().describe('The line a brief lists. Never edited'),
  repo: z.string().describe('`owner/repo`, or `*` for a cross-repo lesson. Never edited'),
  paths: z.array(z.string()).describe('Globs the lesson applies to. Never edited'),
  source: z.unknown().describe('Where the lesson came from: `{thread, pr, run}` or `{file, heading}`. Never edited'),
  state: LessonStoredStateSchema,
  seen: z.number().int().min(1).describe('How many times a POST named this text in this repo'),
  helped: z.number().int().min(0),
  harmed: z.number().int().min(0),
  supersedes: z.string().nullable().describe('The id of the lesson this one replaced; null for none'),
  supersededBy: z.string().nullable().describe('The id of the lesson that replaced this one; null until it is superseded. A replacement can be an existing lesson that a contradicting add repeated'),
  createdAt: z.number().int().describe('Insert time, epoch milliseconds'),
  lastUsedAt: z.number().int().nullable().describe('When a brief last carried or a thread last fetched it; null before the first use'),
  deadlineAt: z.number().int().nullable().describe('The next per-row deadline, epoch milliseconds; null for none'),
  retiredWhy: z.enum(['harmed', 'idle', 'owner']).nullable().describe('Why the lesson was retired; null for a lesson that is not retired, or one a PATCH retired'),
  distinctStories: z.number().int().min(0).describe('The distinct stories whose clean merge credited `helped`'),
  promoteAfter: z.object({ helped: z.number().int().min(1), stories: z.number().int().min(1) }).describe('The helped credits and distinct stories the lesson needs for its Promote card: its repo\'s `lesson_promote_after` policy, else 5 and 3'),
  promotion: z.object({
    pr: z.object({ repo: z.string(), number: z.number().int(), url: z.string() }),
    rulePath: z.string(),
    since: z.number().int().describe('When Promote last ran, epoch milliseconds'),
    outcome: z.enum(['open', 'merged', 'closed']),
  }).nullable().describe('The rule PR a Promote opened; null before the first Promote'),
  launch: z.object({
    threadId: z.string().nullable().describe('Null when every launch of the thread failed'),
    rulePath: z.string(),
    branch: z.string(),
    since: z.number().int().describe('When the thread was launched, epoch milliseconds'),
    deadline: z.number().int().describe('A lesson with no rule PR at this instant shows its Promote card, epoch milliseconds'),
  }).nullable().describe('The one promote thread the hub started for the lesson with no press; null for a lesson it started none for'),
  carriedBy: z.array(z.object({ story: z.string(), threadId: z.string() })).optional().describe('The briefs that carried the lesson, by story subject key and thread; only on `?carried=true`'),
})
const LessonPromoteResultSchema = LessonSchema.extend({ pr: z.object({ repo: z.string(), number: z.number().int(), url: z.string() }), rulePath: z.string() })
const LessonVerbDataSchema = z.strictObject({})
const LessonsQuerySchema = z.strictObject({
  repo: z.string().min(1).optional().describe('Only lessons of this repo (compared as given; `*` names the cross-repo lessons)'),
  state: LessonStoredStateSchema.optional(),
  carried: z.literal('true').optional().describe('Only lessons a launch brief carried, each with `carriedBy`'),
  $limit: z.coerce.number().int().min(0).optional(),
  $skip: z.coerce.number().int().min(0).optional(),
})
const LessonCreateDataSchema = z.strictObject({
  text: z.string().trim().min(1).max(240).describe('The lesson, 1 to 240 characters. A second POST of the same text and repo adds 1 to `seen` and answers the stored row'),
  repo: z.string().trim().min(1).describe('`owner/repo`, or `*`'),
  title: z.string().trim().min(1).max(240).optional().describe('The brief\'s line; default: the text'),
  paths: z.array(z.string().min(1)).optional().describe('Globs; default none'),
  source: z.unknown().optional().describe('Where the lesson came from; default `{}`'),
  state: LessonStoredStateSchema.optional().describe('Default `proposed`'),
})
const LessonPatchDataSchema = z.looseObject({ state: LessonStoredStateSchema })
const LessonFetchDataSchema = z.strictObject({ threadId: z.string().min(1).max(300).optional().describe('The thread that reads the lesson; absent, the `fetched` event names none') })

/** The schemas one service method declares. `query` is for `find` (and for a `get` that takes one), `data` for a custom method, `idSchema` for `get`. */
export interface OperationSchemas {
  summary: string
  result: z.ZodType
  query?: z.ZodType
  data?: z.ZodType
  idSchema?: z.ZodType
  /** The path parameter that carries the id in the generated spec; default `id`. */
  idName?: string
}

/**
 * Every service's schemas in one place. `gen-openapi.ts` builds the OpenAPI document from this table;
 * the key is the service path under /api and becomes the operation tag. A key that is not a standard
 * Feathers method (`find`, `get`, ...) is a custom method reached as `POST /api/<service>:<verb>`.
 * The app mounts each service with exactly these methods and allows exactly these verbs.
 */
// docketship#2952: the priority order of one repo's epics and stories (src/core/story-order.ts).
const OrderRepoSchema = z.string().min(1).describe('The repo, `owner/repo` in any case, URL-encoded as one path segment')
const OrderWriteSchema = z.strictObject({
  version: z.number().int().nonnegative().describe('The version the page read; a write carrying an older one answers 409'),
  epics: z.array(z.strictObject({ epic: z.string(), stories: z.array(z.string()) })).describe('Epics in order, each with its stories in order, as `owner/repo#N` refs'),
})
const OrderViewSchema = z.strictObject({
  order: z.strictObject({ repo: z.string(), version: z.number().int(), epics: z.array(z.strictObject({ epic: z.string(), stories: z.array(z.string()) })) }),
  epics: z.record(z.string(), z.strictObject({
    number: z.number().int(), title: z.string(), url: z.string(),
    phase: z.enum(['explore', 'build', 'tail']).nullable().describe('The epic\'s `phase:*` label; null with none or two'),
    closed: z.array(z.strictObject({ number: z.number().int(), title: z.string(), url: z.string() })).describe('Stories of the epic closed as done, oldest number first: the done squares of its band'),
  })).describe('Each open epic by ref'),
  stories: z.record(z.string(), z.strictObject({ number: z.number().int(), title: z.string(), url: z.string(), labels: z.array(z.string()), epic: z.string(), blockedBy: z.array(z.string()).describe('Open blockers as refs, in any repo'), state: z.enum(['done', 'running', 'needs-you', 'blocked', 'in-review', 'ready']).describe('The square color of the story: `running` when a row holds a thread slot for it, `needs-you` when its row is in needs-you, `blocked` when its row is blocked, held or deferred, `in-review` when an open PR waits, else `ready`'), note: z.string().nullable().describe('What holds a `blocked` story (`after #N`, `after epic #N`, `after PR #N`, `held until <date>`, `held: <text>`), or why a `ready` story has not started (`not approved`, `autostart off`, `autostart paused`, `load hold`, `slots full`, `hourly budget spent`); null for any other story, and for a ready story autostart would start next') })).describe('Each open story of an open epic by ref'),
  cycles: z.array(z.array(z.string())).describe('Stories that block each other; none of them has a limit from the others'),
  closing: z.array(z.strictObject({
    epic: z.string(),
    percent: z.number().int().describe('Stories closed as done over stories closed as done plus open, rounded down'),
    done: z.number().int(),
    total: z.number().int(),
    stories: z.array(z.strictObject({
      story: z.string(),
      blocker: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('question'), text: z.string() }),
        z.strictObject({ kind: z.literal('hold'), text: z.string() }),
        z.strictObject({ kind: z.literal('blocker'), refs: z.array(z.string()) }),
      ]).nullable().describe('A question for the owner, a hold, or the open blockers; null when nothing holds the story'),
    })).describe('The open stories, oldest number first'),
  })).describe('Each open epic at 80% or more of its stories closed with a story left, fewest left first; autostart ranks the ready stories of these epics first'),
})

// docketship#2980: the bug list the picker home shows (src/core/bug-budget.ts `bugList`) and the re-tier write.
const BugTierSchema = z.enum(TIERS)
const BugListSchema = z.strictObject({
  listed: z.array(z.strictObject({
    key: z.string(), number: z.number().int(), title: z.string(), url: z.string(),
    tier: BugTierSchema.describe('The tier the bug reads as: its label, else `broken`'),
    tierSet: z.boolean().describe('False when the bug carries no `tier:*` label'),
    createdAt: z.string(), failedFixes: z.number().int(), fixState: z.string(),
    view: z.strictObject({ show: z.boolean(), used: z.number().nullable().describe('Age divided by budget; null for `rough`'), bar: z.enum(['ok', 'warn', 'over']) }),
  })).describe('Open bugs that stop something, have a failed fix, or are past budget; most severe tier first, then oldest'),
  hidden: z.number().int().describe('Open bugs inside budget that fold into one line'),
  found: z.number().int().describe('Bugs created in the last 7 days'),
  fixed: z.number().int().describe('Bugs closed as completed in the last 7 days'),
})
const BugRetierDataSchema = z.strictObject({
  story: z.string().regex(/^[^/\s#]+\/[^/\s#]+#\d+$/, 'expected owner/repo#N').describe('The bug as `owner/repo#N`'),
  tier: BugTierSchema,
})
const BugRetierResultSchema = z.strictObject({
  story: z.string(), tier: BugTierSchema,
  added: z.array(z.string()).describe('The `tier:*` label added; empty when the issue already carried it'),
  removed: z.array(z.string()).describe('The other `tier:*` labels removed'),
  mirrorRead: z.enum(['ok', 'failed']).describe('`failed` when the hub could not read the issue back, so the mirror may not show the new label yet'),
})

export const serviceSchemas = {
  system: {
    find: { query: findQuery({}), result: SystemHealthSchema, summary: 'Health of the hub' },
    get: { query: SystemHealthQuerySchema, result: PageHealthSchema, idSchema: SystemRecordSchema, summary: 'The record `health`: the page header health (sources, environments, unreachable machines and tiers, as the bridge builds it); `project` limits it to one registry project.' },
    refresh: { data: SystemRefreshDataSchema, result: SystemRefreshResultSchema, summary: 'Queue a refresh' },
    revoke: { data: SystemRefreshDataSchema, result: SystemRevokeResultSchema, summary: 'Sign every browser out of the page the hub serves (bearer token only)' },
    presence: { data: SystemPresenceDataSchema, result: SystemPresenceResultSchema, summary: 'Report whether one open page is visible (docketship#2362)' },
    // docketship#2362: the error toast's Fix. It starts a thread, so it is a command verb.
    'fix-error': { data: ErrorFixDataSchema, result: ErrorFixResultSchema, summary: 'Start a Fix thread in the docketship checkout from an error toast the page showed, as the bridge\'s POST /api/errors/fix does' },
  },
  // docketship#2362: the Settings card's repo switches and read health, in place of the bridge's `/api/repos` and `/api/sync`. A change writes the shared prefs, so `patch` is a command write.
  'repo-settings': {
    find: { query: findQuery({}), result: z.array(RepoSettingSchema), summary: 'Every repo the hub serves with its switch and the health of its last GitHub read' },
    get: { result: RepoOfferedSchema, idSchema: RepoSettingsRecordSchema, summary: 'The record `offered`: the GitHub repos the hub machine\'s gh lists that the registry lacks, with gh\'s failure text when the list is empty or partial' },
    switch: { data: RepoSwitchSetSchema, result: z.array(RepoSettingSchema), summary: 'Turn a repo the hub serves on or off in the shared `repos:disabled` pref (the repo rides in the body, any case); answers the list as it stands' },
    add: { data: RepoAddSetSchema, result: z.array(RepoSettingSchema), summary: 'Add each repo to the registry (a repo neither the registry nor the GitHub list names answers 400, a hub that cannot write answers 501, a failed registry write 503), switch it on in `repos:disabled`, and answer the list as it stands; `autostart:repos` is left alone' },
  },
  // docketship#2363: the story budget the goal Stop hook posts to. It writes the shared `story-budget:` log, so it is a command verb.
  'limits/budget': {
    turn: { data: BudgetTurnDataSchema, result: BudgetTurnResultSchema, summary: 'Count one turn for a story (`owner/repo#N`) in its budget window, as the bridge\'s POST /api/limits/budget:turn does; answers whether the window has hit a limit' },
  },
  // docketship#4162: re-reads each open PR through the hub's own read-back and writes its human commit count; a command verb, since it writes the hub store.
  scorecard: {
    find: { query: ScorecardQuerySchema, result: ScorecardRowsResultSchema, summary: 'The scorecard\'s day rows for the last `days` UTC days (default 14, at most 90), one row per repo, day and metric, ascending by repo, then day, then metric' },
    backfill: { data: ScorecardBackfillDataSchema, result: ScorecardBackfillResultSchema, summary: 'Re-read every open PR row the hub serves and store its `ext.humanCommits`; answers how many rows were read and how many now hold a count' },
  },
  rows: {
    find: { query: RowsQuerySchema, result: page(RowSchema), summary: 'List the rows the hub derives from its GitHub mirror and agent threads' },
    get: { result: RowSchema, idSchema: RowIdSchema, summary: 'One row by subject key (URL-encode the # of story:owner/repo#7)' },
    // #2228: the thread verbs. Each answers with the row after the action.
    reply: { idSchema: RowIdSchema, data: RowReplyDataSchema, result: RowSchema, summary: 'Send a message to the row\'s current thread' },
    'resolve-conflict': { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Send a conflicting PR row\'s thread the rebase, resolve and force-push instruction' },
    'comment-line': { idSchema: RowIdSchema, data: RowCommentLineDataSchema, result: RowSchema, summary: 'Send a comment on one diff line of a PR row to the PR\'s thread, with the file, the line and up to 5 lines of the hunk' },
    resume: { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Send the row\'s thread back its cancelled question, or continue it after the owner marked its requested step done' },
    stop: { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Interrupt the active run of the row\'s thread, recording who asked' },
    settle: { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Settle the row\'s thread on its machine' },
    open: { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Bring the row\'s thread up on its machine' },
    // #2232: the local-worktree verbs. The agent holding the thread recreates the folder or settles the thread; `retire` then dismisses the launch records in the shared store.
    restore: { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Recreate the row\'s missing worktree folder from its branch, on the machine that holds the thread' },
    retire: { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Settle the row\'s thread whose worktree is gone and dismiss its launch records' },
    // docketship#2229: the ledger and queue verbs. Each writes the shared store and answers with the row after the write.
    snooze: { idSchema: RowIdSchema, data: RowSnoozeDataSchema, result: RowSchema, summary: 'Snooze a row until a time, or until its facts change' },
    unsnooze: { idSchema: RowIdSchema, data: RowNoDataSchema, result: RowSchema, summary: 'Clear a row\'s snooze' },
    dismiss: { idSchema: RowIdSchema, data: RowNoDataSchema, result: RowSchema, summary: 'Dismiss the failed launch a row shows, or settle the thread of a closed story nobody opened' },
    bind: { idSchema: RowIdSchema, data: RowBindDataSchema, result: RowSchema, summary: 'Bind a thread the agent link holds to a row' },
    cancel: { idSchema: RowIdSchema, data: RowNoDataSchema, result: RowSchema, summary: 'Cancel a row\'s queued Start' },
    'move-to-top': { idSchema: RowIdSchema, data: RowNoDataSchema, result: RowSchema, summary: 'Move a row\'s queued Start to the front of the queue' },
    // docketship#4304: the needs card of an autostart repo that is switched off.
    'turn-on': { idSchema: RowIdSchema, data: RowNoDataSchema, result: RowSchema, summary: 'Turn a switched-off autostart repo back on from its needs card' },
    promote: { idSchema: RowIdSchema, data: RowNoDataSchema, result: RowSchema, summary: 'Promote the lesson of a `lesson:` row to a rule: opens its rule PR' },
    'retire-lesson': { idSchema: RowIdSchema, data: RowNoDataSchema, result: RowSchema, summary: 'Retire the lesson of a `lesson:` row' },
    // docketship#2231: the launch verbs. Each sends the agent's `launch` command to the machine the page picked and answers with the row after the action.
    start: { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Start the row\'s story: a thread on a new worktree on the chosen machine; a press over the thread cap queues in the shared start queue' },
    'start-attempts': { idSchema: RowIdSchema, data: RowAttemptsDataSchema, result: RowSchema, summary: 'Start the row\'s story as 2 to 4 attempts, each on its own thread, branch and model; answers 202' },
    'keep-attempt': { idSchema: RowIdSchema, data: RowKeepAttemptDataSchema, result: RowSchema, summary: 'Keep one attempt of the row\'s comparing group: its PR body gets Closes #N, the other attempt PRs close, and their threads settle' },
    'relaunch-attempt': { idSchema: RowIdSchema, data: RowRelaunchAttemptDataSchema, result: RowSchema, summary: 'Start one attempt of the row\'s group again, on the same subject, branch, group and model, after its thread ended on a quota error' },
    'start-new': { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Start a new thread beside the row\'s ended one' },
    'start-now': { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Launch the row\'s queued Start now, past the thread cap, under the queue\'s claim' },
    retry: { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Repeat the row\'s failed launch as a new launch of the same kind' },
    answer: { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Start a thread that answers the story\'s open questions' },
    'answer-with-text': { idSchema: RowIdSchema, data: RowLaunchTextDataSchema, result: RowSchema, summary: 'Send the owner\'s typed answer to the row\'s running thread, or start an Answer thread whose first message carries it' },
    review: { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Start a thread that investigates a needs-review story' },
    define: { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Start a thread that drafts the story\'s missing Done-when and Won\'t' },
    repro: { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Start a thread that posts a failing test for a defect' },
    verify: { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Start a thread that verifies an epic whose stories are all closed' },
    unblock: { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Start a thread that works on a blocked story\'s blocker' },
    fix: { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Start a thread that fixes a red PR, a red env or a held story' },
    'thread-on-this': { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Start a thread on any row, from its menu' },
    // docketship#3266: a needs-you row with a thread answers with the row (its `threadUrl` is the thread to open) and launches nothing; one with none starts a discussion thread that carries the card's context.
    discuss: { idSchema: RowIdSchema, data: RowLaunchDataSchema, result: RowSchema, summary: 'Open the needs-you card\'s thread, or start a discussion thread with the card\'s question, brief and facts' },
    // #2230: the GitHub writes. Each runs on the hub machine's `gh` login, reads the repo back on the App token and answers with the row after that read (a PR the write removed is answered as it stood).
    close: { idSchema: RowIdSchema, data: RowCloseDataSchema, result: RowSchema, summary: 'Close the story\'s issue' },
    release: { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Lift the hold of a story held by the on-hold label or a status marker' },
    undefer: { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Write the active status over a deferred marker' },
    reopen: { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Reopen a closed story and write its active status' },
    activate: { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Move a proposed epic to active' },
    approve: { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Apply the label a thread asked the owner for, then resume the thread; on a launch step (a story waiting on approval) start the approval thread, as a launch verb' },
    'accept-item': { idSchema: RowIdSchema, data: RowAcceptItemDataSchema, result: RowSchema, summary: 'Mark one the owner review item accepted, with a comment on the issue' },
    'answer-input': { idSchema: RowIdSchema, data: RowAnswerInputDataSchema, result: RowSchema, summary: 'Record the owner\'s answer to one owner input of a story as an **Answer:** comment on its issue; a secret input is refused' },
    flag: { idSchema: RowIdSchema, data: RowFlagDataSchema, result: RowFlagResultSchema, summary: 'Flag a needs card as rendered wrong: file an issue in docketship/docketship and hide the card until its source changes' },
    'file-follow-up': { idSchema: RowIdSchema, data: RowFollowUpDataSchema, result: RowSchema, summary: 'File a follow-up issue for one review item' },
    merge: { idSchema: RowIdSchema, data: RowMergeDataSchema, result: RowSchema, summary: 'Merge the PR (or the closing PR a thread waits on) when it is green and mergeable under the floors' },
    'merge-now': { idSchema: RowIdSchema, data: RowMergeDataSchema, result: RowSchema, summary: 'Merge an auto PR without waiting for its auto-merge window' },
    'mark-reviewed': { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Mark the PR\'s current head reviewed: removes the needs-review label, comments, and records it in the shared reviewed set' },
    'close-pr': { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Close an open PR without merging' },
    'rerun-checks': { idSchema: RowIdSchema, data: ThreadNoDataSchema, result: RowSchema, summary: 'Start a fresh run of a red PR\'s checks: pushes an empty commit onto the head branch, so each workflow reads the base branch\'s current checker and the PR\'s current body' },
  },
  // #2364: the wall frame's reads and its one write. The agents' samples feed `tokens` and `activity`; the other records come from the hub's rows, ledger and shared prefs.
  frame: {
    get: { result: z.union([FrameSupplySchema, FrameTokensSchema, FrameClosesSchema]), idSchema: FrameRecordSchema, summary: 'The wall frame\'s supply block, token outlook or recent closes' },
  },
  env: {
    find: { query: findQuery({}, { repos: z.string().describe('A comma list of `owner/name` repos (any case). `workLeft`, the stories and epics pace chips and the CI chips then cover those repos only; an empty value covers none. The merges chip and the machines stay hub-wide. Absent: every repo') }), result: EnvViewSchema, summary: 'Each machine\'s health and thread slots with the reserve, and the pace chips against a 14-day normal' },
    // docketship#2984: a tap on an orange pace chip. The chip has no row, so the verb sits on the collection.
    // docketship#5083: the Stalled panel's Rerun smoke, and its Retry CI on a held release.
    'rerun-release': { data: EnvRerunReleaseDataSchema, result: EnvRerunReleaseResultSchema, summary: 'Rerun the check that holds a repo\'s release: develop\'s failed CI jobs or its smoke run, at develop\'s head. 403 for a viewer below the maintainer role; 409 when the release is not held by that check or develop has no run to rerun' },
    'ask-why': { data: EnvAskWhyDataSchema, result: EnvAskWhyResultSchema, summary: 'Start an Ask-why thread in the docketship checkout on the default machine; its first message is the chip\'s brief' },
  },
  'system/activity': {
    find: { query: findQuery({}), result: ActivitySchema, summary: 'Running-thread counts per machine, from the agents\' activity samples' },
  },
  // #3318: the Runway card's and the wall frame's one read of the subscription accounts' windows, projections and 24-hour series.
  runway: {
    find: { query: RunwayQuerySchema, result: RunwayResponseSchema, summary: 'Each subscription account\'s windows and projection, the pool\'s and the OpenRouter week\'s runway, and with `series=24h` each account\'s 7-day readings of the last 24 hours' },
  },
  // docketship#2361: the machine-local facts (read through the agent) and the writes that go with them. The writes are command verbs.
  machine: {
    get: { result: MachineRecordResultSchema, idSchema: MachineRecordSchema, summary: 'A machine-local fact, read through the agent: the T3 theme (`{ theme }`), the Mac appearance (`{ appearance }`), the tailnet addresses, or when the saved T3 theme report arrived (`{ reportedAt }`)' },
    'sync-theme': { data: MachineNoDataSchema, result: ThemeSyncResultSchema, summary: 'Launch the T3 theme setup thread on the machine; its report arrives at `POST /api/t3-theme-report` and `GET /api/machine/theme-setup` then answers its time' },
  },
  // docketship#3154: revoking one machine's agent token. A command verb.
  machines: {
    get: { result: MachineStatusSchema, idSchema: MachineIdSchema, summary: 'Whether the machine\'s agent is connected and how many agent tokens are bound to it; a machine with neither answers 404' },
    probe: { idSchema: MachineIdSchema, data: MachineNoDataSchema, result: MachineProbeResultSchema, summary: 'Ask the machine\'s agent over the agent link to report now: whether T3 answers, the 1-minute load and the free memory. Answers within 10 s; an agent that is gone or silent reads `reachable: false` with the age of the last message. A machine the hub has no token, connection or time for answers 404' },
    journey: { idSchema: MachineIdSchema, data: MachineJourneyDataSchema, result: MachineJourneyResultSchema, summary: 'Run one journey of the feature map at one commit on the machine\'s agent, over the agent link: it checks the commit out in a scratch worktree, builds it once per commit, reads the sandbox page and runs the journey on it (`docketship swarm` sends this). Waits up to 30 minutes behind the agent\'s other runs. A journey the feature map at the commit does not hold answers 404; a machine whose agent is not connected, or predates the command, answers 503; a failed checkout, build or page read answers 500' },
    revoke: { idSchema: MachineIdSchema, data: MachineNoDataSchema, result: MachineRevokeResultSchema, summary: 'Delete the agent tokens bound to the machine and end its connection; the other machines stay connected. The machine\'s next handshake with a deleted token answers 401. A machine on the hub\'s shared token holds no token of its own: its socket ends and it can reconnect. A machine with no token and no connection answers 404' },
  },
  // #3298: one browser sign-in per session. The revoke is a command verb.
  sessions: {
    find: { query: findQuery({}), result: SessionsViewSchema, summary: 'The browser sign-ins the hub holds, newest first, each with its user agent, sign-in method and times; `current` marks the session whose cookie asked' },
    revoke: { idSchema: SessionIdSchema, data: MachineNoDataSchema, result: SessionRevokeResultSchema, summary: 'Delete one browser session; its cookie answers 401 from the next request and every other session is untouched. An unknown id answers 404' },
  },
  // #3300: named API tokens for scripts. Only a session creates, lists or revokes one.
  'api-tokens': {
    find: { query: findQuery({}), result: ApiTokensViewSchema, summary: 'The named API tokens the hub holds, oldest first: name, scope, creation time and digest id, never the token text' },
    create: { data: ApiTokenCreateDataSchema, result: ApiTokenCreatedSchema, summary: 'Create a named API token with scope read or write; the answer holds the token text once' },
    revoke: { idSchema: ApiTokenIdSchema, data: MachineNoDataSchema, result: ApiTokenRevokeResultSchema, summary: 'Delete one API token; it answers 401 from the next request on. An unknown id answers 404' },
  },
  // docketship#4070: the lessons table. `create` of an identical text and repo answers the stored row with `seen` + 1.
  lessons: {
    find: { query: LessonsQuerySchema, result: page(LessonSchema), summary: 'Lessons in insert order, filtered by repo and state' },
    get: { result: LessonSchema, idSchema: LessonIdSchema, summary: 'One lesson by id with its text, repo, paths, state and counters; an unknown id answers 404' },
    create: { data: LessonCreateDataSchema, result: LessonSchema, summary: 'Store a lesson; an identical text and repo answers the stored row with `seen` + 1 and adds no row' },
    patch: { data: LessonPatchDataSchema, result: LessonSchema, idSchema: LessonIdSchema, summary: 'Store a state on a lesson; an edit of text, title, repo, paths, source, supersedes, superseded_by, created_at or a counter answers 422' },
    fetch: { data: LessonFetchDataSchema, result: LessonSchema, idSchema: LessonIdSchema, summary: 'Read one lesson and record the use: sets `lastUsedAt` and appends a `fetched` event; an unknown id answers 404' },
    promote: { data: LessonVerbDataSchema, result: LessonPromoteResultSchema, idSchema: LessonIdSchema, summary: 'Open a PR in the lesson\'s repo that adds `.claude/rules/<slug>.md`, or answer the one already open. A `*` lesson answers 422; a lesson past no threshold answers 409' },
    accept: { data: LessonVerbDataSchema, result: LessonSchema, idSchema: LessonIdSchema, summary: 'Move a `proposed` lesson to `active`; an `active` one is answered as it is, and any other state answers 409' },
    retire: { data: LessonVerbDataSchema, result: LessonSchema, idSchema: LessonIdSchema, summary: 'Retire a lesson with reason `owner`, closing its open rule PR first; a promoted or superseded lesson answers 409' },
  },
  setup: {
    find: { query: z.strictObject({}), result: SetupStateSchema, summary: 'The onboarding steps detected on the machine, where a run resumes, each repo\'s event tier and the relay sign-in state' },
    'apply-repos': { data: SetupReposDataSchema, result: SetupReposResultSchema, summary: 'Add registry entries for the chosen repos (each an owned repo with a local checkout)' },
    'apply-repo-setup': { data: SetupRepoSetupDataSchema, result: SetupRepoSetupResultSchema, summary: 'Create the epic label and a starter epic for each row; one result per repo, so one failure leaves the others applied' },
    'record-choice': { data: SetupChoiceDataSchema, result: MachineNoDataSchema, summary: 'Record a declined shared-App install or a repo the developer chose not to track' },
    'sign-in': { data: MachineNoDataSchema, result: SetupSignInResultSchema, summary: 'Start the relay device flow and answer its user code; the login finishes in the background' },
    'apply-first-view': { data: MachineNoDataSchema, result: SetupFirstViewResultSchema, summary: 'Make the picker open on Needs me' },
  },
  'rows/seen': {
    find: { query: z.strictObject({}), result: SeenViewerSchema, summary: 'The hub viewer\'s login and acknowledged and new-marker entries' },
    get: { result: SeenSnapshotSchema, idSchema: SeenLoginSchema, idName: 'login', summary: 'A viewer\'s acknowledged and new-marker entries' },
    patch: { data: SeenPatchSchema, result: SeenSnapshotSchema, idSchema: SeenLoginSchema, idName: 'login', summary: 'Set or delete entries of one kind in a viewer\'s record; answers with the record' },
  },
  bugs: {
    find: { query: z.strictObject({ repo: z.string().min(1).describe('The repo, `owner/repo` in any case') }), result: BugListSchema, summary: 'The bugs the home lists for a repo: past budget, with a failed fix or stopping work, with the folded count and the week\'s found and fixed counts' },
    retier: { data: BugRetierDataSchema, result: BugRetierResultSchema, summary: 'Set a bug\'s tier: add its `tier:*` label and remove the other tier labels through `gh issue edit`' },
  },
  order: {
    get: { result: OrderViewSchema, idSchema: OrderRepoSchema, idName: 'repo', summary: 'The priority order of a repo\'s epics and stories, brought in line with its open issues, with each epic and story\'s title and open blockers' },
    update: { data: OrderWriteSchema, result: OrderViewSchema, idSchema: OrderRepoSchema, idName: 'repo', summary: 'Store a repo\'s priority order in `story-order:<repo>`; 409 for a stale `version`, 422 for a story ranked above an open story that blocks it' },
  },
  'me/prefs': {
    find: { query: z.strictObject({}), result: PrefsMapSchema, summary: 'The shared prefs the bridges and the page keep, as a flat key to value map' },
    create: { data: PrefWriteSchema, result: PrefWrittenSchema, summary: 'Write one pref into the shared store, where each bridge reads it; the keys a Settings route owns answer 400' },
  },
  'limits/providers': {
    find: { query: ProvidersQuerySchema, result: ProvidersPayloadSchema, summary: 'The provider catalog, runtime modes and launch defaults the page\'s Start controls offer' },
  },
  'me/viewer': {
    find: { query: z.strictObject({}), result: ViewerAccessSchema, summary: 'Who is looking and the role that gives them' },
  },
  'repos/projects': {
    find: { query: z.strictObject({}), result: ProjectsSchema, summary: 'The registry projects with the counts of their rows, for the page header' },
  },
  touchpoints: {
    find: { query: TouchpointsQuerySchema, result: TouchpointsSchema, summary: 'Open points where an approved story waits on a person, counted by class per repo, with when each class was first seen; files one self-heal story for a class with 3 or more rows' },
  },
  'system/updater': {
    find: { query: z.strictObject({}), result: UpdaterSchema, summary: 'Why this hub may be behind develop, or null' },
  },
  // docketship#133: the readiness check list (`src/readiness/checks.ts`), run when the hub starts and once an hour after.
  'system/readiness': {
    find: { query: z.strictObject({}), result: ReadinessReportSchema, summary: 'The newest results of the readiness check list the hub runs hourly, keyed by check id; the same ids `docketship doctor --json` and `docketship health --json` return' },
  },
  // docketship#2610: the hub's own checks. `heal` carries the repairs the hub made (reqts/self-healing.md): the 7-day count per invariant, and the last 24 h as a list.
  doctor: {
    find: { query: z.strictObject({}), result: DoctorSchema, summary: 'The hub\'s self-heal repairs: the 7-day count per invariant and the last 24 h of repairs' },
  },
  // docketship#3986: the hub reads its own heap, so the hub memory story (#2744) is measured without an inspector client on port 9229.
  'hub-resource': {
    get: { query: z.strictObject({ gc: z.enum(['true', 'false', 'last-resort']).optional().describe('`true`: run one garbage collection through the in-process inspector before the read; `last-resort`: run V8\'s last-resort collection and answer `collectMs`; absent or `false`: read as the heap stands') }), result: HeapReadingSchema, idSchema: HubResourceRecordSchema, summary: 'The hub\'s own heap and rss, after one garbage collection when gc=true' },
  },
  // docketship#2360: the Settings cards. Each write is a verb (`POST /api/<service>:<verb>`), gated by allow-commands, and writes the shared pref key the bridge's own route writes.
  limits: {
    find: { query: z.strictObject({ machine: z.string().min(1).optional().describe('docketship#3005: the connected machine whose limits block to read; absent is the hub machine') }), result: LimitsViewSchema, summary: 'The saved thread limits, the numbers in force, the hub machine\'s usage and the problems with a saved value' },
    save: { data: LimitsSaveSchema, result: LimitsViewSchema, summary: 'Save the thread limits into `settings:thread-limits` and this machine\'s `settings:thread-limits:<host>`; a save keeps the autostart pause in force' },
    reset: { data: z.strictObject({}), result: OkSchema, summary: 'Drop the shared limits and this machine\'s block; another machine\'s block stays' },
    get: { query: LimitsUsageQuerySchema, result: LimitsUsageSchema, idSchema: LimitsRecordSchema, summary: 'Running threads, the hour\'s autostarts and the stored thread limits' },
    autostart: { data: AutostartPauseDataSchema, result: LimitsUsageSchema, summary: 'Pause or resume new autostarts for one machine (the hub machine, or any machine named in `machine`) or for all machines, in the shared prefs; running threads and a pressed Start are untouched. The answer is the usage body of the paused machine' },
  },
  // docketship#4082: the merge lane's pause switch. Each verb writes an automation record, so it is a command verb.
  'merge-lane': {
    find: { query: findQuery({}), result: MergeLaneViewSchema, summary: 'The merge lane switches in force: the workspace switch and each paused repo, with the reason and when it was pressed' },
    pause: { data: z.strictObject({ repo: z.string().min(1).optional().describe('`<owner>/<name>` of the repo to pause; absent pauses every repo'), reason: z.string().min(1).describe('The text the PR rows show after `paused:`') }), result: MergeLaneViewSchema, summary: 'Stop the merge lane landing PRs in one repo, or in every repo with no `repo`, until a resume; Fix threads, PR opening and checks go on. Writes a `merge-pause` record' },
    resume: { data: z.strictObject({ repo: z.string().min(1).optional().describe('`<owner>/<name>` of the repo to resume; absent resumes the workspace switch') }), result: MergeLaneViewSchema, summary: 'Lift the pause the same scope set. Writes a `merge-resume` record; a repo pause stays after a workspace resume, and the reverse' },
  },
  'limits/model-select': {
    find: { query: z.strictObject({}), result: ModelSelectViewSchema, summary: 'The autostart model selector in force, its defaults and the provider catalog the cells choose from' },
    save: { data: ModelSelectSaveSchema, result: ModelSelectSavedSchema, summary: 'Save the model-select override into `settings:model-select`; a save keeps the `accounts` already in force' },
    reset: { data: z.strictObject({}), result: OkSchema, summary: 'Drop the model-select override' },
  },
  // docketship#2347: the setup page. `go` writes shared prefs, so it is a command verb. (`setup` is the bridge-mirroring onboarding group, docketship#2361.)
  'setup-page': {
    find: { query: z.strictObject({}), result: SetupViewSchema, summary: 'What the setup page walks: the GitHub check, the machines, the limit defaults, the model table prefilled from T3\'s providers and the repos' },
    go: { data: SetupGoDataSchema, result: SetupGoResultSchema, summary: 'Watch the chosen repos (`autostart:repos`), switch them on and record when setup finished (`setup:completed-at`); a repo neither the registry nor the user\'s GitHub repos list answers 400; a GitHub repo the registry lacks is added to it first' },
    pair: { data: SetupPairDataSchema, result: SetupPairResultSchema, summary: 'Issue a one-time pairing code that expires after 15 minutes; `npx docketship join <code>` on another machine exchanges it for the hub\'s agent token. A hubUrl that is not http or https answers 400' },
  },
  // docketship#2350: the first-run walkthrough. `file` runs `gh issue create` and writes a pref and `dismiss` writes a pref, so both are command verbs.
  walkthrough: {
    find: { query: z.strictObject({}), result: WalkthroughViewSchema, summary: 'Whether to offer the first-run walkthrough, the repos it may file on, and where the sample story stands (filed, ready, running, pr-open, done)' },
    file: { data: WalkthroughFileDataSchema, result: WalkthroughFileResultSchema, summary: 'File one sample epic and one sample story on a repo the setup page watches, and record the story; with a story already recorded it files nothing and answers that story; a repo the setup page does not watch answers 400' },
    dismiss: { data: z.strictObject({}), result: OkSchema, summary: 'Stop offering the first-run walkthrough (`walkthrough:dismissed-at`)' },
  },
  'server-stop': {
    find: { query: z.strictObject({}), result: ServerStopViewSchema, summary: 'The quiet time after which a thread\'s preview servers stop, for ordinary and for pinned threads, and the defaults' },
    save: { data: ServerStopSettingSchema, result: ServerStopViewSchema, summary: 'Save the preview server limits into `settings:server-stop`' },
  },
  'status-review': {
    find: { query: z.strictObject({}), result: StatusReviewViewSchema, summary: 'The daily status review setting (on or off, UTC time of day), its defaults and the newest reports' },
    save: { data: StatusReviewSaveSchema, result: StatusReviewViewSchema, summary: 'Save the daily status review setting into `settings:status-review` and re-arm its deadline' },
  },
  'story-budget': {
    find: { query: z.strictObject({}), result: StoryBudgetViewSchema, summary: 'The story budget in force (launches, turns, hours per story window), its defaults and whether a saved override applies' },
    save: { data: StoryBudgetSaveDataSchema, result: StoryBudgetViewSchema, summary: 'Save the story budget into `settings:story-budget`; a limit left out is the default' },
    reset: { data: z.strictObject({}), result: OkSchema, summary: 'Drop the saved story budget' },
  },
  // docketship#4092: the Settings card of the workspace ceiling. Read-only: the ceiling is edited in the default config.
  'policy-ceiling': {
    find: { query: findQuery({}), result: PolicyCeilingViewSchema, summary: 'The workspace ceiling and, per repo, the declared and effective `auto_merge` and `risk`' },
  },
  // docketship#4092: a repo page's list of the repo file's `recurring:` entries.
  recurring: {
    find: { query: RecurringQuerySchema, result: RecurringViewSchema, summary: 'The `recurring:` entries of one repo\'s file, each with its next due instant and last result' },
  },
  'repos/autostart': {
    find: { query: z.strictObject({}), result: AutostartReposViewSchema, summary: 'The ordered repos autostart may start in, with each repo\'s autostart policy and running threads' },
    save: { data: AutostartReposSaveSchema, result: OkSchema, summary: 'Write the ordered repo list into `autostart:repos`; a repo the registry does not list answers 400' },
  },
  templates: {
    find: { query: TemplatesQuerySchema, result: TemplatesViewSchema, summary: 'Each template action\'s top layer and the variables it may name' },
    save: { data: TemplateSaveSchema, result: OkSchema, summary: 'Write the personal copy of a template on the hub machine' },
    reset: { data: TemplateRemoveSchema, result: OkSchema, summary: 'Remove the personal copy of a template' },
  },
  views: {
    find: { query: z.strictObject({}), result: ViewsViewSchema, summary: 'The saved views: the personal layer, then the shared layer of the default config' },
    save: { data: SavedViewBodySchema, result: OkSchema, summary: 'Save a personal view' },
    delete: { data: ViewRemoveSchema, result: OkSchema, summary: 'Remove a personal view, or a shared one (maintainer role; commits the default config)' },
    share: { data: ViewPublishSchema, result: OkSchema, summary: 'Publish a personal view into the shared default config (maintainer role)' },
  },
  'rows/bindings': {
    create: { data: BindingCreateSchema, result: BindingSchema, summary: 'Bind a thread to a subject; answers with the binding and the row after the write' },
  },
  'replay/stats': {
    find: { query: ReplayStatsQuerySchema, result: ReplayStatsSchema, summary: 'Per journal kind (rule, delivery, launch, ...): count, median and p90 duration, failure rate (refusals excluded), refused rate, loop rate (a thread with more than two firings) and the thread ids behind each figure, worst failure rate first; `since` keeps events at or after that instant' },
  },
  'rows/:id/log': {
    find: { idSchema: RowIdSchema, query: RowLogQuerySchema, result: RowLogSchema, summary: 'The status log of one row, from the shared store; format=text answers the page text, one line per entry' },
    create: { idSchema: RowIdSchema, data: MarkerWriteSchema, result: RowLogEntrySchema, summary: 'Append an issue-status marker write to the row log (the entry is an action attempt); answers with the entry' },
  },
  'rows/:id/attempt-room': {
    find: { idSchema: RowIdSchema, query: AttemptRoomQuerySchema, result: AttemptRoomSchema, summary: 'The launches one story\'s budget window has left, so the Start menu lists Start N attempts only for a story with room for 2; it reads the window and opens none, and a story row is required' },
  },
  'rows/:id/files': {
    find: { idSchema: RowIdSchema, query: RowFilesQuerySchema, result: RowFilesSchema, summary: 'The file names of one PR row\'s pull request, every page of GitHub\'s pulls/files read, for the line-comment box\'s file choices; a row that is not a PR is a 400 and a failed GitHub read a 502' },
  },
  'rows/:id/path': {
    find: { idSchema: RowIdSchema, query: RowPathQuerySchema, result: RowPathSchema, summary: 'The path of one story or epic through its state machine over the last 90 days, from the row log archive: each turn as a step with the phase it left and entered, the table row that decided it and that row\'s guard text, the events that may have caused it, the time in the phase and since the previous step, plus a summary of the current phase, the time per bucket and the loops. No archive: no steps' },
  },
  'rows/:id/lifecycle': {
    find: { idSchema: RowIdSchema, query: RowLifecycleQuerySchema, result: LifecycleSchema, summary: 'The lifecycle of one story over the last 90 days, from the row log archive: stage segments (Shaping, Building, PR & CI, Merge, Needs you, Held, Done) with the processing label inside each, the moves between stages with verb, actor, cause and observation window, the inner loops (CI retries, rechecks, empty turns, stalls, queue waits) and the flags (loop, flip-flop, regression, unusual, dead end). No archive: no segments' },
  },
  lifecycle: {
    find: { query: LifecycleQuerySchema, result: LifecycleSummarySchema, summary: 'The lifecycles of all stories across the row log archive since a time (default 30 days back), optionally of one repo: stage-to-stage moves with median times, the top and slowest stage paths, loops and flags by kind, Needs-you time by status and entering cause, the stuck stories (dead ends, oldest first) and the board of stage by label' },
  },
  flow: {
    find: { query: FlowQuerySchema, result: FlowSchema, summary: 'The flow of the stories (or epics, kind=epic) through their state machine across the row log archive since a time (default 30 days back), optionally of one repo: each move with its count and median time in the phase left, the outcomes they loop on, the turns that ended with no outcome, the subjects looping now, and the time in each bucket' },
  },
  'row-log': {
    find: { query: RowLogAllQuerySchema, result: RowLogAllSchema, summary: 'The row log of every subject from the shared store, oldest first, each entry with its subject; since, until, subjectPrefix and layers narrow it, and latest=1 keeps each subject\'s newest entry of each layer' },
  },
  threads: {
    find: { query: ThreadsQuerySchema, result: page(HeldThreadSchema), summary: 'List threads held for the connected agents' },
    get: { result: HeldThreadSchema, idSchema: ThreadIdSchema, summary: 'One thread by id' },
    settle: { idSchema: ThreadIdSchema, data: ThreadNoDataSchema, result: HeldThreadSchema, summary: 'Settle a thread on its machine' },
    interrupt: { idSchema: ThreadIdSchema, data: ThreadNoDataSchema, result: HeldThreadSchema, summary: 'Interrupt the active run of a thread' },
    message: { idSchema: ThreadIdSchema, data: ThreadMessageDataSchema, result: HeldThreadSchema, summary: 'Send a message to a thread' },
    delete: { idSchema: ThreadIdSchema, data: ThreadNoDataSchema, result: HeldThreadSchema, summary: 'Delete a thread on its machine' },
    open: { idSchema: ThreadIdSchema, data: ThreadNoDataSchema, result: HeldThreadSchema, summary: 'Bring a thread up on its machine' },
    // docketship#2339: each starts a T3 thread whose first message carries the thread's journal export.
    'review-with-ai': { idSchema: ThreadIdSchema, data: ThreadNoDataSchema, result: ReviewStartedSchema, summary: 'Start a review thread over this thread\'s journal: what happened, where it went wrong, what to change' },
    'suggest-improvement': { idSchema: ThreadIdSchema, data: ThreadNoDataSchema, result: ReviewStartedSchema, summary: 'Start a thread that proposes a change to the rule or brief behind this thread\'s worst steps' },
  },
  // docketship#2958: the typed `docketship_ask` cards. The answer sends the hub's `answer` command, so it is a command verb.
  asks: {
    find: { query: z.strictObject({}), result: z.array(AskCardSchema), summary: 'The open typed asks threads left the owner, most stories freed first, one `untyped` card per pending question with no typed block that the answer pass left to the owner, and one `Release` card (id `release:owner/repo`) per repo ready to release; an ask that fails its check or has no pending T3 request is not listed' },
    // docketship#3834: `docketship brief answer` calls it.
    backfill: { data: z.strictObject({}), result: AskBackfillResultSchema, summary: 'Run the answer pass over every open story or PR thread question it takes, outside the owner-only list: a question with an option marked (Recommended) is answered with that option, one without stays with the owner as a broken brief; each writes a `brief-defect` automation record' },
    answer: { idSchema: ThreadIdSchema, data: AskAnswerDataSchema, result: AskAnsweredSchema, summary: 'Answer a thread\'s open ask with an option label, or send Ask more text; the thread resumes in T3. A thread whose question closed after the card loaded gets the text as a message (`delivered: message`); a settled or unknown thread answers 404' },
  },
  'threads/:id/replay/export': {
    find: { idSchema: ThreadIdSchema, query: ThreadExportQuerySchema, result: z.union([ThreadExportSchema, z.string()]), summary: 'One thread\'s journal as compact markdown (the default) or JSONL, as text; format=json answers the events' },
  },
  journal: {
    find: { query: JournalQuerySchema, result: z.union([JournalResultSchema, z.string()]), summary: 'Journal events across threads, filtered by rule, outcome, duration and loop count; format=markdown or jsonl exports the result as text' },
    review: { data: JournalReviewDataSchema, result: ReviewStartedSchema, summary: 'Start one review thread over the events a filter matches' },
  },
  'threads/:id/replay': {
    find: { idSchema: ThreadIdSchema, query: ThreadReplayQuerySchema, result: z.array(ThreadReplayItemSchema), summary: 'One thread\'s timeline, oldest first: the row log of its subjects, its launch and automation records and its T3 messages and runs. Reads only; 404 for an unknown thread, an empty list for a thread with no records' },
  },
  // A key with `:param` segments is a route template: the service mounts at `/api/<key>`, the tag is the first segment.
  'repos/:owner/:name': {
    token: { data: z.object({}).passthrough(), result: RepoTokenSchema, summary: 'An App installation token for an allowlisted repo' },
  },
  'repos/:owner/:name/issues': {
    find: { query: IssuesQuerySchema, result: page(MirrorIssueSchema), summary: 'List the issues the mirror holds for a repo' },
    get: { result: MirrorIssueSchema, idSchema: IssueNumberSchema, idName: 'number', summary: 'One issue by number; a gap reads GitHub once' },
  },
  'repos/:owner/:name/pulls/:number/checks': {
    find: { idSchema: IssueNumberSchema, idName: 'number', query: z.strictObject({}), result: PullChecksSchema, summary: 'The check runs and commit statuses of a pull request head: the mirror gives the head sha and the aggregate state, one GitHub read each on the App token gives the runs and the statuses' },
  },
  'repos/:owner/:name/pulls': {
    find: { query: PullsQuerySchema, result: page(MirrorPullSchema), summary: 'List the pull requests the mirror holds for a repo' },
    get: { result: MirrorPullSchema, idSchema: IssueNumberSchema, idName: 'number', summary: 'One pull request by number; a gap reads GitHub once' },
  },
} as const satisfies Record<string, Record<string, OperationSchemas>>

export type ServiceName = keyof typeof serviceSchemas

const STANDARD_METHODS: readonly string[] = ['find', 'get', 'create', 'update', 'patch', 'remove']

const table: Record<string, Record<string, OperationSchemas>> = serviceSchemas

/** The service paths declared in `serviceSchemas`. */
export const declaredServices = (): string[] => Object.keys(table)

/** Every method a service declares: standard methods and custom verbs. */
export const declaredMethods = (service: string): string[] => Object.keys(table[service] ?? {})

/** The custom verbs a service declares (`refresh` for `system`). */
export const declaredVerbs = (service: string): string[] => declaredMethods(service).filter((method) => !STANDARD_METHODS.includes(method))

/** The `find` query schema of a service, or undefined when it has no `find`. */
export const findQuerySchema = (service: string): z.ZodType | undefined => table[service]?.find?.query

/** The `get` query schema of a service, or undefined when its `get` takes none. */
export const getQuerySchema = (service: string): z.ZodType | undefined => table[service]?.get?.query
