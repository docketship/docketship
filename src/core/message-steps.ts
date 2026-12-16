// docketship#24: the commands, absolute file paths and links a thread's last message carries, for a card whose thread wrote no brief.
// Pure: the message text in, the steps out. Only fenced shell blocks, links and absolute paths carry over; prose is never parsed into steps.

import { codeSpans, fenceOpen, linkSpans, replaceSpans, type Span, urlSpans } from './md-lines.ts'

export interface MessageSteps {
  /** One entry per fenced shell block, in order; the block's lines keep their order and indentation. */
  commands: string[]
  /** Each absolute file path and each repo-relative file path (an inline code span or a relative markdown link target) of the prose, once, with any `:line` suffix or `#fragment` dropped. */
  paths: string[]
  /** Each http(s) link of the prose, once, without trailing punctuation. */
  links: string[]
}

const SHELL_LANGS = new Set(['sh', 'bash', 'zsh', 'shell', 'console', 'terminal', 'sql', 'psql'])
// A path starts at a `/` that follows no word character, colon, dot or slash, so `and/or` and the path of a URL never match.
const PATH = /(?<![\w:/.~@+-])(\/(?:[\w.@+-]+\/)*[\w.@+-]+)/g

// docketship#233: a repo-relative file path is a directory, a `/` and a file name with an extension: `docs/tutorial.md`, `packages/hub/src/app.ts`.
const REL_PATH = /^[A-Za-z0-9_.+-][\w.@+-]*(?:\/[\w.@+-]+)+\.[A-Za-z0-9]+$/

/** The repo-relative file path a code span or link target names, or null: no leading `./`, `#fragment`, `:line:col` or trailing dots; never `/`, `~`, a URL or a `..` segment. */
function repoRelativePath(raw: string): string | null {
  const path = raw.trim().replace(/^\.\//, '').replace(/#.*$/, '').replace(/:\d+(?::\d+)?$/, '').replace(/\.+$/, '')
  if (path.startsWith('/') || path.startsWith('~') || path.includes('://') || path.split('/').includes('..')) return null
  return REL_PATH.test(path) ? path : null
}

// docketship#235: a machine-ephemeral scratch path (`/tmp/...`, `/private/tmp/...`, a `scratchpad` directory) opens on no other machine and is gone after a reboot.
const EPHEMERAL_PATH = /^\/(?:private\/)?tmp(?:\/|$)|\/scratchpad\//

const unique = (items: readonly string[]): string[] => [...new Set(items)]

const LIST_MARK = /^\s*(?:[-*+]|\d+[.)])\s+/

/** docketship#186: a line that holds only a path, link or code span (a bare bullet such as `- /api/admin/invites`) names no step, so it adds none. */
/** The text with each span `find` locates replaced by one space. */
const withoutSpans = (text: string, find: (text: string) => Span[]): string => replaceSpans(text, find(text), ' ')

function isBareReference(line: string): boolean {
  const noLinks = withoutSpans(line.replace(LIST_MARK, ''), linkSpans)
  const noCode = withoutSpans(noLinks, codeSpans)
  const rest = withoutSpans(noCode, urlSpans).replace(PATH, ' ')
  return line.trim() !== '' && !/\w/.test(rest)
}

/** The steps of a message, or null when it holds no fenced shell block, file path or link. */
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
    const open = fenceOpen(line)
    if (open !== null) { fence = { close: open.mark, take: SHELL_LANGS.has(open.lang.toLowerCase()), lines: [] }; continue }
    prose.push(line)
  }
  const text = prose.filter((line) => !isBareReference(line)).join('\n')
  const links = unique(urlSpans(text).map((s) => s.text))
  const withoutLinks = withoutSpans(text, urlSpans)
  const absolute = [...withoutLinks.matchAll(PATH)].map((m) => ({ at: m.index, path: m[1]!.replace(/\.+$/, '') })).filter(({ path }) => (path.split('/').length > 2 || /\.\w+$/.test(path)) && !EPHEMERAL_PATH.test(path))
  const relative = [...codeSpans(withoutLinks, true), ...linkSpans(withoutLinks, true)].flatMap((s) => { const path = repoRelativePath(s.text); return path === null ? [] : [{ at: s.start, path }] })
  const paths = unique([...absolute, ...relative].sort((a, b) => a.at - b.at).map(({ path }) => path))
  return commands.length === 0 && paths.length === 0 && links.length === 0 ? null : { commands, paths, links }
}

/** The hub's bundled docs: top-level `docs/*.md` and `docs/architecture/**\/*.md` (src/docs/build-docs.ts); `docs/testing`, `docs/contributing` and `docs/analysis` are not bundled. */
const BUNDLED_DOC = /^docs\/((?:architecture\/[\w./-]+)|[\w-]+)\.md$/

/**
 * docketship#233: the href of a repo-relative file path a card shows. A bundled doc of the docketship repo opens on the hub (`/docs/tutorial`); any other repo-relative path opens on GitHub at HEAD.
 * Null for an absolute or home path (a machine-local file no link can open) and for a repo name that is not `owner/name`.
 */
export function repoPathHref(repo: string, path: string): string | null {
  const name = repo.trim()
  if (path.startsWith('/') || path.startsWith('~') || !name.includes('/')) return null
  const bundled = name.toLowerCase() === 'docketship/docketship' ? BUNDLED_DOC.exec(path) : null
  return bundled === null ? `https://github.com/${name}/blob/HEAD/${path}` : `/docs/${bundled[1]!}`
}
