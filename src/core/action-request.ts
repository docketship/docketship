// Row lifecycle (reqts/row-lifecycle.md §7.1): the body of a row action (the hub's `POST /api/rows/<id>:<verb>` verbs, and the start queue's stored presses), a discriminated union on `op`.
// Pure: it parses a value and does no I/O.
import { z } from 'zod'
import { RUNTIME_MODES } from './runtime-modes.js'
import { lineCommentFields } from './diff-hunk.js'
import { LAUNCH_OPS, type LaunchOp } from './action-spec.js'
import type { ActionOp } from './model.js'
import { SHOWN_STATES } from './shown-states.js'

/** The ops that start a thread; the route admits them under the repo lock, releases it, then calls the launcher. */
const BARE_LAUNCH_OPS = LAUNCH_OPS.filter((op): op is Exclude<LaunchOp, 'answer-with-text'> => op !== 'answer-with-text')

const NO_ARG_OPS = [
  'open', 'open-pr', 'open-blocker', 'open-issue', 'open-epic', 'open-branch', 'stop', 'settle', 'dismiss', 'restore', 'retire', 'resume', 'resolve-conflict',
  'activate', 'release', 'undefer', 'reopen', 'unsnooze',
  'mark-reviewed', 'close-pr', 'rerun-checks', 'cancel', 'move-to-top', 'turn-on', 'promote', 'retire-lesson', 'open-lesson', 'open-evidence',
] as const satisfies readonly ActionOp[]

// Every op is in exactly one group below; adding an op to `ACTION_OPS` without a group here fails the type check. `start-attempts` (docketship#4101) is parsed by the hub's own strict
// `RowAttemptsDataSchema` (packages/hub/src/schemas.ts), since it takes a list of models and never an autostart flag, so it has no member in `ActionBodySchema`. `keep-attempt` (docketship#4103) takes an optional attempt index, which the hub's `RowKeepAttemptDataSchema` parses.
type Grouped = LaunchOp | 'start-attempts' | 'keep-attempt' | (typeof NO_ARG_OPS)[number] | 'merge' | 'merge-now' | 'snooze' | 'close' | 'accept-item' | 'file-follow-up' | 'answer-input' | 'flag' | 'reply' | 'comment-line' | 'bind'
const everyOpHasAShape: [ActionOp] extends [Grouped] ? true : never = true
void everyOpHasAShape

const nonBlank = z.string().trim().min(1)

// PICKER-14: both fields are optional; an absent field falls back to the project config default.
const launchFields = {
  // #804: `options` carries the reasoning level; `modelMode: 'auto'` asks the bridge to run its model selector (an explicit `modelSelection` wins).
  modelSelection: z.object({ instanceId: z.string().min(1), model: z.string().min(1), options: z.array(z.object({ id: z.string().min(1), value: z.union([z.string(), z.boolean()]) })).optional() }).optional(),
  modelMode: z.literal('auto').optional(),
  runtimeMode: z.enum(RUNTIME_MODES).optional(),
}

/** docketship#724: set only by the bridge's own autostart tick; the brief appends the parking instruction for it. */
const bareLaunchFields = { ...launchFields, autostart: z.literal(true).optional() }

const common = {
  /** The idempotent retry of a request (§7.1): the route runs the effect once per row and requestId and answers a repeat with the first 200 or 202. Held in memory only. */
  requestId: z.string().min(1).optional(),
  /** The subject the caller believes it is acting on; a value that differs from the path's subject is a 409. */
  subject: z.string().min(1).optional(),
}

/** ENV-3 (#743), docketship#1398: the T3 environment a Start, Start new, Answer or Review runs on (an `environments[].id` of the bridge's config, or `local`); absent means the bridge's own T3. */
const environmentFields = { environmentId: nonBlank.optional() }
const ENVIRONMENT_OPS = ['start', 'start-now', 'start-new', 'answer', 'review'] as const satisfies readonly (typeof BARE_LAUNCH_OPS)[number][]
const OTHER_BARE_LAUNCH_OPS = BARE_LAUNCH_OPS.filter((op): op is Exclude<(typeof BARE_LAUNCH_OPS)[number], (typeof ENVIRONMENT_OPS)[number] | 'thread-on-this' | 'discuss'> => !(ENVIRONMENT_OPS as readonly string[]).includes(op) && op !== 'thread-on-this' && op !== 'discuss')

export const ActionBodySchema = z.discriminatedUnion('op', [
  z.object({ ...common, ...bareLaunchFields, ...environmentFields, op: z.enum(ENVIRONMENT_OPS) }),
  z.object({ ...common, ...bareLaunchFields, op: z.enum(OTHER_BARE_LAUNCH_OPS) }),
  z.object({ ...common, ...launchFields, op: z.literal('answer-with-text'), text: nonBlank }),
  // The owner, 2026-11-12: Thread on this takes the owner's instruction as optional text; the thread's first message carries it.
  z.object({ ...common, ...bareLaunchFields, op: z.literal('thread-on-this'), text: nonBlank.optional() }),
  // docketship#5024: Discuss on a stuck row takes the row's epic, issue, PR and cause as optional text; the discussion thread's first message carries it.
  z.object({ ...common, ...bareLaunchFields, op: z.literal('discuss'), text: nonBlank.optional() }),
  // PICKER-55: `until` is an ISO time with offset; null or absent snoozes until the option changes.
  z.object({ ...common, op: z.literal('snooze'), until: z.string().nullable().optional() }),
  z.object({ ...common, op: z.literal('close'), as: z.enum(['done', 'dropped']).optional() }),
  z.object({ ...common, op: z.literal('accept-item'), itemText: nonBlank }),
  z.object({ ...common, op: z.literal('file-follow-up'), itemText: nonBlank, text: nonBlank }),
  // docketship#3860: the answer box of an owner input on an approve card: the input's name and the owner's text. The hub posts them as one `**Answer:**` comment on the story's issue.
  z.object({ ...common, op: z.literal('answer-input'), input: nonBlank, text: nonBlank }),
  // The Flag button on a needs card: the owner's optional note, the card's rendered text and the bucket the page showed.
  z.object({ ...common, op: z.literal('flag'), note: z.string().optional(), cardText: nonBlank, bucket: z.string().optional() }),
  // #313: Reply sends `text` to the row's current thread; Bind names the T3 thread to bind to the row's subject.
  z.object({ ...common, op: z.literal('reply'), text: nonBlank }),
  // docketship#4104: a comment on one diff line of a PR row goes to the PR's thread with its location; it posts nothing to GitHub.
  z.object({ ...common, op: z.literal('comment-line'), ...lineCommentFields }),
  z.object({ ...common, op: z.literal('bind'), threadId: nonBlank }),
  // #363: Merge and Merge now carry the head sha the row showed; the route passes it to `gh pr merge --match-head-commit`. #3194: and the state the card showed.
  z.object({ ...common, op: z.enum(['merge', 'merge-now']), headSha: nonBlank.optional(), shownState: z.enum(SHOWN_STATES).optional() }),
  z.object({ ...common, op: z.enum(NO_ARG_OPS) }),
])

export type ActionBody = z.infer<typeof ActionBodySchema>

export type ParsedAction = { ok: true; request: ActionBody } | { ok: false; error: string }

/** Validates a request body. The error names the first failing field. */
export function parseActionRequest(body: unknown): ParsedAction {
  const parsed = ActionBodySchema.safeParse(body)
  if (parsed.success) return { ok: true, request: parsed.data }
  const issue = parsed.error.issues[0]
  const where = issue === undefined || issue.path.length === 0 ? 'body' : issue.path.join('.')
  return { ok: false, error: `${where}: ${issue?.message ?? 'invalid action request'}` }
}
