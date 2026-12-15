// The `cmd:` and `journey:` bullets of a body's `## Done when` section, as `done-check` reads them (#950), and the lint that
// names a `cmd:` item no shell can run (#3484). Pure: no I/O. `src/done-check/done-check.ts` runs what this file parses.
import { createHash } from 'node:crypto'
import { parseMarkdown, positionOf, type BlockNode, type CheckboxNode, type DocumentNode, type ListItemNode } from '../../packages/markdown/src/index.ts'

/** One `cmd:` or `journey:` bullet under `## Done when`, in order. */
export interface DoneWhenItemLine {
  tag: 'cmd' | 'journey'
  /** The bullet's line as written. */
  line: string
  /** The text after the tag. */
  rest: string
  /** docketship#4323: a `cmd:` item that can pass only once the change is deployed (`cmd: post-deploy ...`); `done-check` leaves it for the merge commit. */
  postDeploy: boolean
  /** docketship#4762: a bare `<merge sha>` span comes before the command (\`at \`<merge sha>\`: \`<command>\`\`), so `done-check` leaves the item for the merge commit. */
  atMergeSha: boolean
  /** The backticked spans of `rest`, in order. */
  spans: string[]
  /** The shell command in the item's first command-like backtick span (a bare filename or a `<slug>` path pattern is skipped, #1221), without a trailing `exits N`; null when the item has none. */
  command: string | null
  expectExit: number
  /** docketship#4277: the whole number or (docketship#4373) the text the item says `command` prints (`printedClaim`); absent when it states none. */
  expectPrints?: string
  /** docketship#4179: the commands the item joins to `command`, in order (see `joinedCommands`). The item passes only when each of them does too. */
  joined: JoinedCommand[]
  /** docketship#4181: the later backtick spans that start with a known program and that `done-check` does not run, since no join word or list comma introduces them. */
  skipped: string[]
  /** The command from `` known-bad: `<command>` ``, which must exit non-zero; null when the item declares none. */
  knownBad: string | null
}

export interface JoinedCommand {
  command: string
  expectExit: number
  /** The whole number or text the item says this command prints. */
  expectPrints?: string
}

const TICK = '`'
/** docketship#4323: the mark right after a `cmd:` tag, before the command. The word elsewhere in an item marks nothing. */
const POST_DEPLOY_RE = /^post-deploy\s+/
const NEWLINE_RE = /\r\n|\r|\n/

/** One backticked span of a line: `text` is what sits between the ticks, `index` is where the opening tick is, `end` is the index after the closing one. */
interface Span {
  text: string
  index: number
  end: number
}

/** The backticked spans of `text`, left to right: a tick, one or more characters that are no tick and no newline, a tick. A tick that opens no span is skipped. */
function backtickSpans(text: string): Span[] {
  const spans: Span[] = []
  let at = 0
  while (at < text.length) {
    if (text[at] !== TICK) {
      at++
      continue
    }
    let close = at + 1
    while (close < text.length && text[close] !== TICK && text[close] !== '\n') close++
    if (close > at + 1 && text[close] === TICK) {
      spans.push({ text: text.slice(at + 1, close), index: at, end: close + 1 })
      at = close + 1
    } else at++
  }
  return spans
}

type ItemNode = ListItemNode | CheckboxNode

/** A tag-shaped list item before the plain-bullet check: `plain` marks a bare `- cmd:` bullet, which is an item only with a program command right after the tag (docketship#4265). */
interface ItemCandidate {
  tag: 'cmd' | 'journey'
  rest: string
  plain: boolean
}

/** A checkbox item with an unticked `journey:` tag is an item only when a ref (`flux/slug`, ticked or not) follows the colon. */
const JOURNEY_REF_RE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9]/
function journeyRefFollows(afterColon: string): boolean {
  const text = afterColon.trimStart()
  return JOURNEY_REF_RE.test(text.startsWith(TICK) ? text.slice(1) : text)
}

/**
 * The tag and the text after it when the list item `node` (the AST node of source line `raw`) is a `- `cmd:` x` or `- `journey:` x` bullet, or its checkbox form
 * `- [ ] cmd: x` (#3500, #4795), or a plain `- cmd: x` bullet; null otherwise. The AST says the line is a bullet outside a fence at the right place; `raw` gives `rest` as written.
 */
function itemCandidate(node: ItemNode, raw: string): ItemCandidate | null {
  const lead = node.children[0]
  const first = lead?.type === 'paragraph' ? lead.children[0] : undefined
  const trimmed = raw.trimStart()
  if (first === undefined || (trimmed[0] !== '-' && trimmed[0] !== '*')) return null
  let body = trimmed.slice(1)
  const spaced = body.length > 0 && body.trimStart() !== body
  body = body.trimStart()
  if (node.type === 'checkbox') {
    if (body[0] !== '[' || body[2] !== ']') return null
    body = body.slice(3).trimStart()
  }
  for (const tag of ['cmd', 'journey'] as const) {
    const ticked = `${TICK}${tag}:${TICK}`
    if (first.type === 'code-span' && first.text === `${tag}:` && body.startsWith(ticked)) return { tag, rest: body.slice(ticked.length).trimStart(), plain: false }
  }
  if (first.type !== 'text') return null
  if (node.type === 'checkbox') {
    if (first.text.startsWith('cmd:') && body.startsWith('cmd:')) return { tag: 'cmd', rest: body.slice(4).trimStart(), plain: false }
    if (first.text.startsWith('journey:') && body.startsWith('journey:') && journeyRefFollows(body.slice(8))) return { tag: 'journey', rest: body.slice(8).trimStart(), plain: false }
    return null
  }
  return spaced && first.text.startsWith('cmd:') && body.startsWith('cmd:') ? { tag: 'cmd', rest: body.slice(4).trimStart(), plain: true } : null
}

/** The list item a single line is, read as its own document; null when the line is no bullet. */
function lineItem(line: string): ItemNode | null {
  const doc = parseMarkdown(line.trimStart())
  const list = doc.children[0]
  return doc.children.length === 1 && list?.type === 'list' && !list.ordered ? (list.items[0] ?? null) : null
}

/** Whether a line is an item bullet, wherever it sits in the body (#3500: `done-check-lint` strips these lines to find what the rest of a story names). */
export function isDoneWhenItemLine(line: string): boolean {
  return readItemBullet(line) !== null
}

/**
 * The tag and the text after it when the line is an item; null otherwise. docketship#4265: a plain `- cmd:` bullet is an item only when a
 * backticked program command (`isProgramSpan`) comes right after the tag. Many plain bullets are prose that quotes a path or a name
 * (`` production serves `/ko/` ``), which would run as a command and hold the merge. A plain bullet with a command that changes cloud
 * infrastructure, writes to a database or leaves the tailnet (`findRefusedChanges`) is no item either: such a line can name a step a person takes.
 * `unreadCmdLineFindings` names each plain bullet that is not an item.
 */
function readItemBullet(line: string): { tag: 'cmd' | 'journey'; rest: string } | null {
  if (!line.includes('cmd:') && !line.includes('journey:')) return null
  const node = lineItem(line)
  return node === null ? null : acceptCandidate(itemCandidate(node, line))
}

function acceptCandidate(candidate: ItemCandidate | null): { tag: 'cmd' | 'journey'; rest: string } | null {
  if (candidate === null) return null
  if (!candidate.plain) return { tag: candidate.tag, rest: candidate.rest }
  const { rest } = candidate
  const lead = backtickSpans(rest.replace(POST_DEPLOY_RE, '')).find((span) => span.index === 0)?.text
  if (lead === undefined || !isProgramSpan(splitExit(lead).command)) return null
  const commands = [splitExit(lead), ...joinedCommands(rest, backtickSpans(rest), 0)]
  return commands.some((c) => findRefusedChanges(c.command).length > 0) ? null : { tag: 'cmd', rest }
}

const EXITS_RE = /\s+exits\s+(\d+)\s*$/
const BARE_FILENAME_RE = /\.[A-Za-z0-9]{1,6}$/
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const HTTP_METHOD_RE = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT)$/

/** docketship#4762: a span that is only a value `done-check` fills names no program: it says when or where the command runs. */
const BARE_VALUE_RE = /^<(?:merge sha|pr|(?:head )?sha)>$/
function isBareValueSpan(span: string): boolean {
  return BARE_VALUE_RE.test(span.trim())
}

/**
 * Whether a backticked span reads like a command rather than a filename or a path pattern (#1221). A span with whitespace
 * (`/usr/bin/grep -n x CLAUDE.md`), or one starting `./`, `../`, `/`, `~/` or `$(`, is a command; a single token that ends in
 * an extension (`CLAUDE.md`, `mistakes/YYYY-MM-DD-<slug>.md`) is not. The first command-like span is the item's command, so
 * a prose lead-in that names a file in backticks no longer runs that filename.
 */
function isCommandSpan(span: string): boolean {
  const text = span.trim()
  if (text === '' || isBareValueSpan(text)) return false
  if (/\s/.test(text)) return true
  if (/^(?:\.{1,2}\/|\/|~\/|\$\()/.test(text)) return true
  return !BARE_FILENAME_RE.test(text)
}

/** A trailing `exits N` inside a span is the command's expected exit code, not part of the command. */
function splitExit(span: string): JoinedCommand {
  const exits = EXITS_RE.exec(span)
  return { command: span.replace(EXITS_RE, '').trim(), expectExit: exits === null ? 0 : Number(exits[1]) }
}

/** The whole text between a command and what it prints: `prints`, `outputs`, `prints only`, `prints exactly`, `exits 0 and prints`, `then prints`. */
const PRINTS_GAP_RE = /^(?:(?:and|then)\s+)?(?:exits\s+\d+\s+and\s+)?(?:prints|outputs)(?:\s+(?:only|exactly))?$/i
const WHOLE_NUMBER_RE = /^\d+$/
/** Words after the value that make it no claim about the output: a range (`` `1` or more ``, `` `16.0` or higher ``) or a unit it counts or describes (`` only `26` values ``, `` `1` line ``). */
const NOT_THE_OUTPUT_RE = /^\s*(?:or\s+(?:more|fewer|less|higher|lower|greater|later|newer|above|below)|values?|lines?|rows?|matches|match|times|entries|files?)\b/i
/** `` `CLOSED` or `MERGED` ``: the text claim names one of several outputs. A number claim keeps its first branch (docketship#4277). */
const ALTERNATIVE_RE = /^\s*,?\s*or\b/i

/** `` `0` and then `<N> passed` `` says more output follows the value. */
const THEN_RE = /^(?:and\s+)?then$/i

/** Whether a claim is a whole number, which `done-check` compares with the last stdout line (docketship#4277). Any other claim is text one output line holds (docketship#4373). */
export function isNumberClaim(claim: string): boolean {
  return WHOLE_NUMBER_RE.test(claim)
}

/**
 * docketship#4277, #4373: what an item says the command in span `index` prints: the next span, when only `PRINTS_GAP_RE` words come
 * before it and the words after it do not make it a range, a unit, one of several outputs or the first of two.
 */
function printedClaim(rest: string, matches: readonly Span[], index: number): { expectPrints?: string } {
  const command = matches[index] as Span
  const value = matches[index + 1]
  if (value === undefined) return {}
  const gap = rest.slice(command.end, value.index).trim()
  const text = value.text.trim()
  const after = rest.slice(value.end)
  const next = matches[index + 2]
  const moreOutput = next !== undefined && THEN_RE.test(rest.slice(value.end, next.index).trim()) && !isProgramSpan(next.text.trim())
  const qualified = moreOutput || NOT_THE_OUTPUT_RE.test(after) || (!isNumberClaim(text) && ALTERNATIVE_RE.test(after))
  return PRINTS_GAP_RE.test(gap) && text !== '' && !qualified ? { expectPrints: text } : {}
}

/** The text before a span ends by joining it to what came before: `and`, `then`, `and then`, `and also` or `&&`. */
const JOIN_WORD_RE = /(?:\band(?:\s+(?:then|also))?|\bthen|&&)$/i
/** A bare comma or semicolon joins a span only to a command just before it, as in `a`, `b` and `c`. */
const LIST_GAP_RE = /^[,;]$/
const PROGRAM_PATH_RE = /^(?:\.{1,2}\/|~\/|\/(?:usr\/(?:local\/)?)?s?bin\/|scripts\/|node_modules\/)/
/**
 * The program names that open a later span's command. A span after the first can be quoted output (`Tests  2 passed (2)`, `0 failed`),
 * so spaces alone do not make it a command. `rm`, `mv` and `kill` are absent: a quoted mention must not start one.
 */
const PROGRAMS: ReadonlySet<string> = new Set(
  'adb aws awk bash bazel bun cargo cat cd claude cmp curl cut deno df diff dig docker docketship du env eslint find gcloud gh git go grep head jq kubectl launchctl ls lsof make mypy nice node npm npx nvm openssl orb pipecraft playwright plutil pnpm prettier ps psql pulumi pytest python python3 rg rtk ruff sed sh shasum sha256sum sort sqlite3 ssh stat swift tail tailscale tar terraform test timeout tsc uniq uv vercel vite vitest wc which wrangler xargs yarn yq zsh'.split(' '),
)

/** Whether a later span reads as a command: `true`, `false`, a lone `./script`, or several words whose command word is a known program or a script path. */
function isProgramSpan(span: string): boolean {
  if (span === 'true' || span === 'false') return true
  const word = firstCommandWord(span)
  if (word === null || notACommandShape(word) !== null) return false
  if (!/\s/.test(span)) return span.startsWith('./')
  return PROGRAMS.has(word) || PROGRAM_PATH_RE.test(word)
}

/**
 * docketship#4179: the commands an item joins to its first one. A later span is a joined command when it reads as a program
 * (`isProgramSpan`) and the text before it ends in a join word, or is a bare comma right after a command. A file name, a status
 * context or quoted output is no command. Nothing after `known-bad:` is joined.
 * docketship#4181: a later span that reads as a program and is not joined is `skipped`: `done-check` does not run it, and the lint names it.
 */
function laterSpans(rest: string, matches: readonly Span[], first: number): { joined: JoinedCommand[]; skipped: string[] } {
  const joined: JoinedCommand[] = []
  const skipped: string[] = []
  let previousIsCommand = true
  for (let i = first + 1; i < matches.length; i++) {
    const before = matches[i - 1] as Span
    const match = matches[i] as Span
    const gap = rest.slice(before.end, match.index).trim()
    if (gap.includes('known-bad:')) break
    const span = match.text.trim()
    const program = isProgramSpan(span)
    previousIsCommand = (JOIN_WORD_RE.test(gap) || (previousIsCommand && LIST_GAP_RE.test(gap))) && program
    if (previousIsCommand) joined.push({ ...splitExit(span), ...printedClaim(rest, matches, i) })
    else if (program) skipped.push(span)
  }
  return { joined, skipped }
}

function joinedCommands(rest: string, matches: readonly Span[], first: number): JoinedCommand[] {
  return laterSpans(rest, matches, first).joined
}

// #3696: `## Done when`, `## Done-when` and a line-leading `Done when:` (the inline form normalizeIssueBody writes) each open the section.
const DONE_WHEN_TITLE_RE = /^Done[ -]when\s*:?\s*$/i
/** Whether a heading's text names the Done when section (`Done when`, `Done-when`, either with a colon). */
export const isDoneWhenTitle = (title: string): boolean => DONE_WHEN_TITLE_RE.test(title.trim())
const DONE_WHEN_INLINE_RE = /^Done[ -]when\s*:/i
const WONT_INLINE_RE = /^Won['’]t\s*:/i
const WONT_WORD_RE = /^Won['’]t\s*:?\s*/i
const HANDOFF_TITLE_RE = /^Handoff\s*:?\s*$/i

/** #4310: a bold Won't line (`**Won't:**`, `**Won't**:`, `__Won't:__`). The AST holds it as the text `Won't:`, so the source line tells it from a plain one. */
function isBoldWont(line: string): boolean {
  const mark = line.slice(0, 2)
  if (mark !== '**' && mark !== '__') return false
  const inside = line.slice(2).trimStart()
  const word = WONT_WORD_RE.exec(inside)
  const after = word === null ? '' : inside.slice(word[0].length)
  return after.startsWith('**') || after.startsWith('__')
}

type Edge = 'open' | 'close' | null

/** The edge a source line that starts a paragraph or a list label makes: a line-leading `Done when:` opens, a line-leading `Won't:` or a bold Won't line closes. */
function inlineEdge(line: string, underHandoff: boolean): Edge {
  if (DONE_WHEN_INLINE_RE.test(line)) return underHandoff ? null : 'open'
  return WONT_INLINE_RE.test(line) || isBoldWont(line) ? 'close' : null
}

/**
 * `open` for the heading or line that starts the Done when section, `close` for one that ends it (any other heading, a line-leading `Won't:`, a bold
 * Won't line, or a Won't setext heading), `null` for each other line, one inside a fence included. docketship#4757: a line-leading `Done when:` under a
 * `## Handoff` heading is a progress label a thread wrote (`_issue-steps.md` step 5), not the story's section, so it opens nothing and the ticked bullets
 * below it are no items. A `## Done when` heading, and an inline line under any other heading, open the section as before.
 */
function edgesOf(lines: readonly string[], doc: DocumentNode): Edge[] {
  const edges: Edge[] = lines.map(() => null)
  let underHandoff = false
  const visit = (nodes: readonly BlockNode[]): void => {
    for (const node of nodes) {
      const at = positionOf(node)
      if (at === undefined) continue
      if (node.type === 'section') {
        const title = node.title.trim()
        underHandoff = HANDOFF_TITLE_RE.test(title)
        edges[at.line - 1] = isDoneWhenTitle(title) ? 'open' : 'close'
        visit(node.children)
      } else if (node.type === 'paragraph' || (node.type === 'list' && node.label !== null)) {
        const last = node.type === 'paragraph' ? at.end : at.line
        for (let n = at.line; n <= last; n++) edges[n - 1] = inlineEdge(lines[n - 1] ?? '', underHandoff)
      }
    }
  }
  visit(doc.children)
  return edges
}

/** `edgesOf` for each line of a body. */
export function doneWhenEdges(lines: readonly string[]): Edge[] {
  return edgesOf(lines, parseMarkdown(lines.join('\n')))
}

/** True when some line of the body opens a Done when section (see `doneWhenEdges`). */
export function hasDoneWhenSection(body: string): boolean {
  return doneWhenEdges(body.split(NEWLINE_RE)).includes('open')
}

/** Whether each line of a body sits under its Done when section, the line that opens it included. */
function sectionFlags(edges: readonly Edge[]): boolean[] {
  let inDoneWhen = false
  return edges.map((edge) => {
    if (edge !== null) inDoneWhen = edge === 'open'
    return inDoneWhen
  })
}

/** The lines under the body's Done when section (`edgesOf`), the line that opens it included. */
export function doneWhenLines(body: string): string[] {
  const lines = body.split(NEWLINE_RE)
  const flags = sectionFlags(doneWhenEdges(lines))
  return lines.filter((_line, i) => flags[i] === true)
}

/**
 * docketship#4768: one value for the items `done-check` runs from `body`, so the hub can tell an edit that changes them from one that does not (a `## Handoff` write, a `test:` or `owner:` line).
 * Each item counts by the text `done-check` reads, whatever its place in the list.
 */
export function doneCheckDigest(body: string): string {
  const items = [...new Set(scanDoneWhenItems(body).map((item) => `${item.tag}: ${item.rest}`.trim()))].sort()
  return createHash('sha256').update(items.join('\n')).digest('hex').slice(0, 16)
}

/** The list items (bullets and checkboxes, nested ones too) of the nodes, in source order. A fence, a quote and an `Options:` list hold none. */
function* itemsIn(nodes: readonly BlockNode[]): Generator<ItemNode> {
  for (const node of nodes) {
    if (node.type === 'section') yield* itemsIn(node.children)
    else if (node.type === 'list') {
      for (const item of node.items) {
        yield item
        yield* itemsIn(item.children)
      }
    }
  }
}

/** Each list item that sits under the body's Done when section, with its source line as written. A line inside a fence there holds no item. */
function sectionItems(body: string): Array<{ node: ItemNode; line: string }> {
  const lines = body.split(NEWLINE_RE)
  const doc = parseMarkdown(lines.join('\n'))
  const flags = sectionFlags(edgesOf(lines, doc))
  const found: Array<{ node: ItemNode; line: string }> = []
  for (const node of itemsIn(doc.children)) {
    const at = positionOf(node)
    if (at !== undefined && flags[at.line - 1] === true) found.push({ node, line: lines[at.line - 1] ?? '' })
  }
  return found
}

/** The text of the first backtick span after `known-bad:`, which must exit non-zero; null when the item declares none. */
function knownBadCommand(rest: string): string | null {
  const marker = 'known-bad:'
  for (let at = rest.indexOf(marker); at >= 0; at = rest.indexOf(marker, at + 1)) {
    const span = backtickSpans(rest.slice(at + marker.length).trimStart()).find((one) => one.index === 0)
    if (span !== undefined) return span.text.trim()
  }
  return null
}

/** The `cmd:` and `journey:` bullets under the body's Done when section, in order. A body with no such section has none. */
export function scanDoneWhenItems(body: string): DoneWhenItemLine[] {
  const items: DoneWhenItemLine[] = []
  for (const { node, line } of sectionItems(body)) {
    const bullet = acceptCandidate(itemCandidate(node, line))
    if (bullet === null) continue
    const { tag, rest } = bullet
    const matches = backtickSpans(rest)
    const spans = matches.map((m) => m.text)
    const first = spans.findIndex((s) => !s.startsWith('known-bad:') && isCommandSpan(s))
    const parsed = first === -1 ? null : splitExit(spans[first] ?? '')
    const later = first === -1 ? { joined: [], skipped: [] } : laterSpans(rest, matches, first)
    items.push({
      tag,
      line,
      rest,
      postDeploy: tag === 'cmd' && POST_DEPLOY_RE.test(rest),
      atMergeSha: spans.slice(0, Math.max(first, 0)).some((s) => s.trim() === '<merge sha>'),
      spans,
      command: parsed === null || parsed.command === '' ? null : parsed.command,
      expectExit: parsed?.expectExit ?? 0,
      ...(first === -1 ? {} : printedClaim(rest, matches, first)),
      joined: later.joined,
      skipped: later.skipped,
      knownBad: knownBadCommand(rest),
    })
  }
  return items
}

/** `<program>: <path>: No such file or directory`, with the path plain (BSD) or quoted (GNU: `‘path’`). */
// The shell quotes the path with a tick in GNU's `‘path’` and in some shells' `path'; it is not Markdown, so the tick is written as \u0060.
const NO_SUCH_FILE_RE = /^(?:[^\s:][^:]*: )?(?:sh: \d+: )?['"‘\u0060]?([^'"’\u0060:]+?)['"’\u0060]?: No such file or directory$/

/** docketship#103: the path a command's output reports as `No such file or directory`, other than `commandWord` itself; null when it names none. A program that cannot exec its argument (`nice .venv/bin/python`) exits 127 too, and the reason must name that path, not the program. */
export function missingFileOf(output: string, commandWord: string | null): string | null {
  for (const line of output.split('\n')) {
    const path = NO_SUCH_FILE_RE.exec(line.trim())?.[1]
    if (path !== undefined && path !== commandWord) return path
  }
  return null
}

/** #2037: the word the shell would run, after any leading `NAME=value` assignments; null when the command is only assignments or empty. */
export function firstCommandWord(command: string): string | null {
  // docketship#4644: `T=$(docketship gh-token o/r) && gh ...` splits at the spaces inside `$(...)`; those words belong to the substitution, and a `&&`, `||`, `;` or `|` after an assignment starts the next command.
  let depth = 0
  let afterAssignment = false
  for (const word of command.trim().split(/\s+/)) {
    if (word === '') continue
    if (depth > 0) {
      depth += (word.match(/\$\(/g) ?? []).length - (word.match(/\)/g) ?? []).length
      continue
    }
    if (afterAssignment && /^(?:&&|\|\||;|\|)$/.test(word)) continue
    if (ENV_ASSIGNMENT_RE.test(word)) {
      afterAssignment = true
      depth = Math.max(0, (word.match(/\$\(/g) ?? []).length - (word.match(/\)/g) ?? []).length)
      continue
    }
    return word
  }
  return null
}

/**
 * #3484: why the shell cannot run this command word, or null when it can. An HTTP method (`GET /api/runway`), a word that starts
 * with a capital letter (`GO`, `Run`), digits alone (quoted output such as `0 failed`, docketship#4782) and a bare filename
 * (`clean-mac.yml`) are prose or names, not programs. A word with a slash is a path the shell runs (`scripts/test.sh`).
 */
export function notACommandWord(word: string): string | null {
  if (HTTP_METHOD_RE.test(word)) return 'an HTTP method'
  if (WHOLE_NUMBER_RE.test(word)) return 'a number'
  if (/^[A-Z]/.test(word)) return 'a word that starts with a capital letter'
  if (BARE_FILENAME_RE.test(word) && !word.includes('/')) return 'a filename'
  return null
}

/** #3484: the message for the item at `number` (1-based, counting `cmd:` and `journey:` items in the order `done-check` runs them) whose first command word is `word`. */
export function cmdWordMessage(number: number, word: string): string {
  return `Done-when cmd item ${number} runs \`${word}\`, which is not a command`
}

const SLASH_WORD_DIRS = ['node_modules/', 'scripts/']

/**
 * #4002: whether a command word with a slash and no extension reads as a name rather than a path the shell runs, such as a status context
 * (`docketship/done-when`). With `pathExists` (a caller that has a checkout), the word is a name when no such path exists under the repo
 * root. Without it, the word is a name unless it starts with `node_modules/` or `scripts/`; a leading `./`, `../`, `/`, `~/` or `$` marks a path already.
 */
function isUnknownSlashWord(word: string, pathExists: ((path: string) => boolean) | undefined): boolean {
  if (!word.includes('/') || BARE_FILENAME_RE.test(word) || /^(?:\.{1,2}\/|\/|~\/)|\$/.test(word)) return false
  return pathExists === undefined ? !SLASH_WORD_DIRS.some((dir) => word.startsWith(dir)) : !pathExists(word)
}

/**
 * docketship#4348: the quote character a shell would find still open at the end of `command`, or null when every quote closes. An inner
 * backtick ends the item's code span, so the span holds half a command and its `'` or `"` never closes. Quoting follows the shell:
 * inside `'...'` nothing escapes; inside `"..."` and outside quotes a backslash escapes the next character; `$'...'` also escapes with a backslash.
 */
export function openQuote(command: string): string | null {
  let open: string | null = null
  let escapes = false
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string
    if (open === null) {
      if (c === '\\') i++
      else if (c === "'" || c === '"') {
        open = c
        escapes = c === '"' || command[i - 1] === '$'
      }
    } else if (c === '\\' && escapes) i++
    else if (c === open) open = null
  }
  return open
}

/** docketship#4348: the finding text for a command whose quote `openQuote` found open; `joined` is true for a command the item joins to its first. */
export function openQuoteMessage(command: string, quote: string, joined: boolean): string {
  return `the ${joined ? 'joined ' : ''}command \`${command}\` is cut where a backtick inside it ends the code span: the command's quote is left open (${quote}), so the shell exits 2; done-check runs no double-backtick span, so write the command without a literal backtick`
}

/** #3484: a `cmd:` item that names no runnable command: its number, the message and the bullet as written. */
export interface CmdLintFinding {
  number: number
  message: string
  line: string
}

/**
 * #3484: one finding for each `cmd:` item in a body's `## Done when` that names no runnable command: no command span, a command
 * whose first word `notACommandWord` rejects, a slash word with no extension that names no path (#4002), or only a filename in backticks.
 * Each message names the item number and the word. `pathExists` is the caller's check for a path under the repo root; see `isUnknownSlashWord`.
 * `journey:` items are not checked here; they take a number so `cmd item N` matches the order in the `done-check` comment.
 */
export function doneWhenCmdFindings(body: string, pathExists?: (path: string) => boolean): CmdLintFinding[] {
  const findings: CmdLintFinding[] = []
  scanDoneWhenItems(body).forEach((item, index) => {
    if (item.tag !== 'cmd') return
    const number = index + 1
    const flag = (message: string): void => void findings.push({ number, message, line: item.line.trim() })
    if (item.command === null) {
      const named = item.spans.find((s) => !s.startsWith('known-bad:'))
      flag(named === undefined ? `Done-when cmd item ${number} names no command: it has no backticked command` : cmdWordMessage(number, named) + (named.includes('/') ? `; done-check reads a lone path as a name, so write \`./${named.replace(/^\.\//, '')}\`` : ''))
      return
    }
    const word = firstCommandWord(item.command)
    if (word === null) flag(`Done-when cmd item ${number} names no command: \`${item.command}\` holds only assignments`)
    else if (notACommandWord(word) !== null) flag(cmdWordMessage(number, word))
    else if (notACommandShape(word) === null && isUnknownSlashWord(word, pathExists)) flag(`${cmdWordMessage(number, word)} (a word with a slash that names no path in the repo)`)
  })
  return findings
}

/** docketship#4265: one finding for each plain `- cmd:` bullet in a body's `## Done when` that is not an item (`readItemBullet`). It has no item number; the message quotes the line. */
export function unreadCmdLineFindings(body: string): Array<Omit<CmdLintFinding, 'number'>> {
  return sectionItems(body)
    .filter(({ node, line }) => itemCandidate(node, line)?.plain === true && acceptCandidate(itemCandidate(node, line)) === null)
    .map(({ line }) => ({ line: line.trim(), message: `done-check skips the Done-when line "${line.trim()}": a plain \`- cmd:\` bullet runs only when a program command in backticks comes right after the tag and no command in it changes cloud infrastructure, writes to a database or takes the machine off the tailnet` }))
}

/** #3484: the messages of `doneWhenCmdFindings`, `unreadCmdLineFindings` and the open-quote findings (#4348), which the hub adds to a story's `lint`. */
export function doneWhenCmdLint(body: string, pathExists?: (path: string) => boolean): string[] {
  return [...doneWhenCmdFindings(body, pathExists), ...unreadCmdLineFindings(body), ...openQuoteFindings(body)].map((f) => f.message)
}

/** docketship#4348: one finding for each command of a `cmd:` item (the first and each joined one) whose quote is left open (`openQuote`). */
function openQuoteFindings(body: string): Array<{ message: string }> {
  return scanDoneWhenItems(body)
    .filter((item) => item.tag === 'cmd')
    .flatMap((item) => [item.command, ...item.joined.map((j) => j.command)].map((command, i) => ({ command, i })))
    .flatMap(({ command, i }) => {
      const quote = command === null ? null : openQuote(command)
      return command === null || quote === null ? [] : [{ message: openQuoteMessage(command, quote, i > 0) }]
    })
}

/** One shell token: a quoted span (`$'...'`, `'...'`, `"..."`), an escaped character, a run of command separators, blanks, plain text, or a quote nothing closes. */
const SHELL_TOKEN_RE = /\$'(?:\\.|[^'\\])*'|'[^']*'|"(?:\\.|[^"\\])*"|\\[\s\S]|[|;&()\n]+|[^\S\n]+|[^'"\\|;&()\s$]+|[\s\S]/g
const COMMAND_SEPARATOR_RE = /^[|;&()\n]/
/** docketship#4543: the options that make a search run another program (`rg --pre`, `git grep -O` and `--open-files-in-pager`). */
const SEARCH_RUNS_PROGRAM_RE = /^(?:--pre(?:=|$)|--open-files-in-pager(?:=|$)|-[A-Za-z]*O)/

/** Whether this word, as written, is one of those options. The shell removes quotes and backslashes first, so `"-Opager"` is the same option. */
function runsAProgram(word: string): boolean {
  return SEARCH_RUNS_PROGRAM_RE.test(word.replace(/\$(?=')|['"\\]/g, ''))
}

/** docketship#4543: whether the simple command these words start is `rg`, `grep` or `git grep`, which reads a quoted argument as text. */
function isTextSearch(words: readonly string[]): boolean {
  const start = words.findIndex((word) => word !== '!' && !ENV_ASSIGNMENT_RE.test(word))
  if (start === -1) return false
  const program = (words[start] as string).split('/').at(-1)
  const searches = program === 'rg' || program === 'grep' || (program === 'git' && words[start + 1] === 'grep')
  return searches && !words.some(runsAProgram)
}

/** A quoted span the shell passes on as written: single-quoted, or double-quoted with no `$(` or backtick substitution to run. */
function isInertQuote(token: string): boolean {
  if (token.length < 2) return false
  if (token.startsWith("'") || token.startsWith("$'")) return true
  return token.startsWith('"') && !token.includes('$(') && !token.includes('`')
}

/**
 * The text the refusals below match their patterns against: the command with each quoted argument to a text search emptied
 * (`rg -c "git push" file`, docketship#4543, docketship#4561). Every other quoted string stays in, so `bash -c "..."` still reads as a run.
 */
function readAsRun(command: string): string {
  let read = ''
  let words: string[] = []
  let word = ''
  for (const [token] of command.matchAll(SHELL_TOKEN_RE)) {
    const separates = COMMAND_SEPARATOR_RE.test(token)
    if (separates || /^\s/.test(token)) {
      if (word !== '') words.push(word)
      if (separates) words = []
      word = ''
      read += token
      continue
    }
    read += isInertQuote(token) && isTextSearch(words) && !runsAProgram(word + token) ? '""' : token
    word += token
  }
  return read
}

// #3878: the runnability rules `done-check` applies to a `cmd:` item, shared so the filing lint and the runner never disagree.

const WRITE_PATTERNS: RegExp[] = [
  /\bgh\s+api\b[^|;&\n]*(?:-X|--method)\s*=?\s*(?:POST|PATCH|PUT|DELETE)\b/i,
  /\bgh\s+api\b[^|;&\n]*\s(?:-f|-F|--field|--raw-field|--input)\b/,
  /\bgh\s+(?:issue|pr)\s+(?:create|edit|comment|close|reopen|merge|review|ready)\b/,
  /\bgh\s+(?:release|label|repo|workflow|run)\s+(?:create|edit|delete|rerun|run|cancel)\b/,
  /\bgit\s+push\b/,
  /\b(?:issue-status|epic-verify)\b/,
]

/** The first write the command would make to GitHub, or null. */
export function findWrite(command: string): string | null {
  const read = readAsRun(command)
  for (const re of WRITE_PATTERNS) {
    const m = re.exec(read)
    if (m !== null) return m[0]
  }
  return null
}

const INFRA_PATTERNS: RegExp[] = [
  /\bpulumi\s+(?:up|destroy|refresh|import)\b/,
  /\bterraform\s+(?:apply|destroy|import)\b/,
  /\baws\s+(?:--[\w-]+(?:[=\s]+[^-\s]\S*)?\s+)*(?:s3\s+(?:cp|mv|rm|sync|mb|rb)|[a-z0-9-]+\s+(?:attach|create|delete|deregister|detach|invoke|modify|publish|put|reboot|register|restore|rotate|run|send|start|stop|terminate|update)(?:-[a-z0-9-]+)?)(?=\s|$)/,
]

/**
 * docketship#4179, #4182: the first change to cloud infrastructure a command would make, or null. `done-check` asks it of every command of
 * an item, the first one too. A plain bullet that names one is no item, because it can name a step a person takes (flux#209: "after
 * `./select-backend.sh` and `pulumi up`").
 */
function findInfraChange(command: string): string | null {
  const read = readAsRun(command)
  for (const re of INFRA_PATTERNS) {
    const m = re.exec(read)
    if (m !== null) return m[0]
  }
  return null
}

/** #1841: `done-check` as a command word. A path such as `tests/unit/done-check.test.ts` names the file, not a run, so a word character, `.`, `/` or `-` on either side does not match. */
const DONE_CHECK_WORD_RE = /(?<![\w./-])done-check(?![\w./-])/
/** #1841: whether the command runs `done-check`, which `done-check` refuses as recursion. */
export function runsDoneCheck(command: string): boolean {
  return DONE_CHECK_WORD_RE.test(readAsRun(command))
}

/** #1841: a command that builds the checkout, so a later command can read `dist/`. */
export const BUILD_STEP_RE = /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?build\b|\btsup\b|\bvite\s+build\b/

/**
 * docketship#4644: `docketship` as the word a shell runs: at the start of the command or after `&&`, `||`, `|`, `;`, `(` or `$(`, past any `NAME=value` words.
 * The runner words `npx [-flags]` and `pnpm exec` may stand before it: both resolve `docketship` from PATH, where done-check's shim sits (PR #5270's `npx docketship health` item failed 3 times at its merge commit).
 */
const DOCKETSHIP_RUN_RE = /(?:^|&&|\|\||[|;(]|\$\()\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:(?:npx(?:\s+-{1,2}[A-Za-z][A-Za-z-]*)*|pnpm\s+exec)\s+)?docketship(?=\s|$|\))/

/** docketship#4786: whether the command runs `docketship` with no build ahead of that run in the same command. */
export function runsUnbuiltDocketship(command: string): boolean {
  const read = readAsRun(command)
  const run = DOCKETSHIP_RUN_RE.exec(read)
  return run !== null && !BUILD_STEP_RE.test(read.slice(0, run.index))
}

/** docketship#4786: the `verify-live` item a comment tells an author to write. done-check builds nothing for it, so the item installs and builds first. */
export const VERIFY_LIVE_ITEM = '`cmd:` post-deploy `pnpm install --frozen-lockfile --ignore-scripts && pnpm build && node dist/cli.js verify-live <merge sha>`'

const GIT_PUSH_RE = /\bgit\s+push\b/
/** docketship#4581: whether the command runs `git push`. A quoted argument to a text search (`rg "git push"`) is text, not a push. */
export function runsGitPush(command: string): boolean {
  return GIT_PUSH_RE.test(readAsRun(command))
}

/** `2>&1`, `>&2`, `&>`: the `&` of a redirect separates no command. */
const REDIRECT_AMP_RE = /\d*[<>]&[\d-]*|&>>?/g
/** grep and git grep list the files without a match under `-L`, and grep builds differ on its exit code. In rg, `-L` follows links. */
const GREP_FILES_WITHOUT_MATCH_RE = /^-[A-Za-z]*L[A-Za-z]*$/
const COUNT_OPTION_RE = /^(?:-[A-Za-z]*c[A-Za-z]*|--count)$/

/** docketship#4774: the words of the text search whose exit code is the command's: its last simple command is `rg`, `grep` or `git grep`, and no `!` negates that pipeline. Null otherwise. */
function exitSearch(command: string): string[] | null {
  let words: string[] = []
  let word = ''
  let negated = false
  let last = { words: [] as string[], negated: false }
  for (const [token] of `${command.replace(REDIRECT_AMP_RE, ' ')}\n`.matchAll(SHELL_TOKEN_RE)) {
    const separates = COMMAND_SEPARATOR_RE.test(token)
    if (!separates && !/^\s/.test(token)) {
      word += token
      continue
    }
    if (word !== '') words.push(word)
    word = ''
    if (!separates || words.length === 0) continue
    negated ||= words[0] === '!'
    last = { words, negated }
    words = []
    if (token !== '|') negated = false
  }
  // `rtk proxy rg` runs rg and passes on its exit code.
  const run = last.words[0] === 'rtk' && last.words[1] === 'proxy' ? last.words.slice(2) : last.words
  if (last.negated || !isTextSearch(run)) return null
  const grep = last.words.some((w) => w.split('/').at(-1) === 'grep')
  return last.words.some((w) => w === '--files-without-match' || (grep && GREP_FILES_WITHOUT_MATCH_RE.test(w))) ? null : last.words
}

/**
 * docketship#4774: what may stand between a command and its claim (`on the PR head`, `exits 1 and`, `should`). Both claim patterns
 * are anchored at the command, so a later clause about something else is not read.
 */
const CLAIM_PLACE = String.raw`^\s*[,:]?\s*(?:\([^()]*\)\s*)?(?:(?:on|at|in|over|under|from|after|against|run)\b(?:\([^()]*\)|(?!\b(?:and|exits|prints?)\b)[^.;()])*?\s)?`
const CLAIM_LEAD = String.raw`(?:exits\s+\d+\s*,?\s*(?:and\s+)?)?(?:(?:should|must|will|now|still)\s+)?`
const EMPTY_VERB = String.raw`(?:prints?|printed|returns?|returned|finds?|found|shows?|lists?|outputs?|reports?|gives?|has|matches)`
const EMPTY_OBJECT = String.raw`(?:nothing|(?:no|zero|0)\s+(?:matches|match|lines?|hits?|results?|files?|output))`
/** Text that says the command comes back empty: `prints no match`, `returns nothing`, `exits 1 with no output`. */
const EMPTY_RESULT_RE = new RegExp(String.raw`${CLAIM_PLACE}(?:exits\s+1\s+with\s+no\s+(?:output|match(?:es)?)|${CLAIM_LEAD}${EMPTY_VERB}\s+${EMPTY_OBJECT})\b`, 'i')
/** A count of zero (`prints 0`). */
const ZERO_PRINTED_RE = new RegExp(String.raw`${CLAIM_PLACE}${CLAIM_LEAD}(?:prints?|printed|returns?|returned|outputs?)\s+(?:(?:only|exactly)\s+)?0(?![\w:]|\.\d|\s+or\b)`, 'i')
/** Words after the empty result that leave room for some output (`nothing outside the guard`, `nothing, or only read routes`, `no line for X`), so the search can exit 0. */
const QUALIFIED_RESULT_RE = /^\s*,?\s*(?:or|for|about|above|below|over|outside|except|other\s+than|besides|beyond|apart|but|that|which|whose|naming|mentioning|containing|with|from|under|unless|where)\b/i

/** `counts` is true for a `-c` search: it prints 0 and exits 1 on no match, so a count of zero is an empty result too. */
function saysEmpty(prose: string, counts: boolean): boolean {
  const claim = EMPTY_RESULT_RE.exec(prose) ?? (counts ? ZERO_PRINTED_RE.exec(prose) : null)
  return claim !== null && !QUALIFIED_RESULT_RE.test(prose.slice(claim[0].length))
}

/** The item's text after the span at `index`, up to `known-bad:` or the next program span. A span of `0` reads as `0`; each other span reads as `_`. */
function proseAfter(rest: string, matches: readonly Span[], index: number): string {
  let prose = ''
  let from = matches[index]?.end ?? 0
  for (const next of matches.slice(index + 1)) {
    const gap = rest.slice(from, next.index)
    prose += gap
    if (gap.includes('known-bad:') || isProgramSpan(next.text.trim())) return prose.split('known-bad:')[0] as string
    prose += next.text.trim() === '0' ? '0' : '_'
    from = next.end
  }
  return (prose + rest.slice(from)).split('known-bad:')[0] as string
}

/**
 * docketship#4774: one finding for each command of a `cmd:` item that expects exit 0, ends in a text search, and that the item says
 * comes back empty or, for a `-c` count, prints 0. `rg` and `grep` exit 1 on no match, so that item fails whenever its claim holds. Item numbers match `doneWhenCmdFindings`.
 */
export function noMatchExitFindings(body: string): CmdLintFinding[] {
  return scanDoneWhenItems(body).flatMap((item, position) => {
    if (item.tag !== 'cmd' || item.command === null) return []
    const run: JoinedCommand[] = [{ command: item.command, expectExit: item.expectExit }, ...item.joined]
    const matches = backtickSpans(item.rest)
    const findings: CmdLintFinding[] = []
    let next = 0
    matches.forEach((match, index) => {
      const one = run[next]
      if (one === undefined || splitExit(match.text).command !== one.command) return
      next++
      const search = one.expectExit === 0 ? exitSearch(one.command) : null
      if (search === null) return
      if (!saysEmpty(proseAfter(item.rest, matches, index), search.some((w) => COUNT_OPTION_RE.test(w)))) return
      const message = `the item says \`${one.command}\` finds no match, and a search with no match exits 1 while done-check expects 0, so the item always fails; end the span with \`exits 1\`: \`${one.command} exits 1\``
      findings.push({ number: position + 1, message, line: item.line.trim() })
    })
    return findings
  })
}

const SQL_WRITE = String.raw`(?:insert\s+into|update\s+\S+\s+set|delete\s+from|drop\s+(?:table|database|schema|index|view)|truncate|alter\s+(?:table|database|schema)|create\s+(?:table|index|database|schema)|grant|revoke)\b`
const DATABASE_PATTERNS: RegExp[] = [
  new RegExp(String.raw`\b(?:psql|mysql|mariadb|sqlite3|mongosh)\b[^|;&\n]*\b${SQL_WRITE}`, 'i'),
  /\b(?:dropdb|createdb|dropuser|createuser|pg_restore|mysqladmin\s+(?:drop|create))\b/,
  /\bprisma\s+(?:migrate\s+(?:deploy|dev|reset)|db\s+(?:push|execute))\b/,
  /\bdrizzle-kit\s+(?:push|migrate|drop)\b/,
  /\bknex\s+migrate:(?:latest|up|down|rollback)\b/,
  /\balembic\s+(?:upgrade|downgrade)\b/,
  /\brails\s+db:(?:migrate|drop|reset|seed|setup)\b/,
  /\btypeorm\s+migration:(?:run|revert)\b/,
]

/**
 * docketship#4309: the first write to a database a command's text shows (a SQL client run with a write statement, a migration CLI, a
 * database admin command), or null. A script that writes through its own code (`python scripts/repair.py --repair`) shows nothing in its
 * text and is not caught. `done-check` asks it of every command through `findRefusedChanges`.
 */
function findDatabaseWrite(command: string): string | null {
  for (const re of DATABASE_PATTERNS) {
    const m = re.exec(command)
    if (m !== null) return m[0]
  }
  return null
}

/**
 * docketship#4814, #4834: `tailscale down` or `tailscale logout`, with any flags before the verb, by bare name or by path (the macOS app's
 * binary too). Either would cut the tailnet of whichever machine runs `done-check`; the first capture group is the verb.
 */
const TAILNET_CUT_RE = /\btailscale["']?\s+(?:--?[\w-]+(?:=\S*|\s+(?!(?:down|logout)(?![\w-]))[^-\s]\S*)?\s+)*(down|logout)(?![\w-])/i

/** docketship#4834: `launchctl bootout`, by bare name or by path. It stops a running launchd service of whichever machine runs `done-check`. */
const SERVICE_STOP_RE = /\blaunchctl["']?\s+bootout(?![\w-])/i

/** A change no unattended run may make: its lint rule, and what a command that makes it does. */
export interface RefusedChange {
  rule: 'infra-change' | 'database-write' | 'tailnet-cut' | 'service-stop'
  does: string
}

/** docketship#4814: every change in a command for which `done-check` does not start it, so the runner and both lints refuse the same commands. */
export function findRefusedChanges(command: string): RefusedChange[] {
  const found: RefusedChange[] = []
  const infra = findInfraChange(command)
  if (infra !== null) found.push({ rule: 'infra-change', does: `changes cloud infrastructure (${infra})` })
  const database = findDatabaseWrite(command)
  if (database !== null) found.push({ rule: 'database-write', does: `writes to a database (${database})` })
  const asRun = readAsRun(command)
  const tailnetVerb = TAILNET_CUT_RE.exec(asRun)?.[1]
  if (tailnetVerb !== undefined) found.push({ rule: 'tailnet-cut', does: `takes the machine off the tailnet (tailscale ${tailnetVerb.toLowerCase()})` })
  if (SERVICE_STOP_RE.test(asRun)) found.push({ rule: 'service-stop', does: 'stops a running service (launchctl bootout)' })
  return found
}

/** The first `<...>` placeholder left in a command after `<pr>`, `<sha>`, `<head sha>` and `<merge sha>` (which `done-check` fills or defers); null when none. */
export function unfilledPlaceholder(command: string): string | null {
  return /<[A-Za-z][^<>\n]*>/.exec(command.replace(/<merge sha>/g, '').replace(/<pr>/g, '').replace(/<(?:head )?sha>/g, ''))?.[0] ?? null
}

/** #3878: file extensions a shell cannot run as a command; a path word ending in one is a data file named in prose. */
const NON_EXECUTABLE_EXT_RE = /\.(?:json|md|yml|yaml|txt|csv|toml|lock|css|html|tsx|png)$/i

/**
 * #3878: why a command word is not a command by its shape, with no PATH lookup: it ends in `:` (`owner:`), holds `*` (`domain/*`), or
 * holds `/` and ends in `/` or in a non-executable extension (`services/api/coverage-map.json`). A path ending in `.sh`, `.py`, `.js`
 * or with no extension (`scripts/test.sh`, `node_modules/.bin/vitest`) passes: `done-check` runs it from the repo root. Null when the shape reads as a command.
 */
export function notACommandShape(word: string): string | null {
  if (word.endsWith(':')) return 'a word ending in a colon'
  if (word.includes('*')) return 'a glob'
  if (word.includes('/')) {
    if (word.endsWith('/')) return 'a directory path'
    if (NON_EXECUTABLE_EXT_RE.test(word)) return 'a path to a data file'
  }
  return null
}

/**
 * #3878: one finding for each `cmd:` item whose command `done-check` would mark unrunnable: an unfilled placeholder, a write to GitHub,
 * or a first word `notACommandShape` rejects. A word `notACommandWord` already rejects, and an item with no command, belong to
 * `doneWhenCmdFindings`. Item numbers match that function's.
 */
function doneWhenRunnabilityFindings(body: string): CmdLintFinding[] {
  const findings: CmdLintFinding[] = []
  scanDoneWhenItems(body).forEach((item, index) => {
    if (item.tag !== 'cmd' || item.command === null) return
    const number = index + 1
    const flag = (message: string): void => void findings.push({ number, message: `Done-when cmd item ${number} ${message}`, line: item.line.trim() })
    const commands = [item.command, ...item.joined.map((j) => j.command)]
    const placeholder = commands.map(unfilledPlaceholder).find((found) => found !== null)
    if (placeholder != null) return flag(`names ${placeholder}, which has no value before the merge`)
    const write = commands.map(findWrite).find((found) => found !== null)
    if (write != null) return flag(`writes to GitHub or the tracker (${write}); done-check cannot run it`)
    for (const [index, one] of [...commands, ...(item.knownBad === null ? [] : [item.knownBad])].entries()) {
      const refused = findRefusedChanges(one)[0]
      if (refused === undefined) continue
      const lead = index === 0 ? '' : index < commands.length ? 'joins a command that ' : 'has a known-bad command that '
      return flag(`${lead}${refused.does}; done-check cannot run it`)
    }
    const word = firstCommandWord(item.command)
    if (word === null || notACommandWord(word) !== null) return
    const shape = notACommandShape(word)
    if (shape !== null) flag(`runs \`${word}\`, which is not a command (${shape})`)
  })
  return findings
}

/** #3878: the messages of `doneWhenRunnabilityFindings`. */
export function doneWhenRunnabilityLint(body: string): string[] {
  return doneWhenRunnabilityFindings(body).map((f) => f.message)
}
