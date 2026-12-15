// REGEX-239: an issue body into typed nodes, by `marked`'s lexer. Markup inside a fence or a code span is a fence or a code-span node, never a section, checkbox, options or link node.
// Pure: a string in, a tree out. No I/O, no clock, no internal import.
import { Marked, type MarkedToken, type Token, type Tokens } from 'marked'
import type { BlockNode, CheckboxNode, DocumentNode, InlineNode, ListItemNode, ListNode, OptionNode, OptionsNode, ParagraphNode, SectionNode } from './ast.ts'
import { plainText } from './walk.ts'

const lexer = new Marked({ gfm: true })

// The lexer registers no extension, so each token it returns has one of these types.
const MARKED_TYPES: ReadonlySet<string> = new Set(['blockquote', 'br', 'checkbox', 'code', 'codespan', 'def', 'del', 'em', 'escape', 'heading', 'hr', 'html', 'image', 'link', 'list', 'list_item', 'paragraph', 'space', 'strong', 'table', 'tag', 'text'])
const isMarked = (token: Token): token is MarkedToken => MARKED_TYPES.has(token.type)

const isSpace = (c: string | undefined): boolean => c === ' ' || c === '\n' || c === '\t' || c === '\r'
const isLetter = (c: string | undefined): c is string => c !== undefined && c >= 'a' && c <= 'z'
const OPTIONS = 'options'

/** The letter of a `(a)` marker that starts at `at` in `text` (at the start or after whitespace), or null. */
function markerAt(text: string, at: number): string | null {
  if (text[at] !== '(' || text[at + 2] !== ')' || (at > 0 && !isSpace(text[at - 1]))) return null
  const letter = text[at + 1]
  return isLetter(letter) ? letter : null
}

function inlines(tokens: readonly Token[] | undefined): InlineNode[] {
  const out: InlineNode[] = []
  const push = (node: InlineNode): void => {
    const last = out.at(-1)
    if (node.type === 'text' && last?.type === 'text') last.text += node.text
    else out.push(node)
  }
  for (const token of (tokens ?? []).filter(isMarked)) {
    switch (token.type) {
      case 'codespan':
        push({ type: 'code-span', text: token.text })
        break
      case 'link':
        push({ type: 'link', href: token.href, title: token.title ?? null, children: inlines(token.tokens) })
        break
      case 'strong':
      case 'em':
      case 'del':
        for (const child of inlines(token.tokens)) push(child)
        break
      case 'text':
      case 'escape':
      case 'image':
        push({ type: 'text', text: token.text })
        break
      case 'br':
        push({ type: 'text', text: '\n' })
        break
      default:
        push({ type: 'text', text: token.raw })
    }
  }
  return out
}

/** The text of a one-line paragraph that ends in a colon (`Steps:`), without the colon, or null. */
function labelOf(node: BlockNode | undefined): string | null {
  if (node?.type !== 'paragraph') return null
  const text = plainText(node.children).trim()
  if (text.includes('\n') || !text.endsWith(':')) return null
  const label = text.slice(0, -1).trim()
  return label === '' ? null : label
}

const paragraph = (children: InlineNode[]): ParagraphNode => ({ type: 'paragraph', children })

/** Drops blank text nodes and trims the first and last text node; a trailing `;` also goes. */
function trimmed(nodes: InlineNode[]): InlineNode[] {
  const out = nodes.map((n): InlineNode => (n.type === 'text' ? { ...n } : n))
  const first = out[0]
  if (first?.type === 'text') first.text = first.text.trimStart()
  const last = out.at(-1)
  if (last?.type === 'text') {
    last.text = last.text.trimEnd()
    if (last.text.endsWith(';')) last.text = last.text.slice(0, -1).trimEnd()
  }
  return out.filter((n) => n.type !== 'text' || n.text !== '')
}

const consecutive = (letters: readonly string[]): boolean => letters.length >= 2 && letters.every((l, i) => l.charCodeAt(0) === 97 + i)

/** `Options: (a) x; (b) y` (or `(a)` and `(b)` on their own lines) in one paragraph, as options; null when the paragraph is no such list. */
function inlineOptions(children: InlineNode[]): OptionsNode | null {
  const first = children[0]
  if (first?.type !== 'text') return null
  const head = first.text.trimStart()
  if (!head.toLowerCase().startsWith(`${OPTIONS}:`)) return null
  const rest: InlineNode[] = [{ type: 'text', text: head.slice(OPTIONS.length + 1) }, ...children.slice(1)]
  const segments: { letter: string; nodes: InlineNode[] }[] = []
  for (const node of rest) {
    const current = segments.at(-1)
    if (node.type !== 'text') {
      if (current === undefined) return null
      current.nodes.push(node)
      continue
    }
    let start = 0
    for (let at = 0; at < node.text.length; at++) {
      const letter = markerAt(node.text, at)
      if (letter === null) continue
      const before = node.text.slice(start, at)
      const open = segments.at(-1)
      if (open !== undefined) open.nodes.push({ type: 'text', text: before })
      else if (before.trim() !== '') return null
      segments.push({ letter, nodes: [] })
      start = at + 3
      at += 2
    }
    const tail = node.text.slice(start)
    const open = segments.at(-1)
    if (open !== undefined) open.nodes.push({ type: 'text', text: tail })
    else if (tail.trim() !== '') return null
  }
  if (!consecutive(segments.map((s) => s.letter))) return null
  return { type: 'options', items: segments.map((s): OptionNode => ({ type: 'option', letter: s.letter, children: [paragraph(trimmed(s.nodes))] })) }
}

/** An item whose first paragraph starts with `(a)`: its option, or null. */
function optionOf(item: ListItemNode | CheckboxNode): OptionNode | null {
  const [first, ...more] = item.children
  if (item.type !== 'item' || first?.type !== 'paragraph') return null
  const lead = first.children[0]
  if (lead?.type !== 'text') return null
  const text = lead.text.trimStart()
  const letter = markerAt(text, 0)
  if (letter === null) return null
  const body = trimmed([{ type: 'text', text: text.slice(3) }, ...first.children.slice(1)])
  return { type: 'option', letter, children: [paragraph(body), ...more] }
}

function listNode(token: Tokens.List, label: string | null): ListNode | OptionsNode {
  const items = token.items.map((item): ListItemNode | CheckboxNode => {
    const children = blocks(item.tokens)
    return item.task ? { type: 'checkbox', checked: item.checked === true, children } : { type: 'item', children }
  })
  if (label?.toLowerCase() === OPTIONS) {
    const options = items.map(optionOf)
    const found = options.filter((o): o is OptionNode => o !== null)
    if (found.length === options.length && consecutive(found.map((o) => o.letter))) return { type: 'options', items: found }
  }
  return { type: 'list', ordered: token.ordered, label, items }
}

function blocks(tokens: readonly Token[]): BlockNode[] {
  const root: BlockNode[] = []
  const open: SectionNode[] = []
  for (const token of tokens.filter(isMarked)) {
    const into = open.at(-1)?.children ?? root
    switch (token.type) {
      case 'heading': {
        while ((open.at(-1)?.depth ?? 0) >= token.depth) open.pop()
        const section: SectionNode = { type: 'section', depth: token.depth, title: plainText(inlines(token.tokens)), children: [] }
        ;(open.at(-1)?.children ?? root).push(section)
        open.push(section)
        break
      }
      case 'paragraph':
      case 'text': {
        const children = inlines(token.tokens)
        into.push(inlineOptions(children) ?? paragraph(children))
        break
      }
      case 'list': {
        const label = labelOf(into.at(-1))
        if (label !== null) into.pop()
        into.push(listNode(token, label))
        break
      }
      case 'code':
        into.push({ type: 'fence', info: token.lang ?? '', text: token.text, style: token.codeBlockStyle === 'indented' ? 'indented' : 'fenced' })
        break
      case 'blockquote':
        into.push({ type: 'quote', children: blocks(token.tokens) })
        break
      case 'html':
      case 'table':
      case 'hr':
      case 'def':
        into.push({ type: 'other', raw: token.raw.trim() })
        break
      default:
        break
    }
  }
  return root
}

/** An issue body as a tree of section, list, checkbox, options, fence, code-span and link nodes. */
export function parseMarkdown(body: string): DocumentNode {
  return { type: 'document', children: blocks(lexer.lexer(body)) }
}
