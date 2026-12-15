// docketship#3488: the first output line of the `docketship done-check` comment on a PR, for the red row's `failing` list.
// The comment's shape is written by `commentBody` in src/done-check/done-check.ts: a head line, then one block per item, each
// `- [x]|[ ] **<status>**: <reason>`, the item text, and (when the item printed output) a fenced block of `[<sha7>] <line>` lines.
// Pure: no I/O.
import { parseMarkdown, positionOf } from '../../packages/markdown/src/index.ts'

/** The commit status context `docketship done-check` posts (src/done-check/done-check.ts `DONE_CHECK_CONTEXT` is this value). */
export const DONE_WHEN_CONTEXT = 'docketship/done-when'

/** docketship#4144: the commit status context a flux PR's `journey:` items post. */
export const JOURNEYS_CONTEXT = 'docketship/journeys'

/** docketship#4815: the contexts only a done-check run posts, so only another run replaces a red one. */
export const DONE_CHECK_CONTEXTS: ReadonlySet<string> = new Set([DONE_WHEN_CONTEXT, JOURNEYS_CONTEXT])

/** docketship#3877: the value of the `done-check` automation record a run writes when it judged a body untrusted and ran no command. */
export const UNTRUSTED_BODY_VALUE = 'untrusted body'

/**
 * docketship#4331: the refusal record's value, stamped with the hub build whose trust rule judged the body (`untrusted body@<build>`). Without a build it is {@link UNTRUSTED_BODY_VALUE}, the form
 * every refusal took before this story.
 */
export const untrustedBodyValue = (buildId: string | undefined): string => (buildId === undefined || buildId === '' ? UNTRUSTED_BODY_VALUE : `${UNTRUSTED_BODY_VALUE}@${buildId}`)

/** docketship#4331: the build stamped on an `untrusted body` record (null for an unstamped one), or undefined when `value` is not an `untrusted body` record. */
export function untrustedBodyBuild(value: string | null): string | null | undefined {
  if (value === UNTRUSTED_BODY_VALUE) return null
  return value !== null && value.startsWith(`${UNTRUSTED_BODY_VALUE}@`) ? value.slice(UNTRUSTED_BODY_VALUE.length + 1) : undefined
}

/** The first characters of a done-check comment: the head line writes the commit sha in a code span right after them. */
const COMMENT_HEAD_PREFIX = 'docketship done-check at `'
/** True when `body` is a `docketship done-check` comment the hub wrote (its head line). */
export function isDoneCheckComment(body: string): boolean {
  return body.startsWith(COMMENT_HEAD_PREFIX)
}

const UNMET_PREFIX = '- [ ] **'
const STATUS_RE = /^[a-z-]+$/
const STAMP = /^\[[0-9a-f]{7}\] ?/
const CUT_MARKER = /^\(\d+ earlier lines cut\)$/
/** `commentBody` writes the cut marker line (`[abcdef0] (6 earlier lines cut)`) with no indent, inside a fence it indents by two. */
const CUT_LINE = /^\[[0-9a-f]{7}\] \(\d+ earlier lines cut\)$/

/** The reason after the status in an unmet item's first line (`- [ ] **fail**: exited 1`), '' when it has none; undefined when the line is no such item. */
function unmetReason(line: string): string | undefined {
  if (!line.startsWith(UNMET_PREFIX)) return undefined
  const rest = line.slice(UNMET_PREFIX.length)
  const close = rest.indexOf('**')
  if (close < 1 || !STATUS_RE.test(rest.slice(0, close))) return undefined
  const tail = rest.slice(close + 2)
  if (tail === '') return ''
  return tail.startsWith(': ') ? tail.slice(2) : undefined
}

/**
 * The first output line of the first unmet item in one done-check comment (its reason when the item printed none); null when every item is met. The comment is one list: an item is
 * a checkbox, its text is nested under it, and the output it printed is the fenced block under it.
 */
function lineOfComment(comment: string): string | null {
  // An unindented line ends a fence that sits in a list item, so the cut marker gets its two spaces back before the comment is read as Markdown.
  const lines = comment.split('\n').map((line) => (CUT_LINE.test(line) ? `  ${line}` : line))
  for (const list of parseMarkdown(lines.join('\n')).children) {
    if (list.type !== 'list') continue
    for (const item of list.items) {
      const at = positionOf(item)
      const reason = item.type === 'checkbox' && !item.checked && at !== undefined ? unmetReason(lines[at.line - 1] ?? '') : undefined
      if (reason === undefined) continue
      const fence = item.children.find((child) => child.type === 'fence' && child.style === 'fenced')
      for (const output of fence?.type === 'fence' ? fence.text.split('\n') : []) {
        const text = output.replace(STAMP, '').trim()
        if (text !== '' && !CUT_MARKER.test(text)) return text
      }
      return reason.trim() === '' ? null : reason.trim()
    }
  }
  return null
}

/** The line from the newest done-check comment, in posting order; null when there is none or every item in it is met. */
export function doneWhenLineOf(comments: readonly string[]): string | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const comment = comments[i] ?? ''
    if (isDoneCheckComment(comment)) return lineOfComment(comment)
  }
  return null
}

const SHA_RE = /^[0-9a-f]+$/
const COUNTS_RE = /^ \(.*\): (\d+) passed, (\d+) failed, (\d+) unrunnable/

/**
 * docketship#4328: whether the newest done-check comment, written at `headSha`, counts 0 failed and 1 or more unrunnable items. Its status is red, and a Fix thread cannot repair it:
 * no item ran and failed, and the Done-when is the story's to rewrite. False when there is no such comment, it was written at another head, or any item failed.
 */
export function doneWhenUnrunnableOnly(comments: readonly string[], headSha: string | null): boolean {
  if (headSha === null || headSha === '') return false
  for (let i = comments.length - 1; i >= 0; i--) {
    const head = (comments[i] ?? '').split('\n', 1)[0] ?? ''
    if (!head.startsWith(COMMENT_HEAD_PREFIX)) continue
    const afterTick = head.slice(COMMENT_HEAD_PREFIX.length)
    const close = afterTick.indexOf('`')
    const sha = afterTick.slice(0, close)
    const counts = close < 1 || !SHA_RE.test(sha) ? null : COUNTS_RE.exec(afterTick.slice(close + 1))
    if (counts === null) continue
    return (headSha.startsWith(sha) || sha.startsWith(headSha)) && Number(counts[2]) === 0 && Number(counts[3]) >= 1
  }
  return false
}

/** docketship#5402: the hidden line that ends the App's done-check comment on a PR. A comment whose head line cannot hold it (`COMMENT_HEAD` anchors there) carries it last. */
export const DONE_CHECK_COMMENT_MARKER = '<!-- docketship:done-check -->'

/** docketship#5402: the earlier runs a done-check comment lists; the oldest drop first. */
export const DONE_CHECK_HISTORY_LIMIT = 30

/** docketship#5402: the most of an earlier run's first line the history keeps. */
const HISTORY_LINE_CHARS = 300

/** GitHub refuses a comment over 65,536 characters; a composed comment past this many drops its history. */
const COMMENT_CHAR_LIMIT = 60_000

/** docketship#5402: as many comments as follow a done-check comment before the run posts it again. The hub reads a PR's last 20 comments, and an edit leaves the comment where it was posted. */
const DONE_CHECK_FRESH_WINDOW = 10

/** One PR comment as the done-check run reads it: its id, whether GitHub lists its author as a `Bot`, and its text. */
export interface PrComment {
  id: number
  type: string
  body: string
}

/** What putting a done-check result on a PR takes. */
export type DoneCheckWrite = { kind: 'create'; text: string } | { kind: 'update'; id: number; text: string } | { kind: 'repost'; deleteId: number; text: string }

const HISTORY_BLOCK = /<details>\n<summary>[^\n]*<\/summary>\n\n([\s\S]*?)\n\n<\/details>/

/** The first lines of the earlier runs a done-check comment lists, newest first. */
function historyOf(comment: string): string[] {
  const block = HISTORY_BLOCK.exec(comment)?.[1] ?? ''
  return block.split('\n').filter((line) => line.startsWith('- docketship done-check at '))
}

/**
 * docketship#5402: the text of the done-check comment after a run. It opens with `result`, the new run's comment, so `doneWhenLineOf` and `doneWhenUnrunnableOnly` read the new run.
 * Each earlier run is one line (its first) in a `<details>` block, newest first, up to `DONE_CHECK_HISTORY_LIMIT`; the earlier item logs are dropped. The marker is last.
 */
export function composeDoneCheckComment(result: string, previous: string | null): string {
  const head = result.trimEnd()
  const earlier = previous === null ? [] : [`- ${(previous.split('\n', 1)[0] ?? '').slice(0, HISTORY_LINE_CHARS)}`, ...historyOf(previous)].slice(0, DONE_CHECK_HISTORY_LIMIT)
  const withHistory = earlier.length === 0 ? '' : `\n\n<details>\n<summary>Earlier runs (${earlier.length})</summary>\n\n${earlier.join('\n')}\n\n</details>`
  const composed = `${head}${withHistory}\n\n${DONE_CHECK_COMMENT_MARKER}\n`
  return composed.length > COMMENT_CHAR_LIMIT ? `${head}\n\n${DONE_CHECK_COMMENT_MARKER}\n` : composed
}

/**
 * docketship#5402: what putting `result` on the PR takes, given its comments in posting order. The newest comment a `Bot` wrote that ends in the marker is the App's; a person's
 * comment is never edited, even with the marker in it. Edited in place unless `DONE_CHECK_FRESH_WINDOW` or more comments came after it, then deleted and posted again.
 */
export function planDoneCheckWrite(comments: readonly PrComment[], result: string): DoneCheckWrite {
  let at = -1
  for (let i = comments.length - 1; i >= 0 && at < 0; i--) if (comments[i]?.type === 'Bot' && (comments[i]?.body ?? '').trimEnd().endsWith(DONE_CHECK_COMMENT_MARKER)) at = i
  const existing = at >= 0 ? comments[at] : undefined
  if (existing === undefined) return { kind: 'create', text: composeDoneCheckComment(result, null) }
  const text = composeDoneCheckComment(result, existing.body)
  return comments.length - 1 - at < DONE_CHECK_FRESH_WINDOW ? { kind: 'update', id: existing.id, text } : { kind: 'repost', deleteId: existing.id, text }
}
