// docketship#3257: a thread that asks the owner to run something writes a Run step beside its brief, as a comment that opens with
// `<!-- docketship:run {json} -->`. Pure: a comment in, a validated step out; the gate and the paste-ready block are computed here too.
import { z } from 'zod'
import { stepMachineName } from './step-machine.js'

const MARKER_RE = /^\s*<!--\s*docketship:run\s+([\s\S]*?)\s*-->/

const OneLine = z.string().trim().min(1).max(2000).refine((text) => !/[\r\n]/.test(text), 'one line')
/** A path inside the repo: relative, no `..` segment. */
const InRepoDir = z.string().trim().min(1).max(400).refine((dir) => !dir.startsWith('/') && !dir.split('/').includes('..'), 'a path inside the repo')

const WhenSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('now'), sha: z.string().trim().min(4).max(64) }),
  z.strictObject({ kind: z.literal('after-merge'), pr: z.number().int().positive(), base: OneLine }),
])

const RunSchema = z.strictObject({
  when: WhenSchema,
  where: z.strictObject({
    machine: OneLine.optional(),
    repo: z.string().trim().regex(/^[\w.-]+\/[\w.-]+$/, 'owner/repo'),
    ref: OneLine.optional(),
    dir: InRepoDir.default('.'),
    awsProfile: OneLine.optional(),
  }),
  command: OneLine,
  changes: OneLine,
})

type RunWhen =z.infer<typeof WhenSchema>
/** A Run step with the defaults filled: `where.ref` is the sha of a `now` step and the base of an `after-merge` step. */
export interface RunStep {
  when: RunWhen
  where: { machine: string; repo: string; ref: string; dir: string; awsProfile?: string }
  command: string
  /** `read-only`, or the resources the step changes. */
  changes: string
}

/** The state of the PR an `after-merge` step waits on, as the hub reads it. */
export type RunPrState = 'open' | 'merged' | 'closed'

/** A Run step with the state of the PR it names, as the hub read it with the comment. `prState` is null when the hub holds none. */
export interface RunRead {
  step: RunStep
  prState: RunPrState | null
}

interface RunGate {
  open: boolean
  label: string
  /** The PR number the step waits on while the gate is closed on it. */
  waitsOn?: number
}

/** What the card shows for a Run step: the step, its resolved gate, and the block the hub built. */
export interface RunCard {
  step: RunStep
  gate: RunGate
  block: string
}

const refOf = (when: RunWhen): string => (when.kind === 'now' ? when.sha : when.base)

/** The comment body for a Run step. `-->` inside a field is escaped so it cannot end the comment early. */
export function runCommentText(run: RunStep): string {
  const { where, ...rest } = run
  const json = JSON.stringify({ ...rest, where }).replace(/-->/g, '--\\u003e')
  return `<!-- docketship:run ${json} -->`
}

/** A Run step from parsed JSON with the defaults filled, or the schema's complaint. */
export function parseRunJson(json: unknown): { ok: true; step: RunStep } | { ok: false; error: string } {
  const parsed = RunSchema.safeParse(json)
  if (!parsed.success) return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join('.') || 'run'}: ${i.message}`).join('; ') }
  const { when, where, command, changes } = parsed.data
  return { ok: true, step: { when, where: { machine: where.machine ?? stepMachineName(), repo: where.repo, ref: where.ref ?? refOf(when), dir: where.dir, ...(where.awsProfile === undefined ? {} : { awsProfile: where.awsProfile }) }, command, changes } }
}

/** A step that changes nothing runs in the thread, with its output in the brief's Evidence; it never reaches the owner's card. */
export const isReadOnly = (run: RunStep): boolean => /^read[- ]only\b/i.test(run.changes.trim())

/** The Run step in a comment body, or null when the comment is not a Run comment or fails the schema. The marker must open the comment, so a quoted copy in a reply does not count. */
export function parseRunComment(comment: string): RunStep | null {
  const match = MARKER_RE.exec(comment)
  if (match === null) return null
  let json: unknown
  try {
    json = JSON.parse(match[1] ?? '')
  } catch {
    return null
  }
  const parsed = parseRunJson(json)
  return parsed.ok ? parsed.step : null
}

/** The newest valid Run step among the comments, in posting order. */
export function newestRun(comments: readonly string[]): RunStep | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const run = parseRunComment(comments[i] ?? '')
    if (run !== null) return run
  }
  return null
}

/** docketship#4415: how a `docketship:run-output` comment opens. */
const RUN_OUTPUT_MARKER = '<!-- docketship:run-output -->'
/** docketship#4415: the comment the hub posts once a Run box sent an after-merge step's output to the thread. It holds none of the output, which can hold secrets. */
export const RUN_OUTPUT_COMMENT = `${RUN_OUTPUT_MARKER}\nThe output of this story's after-merge Run step was sent from its card to the thread.`

/** The message a Run box sends to the thread: what ran, then the pasted output. */
export const runOutputText = (run: RunStep, output: string): string => `Ran \`${run.command}\` at ${run.where.ref} on ${run.where.machine}:\n\n${output.trim()}`

/** True when `text` is the Run box's message for the after-merge step `run`, with some output in it. */
export function isAfterMergeOutput(run: RunStep, text: string): boolean {
  const lead = runOutputText(run, '')
  return run.when.kind === 'after-merge' && text.startsWith(lead) && text.slice(lead.length).trim() !== ''
}

/** docketship#4415: true when the newest Run step among the comments is `after-merge` and no `docketship:run-output` comment follows it. */
export function awaitsRunOutput(comments: readonly string[]): boolean {
  for (let i = comments.length - 1; i >= 0; i--) {
    const comment = comments[i] ?? ''
    if (comment.trimStart().startsWith(RUN_OUTPUT_MARKER)) return false
    const run = parseRunComment(comment)
    if (run !== null) return run.when.kind === 'after-merge'
  }
  return false
}

/** The gate of a step: `now` is open; `after-merge` is open once the named PR has merged into the base, and closed on any other state (including none known). */
export function runGate(run: RunStep, prState: RunPrState | null): RunGate {
  const when = run.when
  if (when.kind === 'now') return { open: true, label: `Runs now, at ${when.sha.slice(0, 7)}` }
  if (prState === 'merged') return { open: true, label: `Runs after #${when.pr} merged into ${when.base}; ${when.base} holds it now` }
  if (prState === 'closed') return { open: false, label: `#${when.pr} closed without merging; this step cannot run`, waitsOn: when.pr }
  return { open: false, label: `Waits on #${when.pr} merging into ${when.base}`, waitsOn: when.pr }
}

/** A single-quoted shell word; an embedded `'` closes the quote, escapes itself and reopens it. */
const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`

/**
 * The paste-ready block: a fresh worktree at the exact ref (from a temporary clone, so the owner's own checkouts stay as they are), a move into `dir`, `AWS_PROFILE`,
 * the command with its output teed to a file, that file's path, and the worktree removed. Runs in a subshell, so a failed step never closes the owner's terminal.
 * Every field but the command is shell-quoted; the command is the exact step the thread names and runs as written.
 */
export function runBlock(run: RunStep): string {
  const { repo, ref, dir, awsProfile } = run.where
  return [
    '(',
    '  set -uo pipefail',
    '  base="$(mktemp -d)"; out="$base/output.log"',
    `  git clone --quiet --no-checkout ${quote(`https://github.com/${repo}.git`)} "$base/repo" || exit 1`,
    `  git -C "$base/repo" fetch --quiet origin ${quote(ref)} || exit 1`,
    '  git -C "$base/repo" worktree add --quiet --detach "$base/wt" FETCH_HEAD || exit 1',
    `  cd "$base/wt"/${quote(dir)} || exit 1`,
    ...(awsProfile === undefined ? [] : [`  export AWS_PROFILE=${quote(awsProfile)}`]),
    `  status=0; { ${run.command}; } 2>&1 | tee "$out" || status=$?`,
    '  echo "Output saved to: $out"',
    '  cd "$base" && git -C "$base/repo" worktree remove --force "$base/wt"',
    '  exit $status',
    ')',
  ].join('\n')
}

/** The card's Run step: the step, its gate and its block. */
export function runCard(read: RunRead): RunCard {
  return { step: read.step, gate: runGate(read.step, read.prState), block: runBlock(read.step) }
}
