// What an Approve card tells the owner about a story: its outcome sentence and its Done-when lines, each marked build or owner. Pure.
import { doneWhenEdges } from './done-when-items.js'
import type { StoryAsk } from './model.js'

const OUTCOME_MAX = 300
const BUILD_TAGS = new Set(['test', 'cmd', 'journey'])
/** `- test: x`, `- `owner:` x` and `- [ ] cmd: x`; the first group is the checkbox's mark. A bullet with no leading `tag:` word is not a recognised check. */
const DONE_BULLET_RE = /^\s*[-*]\s*(?:\[([ xX])\]\s*)?(?:`((?:[Tt]he\s+owner|[A-Za-z][\w-]*)):`|((?:[Tt]he\s+owner|[A-Za-z][\w-]*)):)\s*(.*)$/

const plain = (text: string): string => text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim()

/** The first non-empty paragraph before the first `##` heading, in plain text, cut at 300 characters on a word boundary. */
function outcomeOf(lines: readonly string[]): string {
  const paragraph: string[] = []
  for (const line of lines) {
    if (/^#{2,}\s/.test(line)) break
    if (/^#\s/.test(line) || /^\s*<!--/.test(line)) continue
    if (line.trim() === '') {
      if (paragraph.length > 0) break
      continue
    }
    paragraph.push(line.trim())
  }
  const text = plain(paragraph.join(' '))
  if (text.length <= OUTCOME_MAX) return text
  const cut = text.slice(0, OUTCOME_MAX)
  const space = cut.lastIndexOf(' ')
  return `${(space > 0 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}…`
}

/** The tagged bullets of the Done-when section. `test`, `cmd` and `journey` are checks automation runs; any other tag (the owner's name, `owner`) is a step only the owner closes. */
function doneWhenOf(lines: readonly string[]): StoryAsk['doneWhen'] {
  const items: StoryAsk['doneWhen'] = []
  const edges = doneWhenEdges(lines)
  let inDoneWhen = false
  for (const [i, line] of lines.entries()) {
    const edge = edges[i] ?? null
    if (edge !== null) inDoneWhen = edge === 'open'
    if (!inDoneWhen) continue
    const bullet = DONE_BULLET_RE.exec(line)
    if (bullet === null) continue
    const tag = bullet[2] ?? bullet[3] ?? ''
    items.push({ tag, text: plain(bullet[4] ?? ''), kind: BUILD_TAGS.has(tag.toLowerCase()) ? 'build' : 'owner', ...(bullet[1] === ' ' ? { unticked: true as const } : {}), ...(bullet[1] === 'x' || bullet[1] === 'X' ? { ticked: true as const } : {}) })
  }
  return items
}

/** The outcome and Done-when lines of a story body; null when the body has neither. */
export function storyAskFacts(body: string): StoryAsk | null {
  const lines = body.split(/\r\n|\r|\n/)
  const outcome = outcomeOf(lines)
  const doneWhen = doneWhenOf(lines)
  return outcome === '' && doneWhen.length === 0 ? null : { outcome, doneWhen }
}
