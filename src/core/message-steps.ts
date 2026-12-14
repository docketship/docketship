// docketship#24: the commands, absolute file paths and links a thread's last message carries, for a card whose thread wrote no brief.
// Pure: the message text in, the steps out. Only fenced shell blocks, links and absolute paths carry over; prose is never parsed into steps.

export interface MessageSteps {
  /** One entry per fenced shell block, in order; the block's lines keep their order and indentation. */
  commands: string[]
  /** Each absolute file path of the prose and of markdown link targets, once, with any `:line` suffix dropped. */
  paths: string[]
  /** Each http(s) link of the prose, once, without trailing punctuation. */
  links: string[]
}

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w-]*)\s*$/
const SHELL_LANGS = new Set(['sh', 'bash', 'zsh', 'shell', 'console', 'terminal', 'sql', 'psql'])
const LINK = /https?:\/\/[^\s`<>()[\]]*[^\s`<>()[\].,;:!?]/g
// A path starts at a `/` that follows no word character, colon, dot or slash, so `and/or` and the path of a URL never match.
const PATH = /(?<![\w:/.~@+-])(\/(?:[\w.@+-]+\/)*[\w.@+-]+)/g

const unique = (items: readonly string[]): string[] => [...new Set(items)]

const LIST_MARK = /^\s*(?:[-*+]|\d+[.)])\s+/
const MD_LINK = /!?\[[^\]]*\]\([^)]*\)/g
const CODE_SPAN = /`[^`]*`/g

/** docketship#186: a line that holds only a path, link or code span (a bare bullet such as `- /api/admin/invites`) names no step, so it adds none. */
function isBareReference(line: string): boolean {
  const rest = line.replace(LIST_MARK, '').replace(MD_LINK, ' ').replace(CODE_SPAN, ' ').replace(LINK, ' ').replace(PATH, ' ')
  return line.trim() !== '' && !/\w/.test(rest)
}

/** The steps of a message, or null when it holds no fenced shell block, absolute path or link. */
export function messageSteps(body: string): MessageSteps | null {
  const commands: string[] = []
  const prose: string[] = []
  let fence: { close: string; take: boolean; lines: string[] } | null = null
  for (const line of body.split('\n')) {
    if (fence !== null) {
      if (line.trim().startsWith(fence.close)) {
        const block = fence.lines.join('\n').trim()
        if (fence.take && block !== '') commands.push(block)
        fence = null
      } else fence.lines.push(line.trimEnd())
      continue
    }
    const open = FENCE.exec(line)
    if (open !== null) { fence = { close: open[1]!, take: SHELL_LANGS.has((open[2] ?? '').toLowerCase()), lines: [] }; continue }
    prose.push(line)
  }
  const text = prose.filter((line) => !isBareReference(line)).join('\n')
  const links = unique(text.match(LINK) ?? [])
  const withoutLinks = text.replace(LINK, ' ')
  const paths = unique([...withoutLinks.matchAll(PATH)].map((m) => m[1]!.replace(/\.+$/, '')).filter((p) => p.split('/').length > 2 || /\.\w+$/.test(p)))
  return commands.length === 0 && paths.length === 0 && links.length === 0 ? null : { commands, paths, links }
}
