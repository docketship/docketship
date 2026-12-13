// The two prose fields the expand panel shows for a story or epic (#440): About, the opening paragraph of the issue body, and Goal, the
// body of a `## Goal` section. Both read plain text from the issue body the GitHub reader already holds.

const FENCE = /^\s*(```|~~~)/
const HEADING = /^#{1,6}\s/
const GOAL_HEADING = /^#{1,6}\s*Goal\s*:?\s*$/i

/**
 * docketship#3273: a copy of `text` that keeps no reference to the body it was cut from. `split`, `trim` and a one-element `join` return slices of the body, and a held page row would keep the whole
 * body alive for its few lines. The copy is a property key, as in `src/core/intern-strings.ts`: V8 copies the characters into a string of their own and the string table holds it weakly.
 */
const own = (text: string): string => Object.keys({ [text]: 0 })[0] ?? text

/** The text of each fenced block removed, so a leading `yaml` header is not read as prose. */
function withoutFences(lines: readonly string[]): string[] {
  const out: string[] = []
  let open = false
  for (const line of lines) {
    if (FENCE.test(line)) {
      open = !open
      continue
    }
    if (!open) out.push(line)
  }
  return out
}

/** The first paragraph of the body that is not a heading or a fenced block, joined onto one line; null when there is none. */
export function aboutOf(body: string): string | null {
  const lines = withoutFences(body.split(/\r\n|\r|\n/))
  const start = lines.findIndex((l) => l.trim() !== '' && !HEADING.test(l))
  if (start === -1) return null
  const paragraph: string[] = []
  for (const line of lines.slice(start)) {
    if (line.trim() === '' || HEADING.test(line)) break
    paragraph.push(line.trim())
  }
  return own(paragraph.join(' '))
}

/** The paragraph text under a `## Goal` heading, up to the next heading; null when the body has no such section or it is empty. */
export function goalOf(body: string): string | null {
  const lines = withoutFences(body.split(/\r\n|\r|\n/))
  const at = lines.findIndex((l) => GOAL_HEADING.test(l))
  if (at === -1) return null
  const text: string[] = []
  for (const line of lines.slice(at + 1)) {
    if (HEADING.test(line)) break
    text.push(line.trim())
  }
  const joined = text.join(' ').replace(/\s+/g, ' ').trim()
  return joined === '' ? null : own(joined)
}

const REFS_RE = /\brefs?\s+((?:[\w.-]+\/[\w.-]+)?#\d+)/gi

/** docketship#53: the issues a PR body names with `refs #N` or `ref owner/repo#N` outside fenced blocks, as `owner/repo#N` (a bare `#N` is in `repo`), each once in order. A PR that links its story this way has an empty `closes`. */
export function refsOf(body: string, repo: string): string[] {
  const text = withoutFences(body.split(/\r\n|\r|\n/)).join('\n')
  const found = [...text.matchAll(REFS_RE)].map((m) => (m[1]!.startsWith('#') ? `${repo}${m[1]}` : m[1]!))
  return [...new Set(found)]
}
