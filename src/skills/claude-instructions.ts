// The managed block `docketship skills install` keeps in `~/.claude/CLAUDE.md`, and the text `docketship skills instructions` prints for a shared repo's AGENTS.md or CLAUDE.md.
// Pure text functions: the caller reads and writes the file. A block sits between two marker comments, so an update replaces only that block and an uninstall removes only it.
export const CLAUDE_MD_START = '<!-- docketship:start -->'
export const CLAUDE_MD_END = '<!-- docketship:end -->'

export const AGENT_INSTRUCTIONS_BODY = `## docketship

In a repo that docketship tracks, when asked to file a story or issue, or to break work into an epic, load the \`docketship\` skill and follow its story format:

- File with \`docketship story file <owner/repo> --parent <epic> --title "..." --body-file <file>\`. Do not use \`gh issue create --parent\`.
- Write each \`## Done when\` line with a tag: \`test:\`, \`cmd:\`, \`owner:\` or \`journey:\`. Add a \`## Won't\` section.
- Lint the body with \`docketship done-check --lint <file>\` before filing.
- Read \`docketship policy <owner/repo> --scope story\` for \`approvals:\` gates and hold labels, and apply the labels it names.`

/** The block as written to a file: markers around the body, ending with a newline. */
export function renderManagedBlock(): string {
  return `${CLAUDE_MD_START}\n${AGENT_INSTRUCTIONS_BODY}\n${CLAUDE_MD_END}\n`
}

interface BlockSpan {
  /** Index of the start marker. */
  start: number
  /** Index just past the end marker's line break. */
  end: number
}

function findBlock(text: string): BlockSpan | undefined {
  const start = text.indexOf(CLAUDE_MD_START)
  if (start === -1) return undefined
  const close = text.indexOf(CLAUDE_MD_END, start + CLAUDE_MD_START.length)
  if (close === -1) return undefined
  let end = close + CLAUDE_MD_END.length
  if (text[end] === '\n') end++
  return { start, end }
}

export function hasManagedBlock(text: string | undefined): boolean {
  return text !== undefined && findBlock(text) !== undefined
}

/** The text with the block created, appended after the user's text (one blank line between), or replaced in place. */
export function upsertManagedBlock(existing: string | undefined): { next: string; changed: boolean } {
  const block = renderManagedBlock()
  if (existing === undefined || existing.trim() === '') return { next: block, changed: existing !== block }
  const span = findBlock(existing)
  const next = span === undefined
    ? `${existing.endsWith('\n') ? existing : `${existing}\n`}\n${block}`
    : `${existing.slice(0, span.start)}${block}${existing.slice(span.end)}`
  return { next, changed: next !== existing }
}

/** The text without the block. `deleteFile` is true when nothing else remains. */
export function removeManagedBlock(existing: string | undefined): { next: string | undefined; changed: boolean; deleteFile: boolean } {
  const span = existing === undefined ? undefined : findBlock(existing)
  if (existing === undefined || span === undefined) return { next: existing, changed: false, deleteFile: false }
  const before = existing.slice(0, span.start).trimEnd()
  const after = existing.slice(span.end).trimStart()
  if (before === '' && after === '') return { next: undefined, changed: true, deleteFile: true }
  if (after === '') return { next: `${before}\n`, changed: true, deleteFile: false }
  if (before === '') return { next: after, changed: true, deleteFile: false }
  return { next: `${before}\n\n${after}`, changed: true, deleteFile: false }
}
