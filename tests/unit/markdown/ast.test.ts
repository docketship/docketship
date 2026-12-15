// REGEX-239: packages/markdown parses an issue body into typed nodes once, so no reader needs a line regex for headings, lists, checkboxes, fences, code spans or links.
import { describe, expect, it } from 'vitest'
import { parseMarkdown, plainText, walk, type BlockNode, type DocumentNode, type SectionNode } from '../../../packages/markdown/src/index.ts'

const BODY = `A story that adds a parser.

## Done when

- [ ] \`test:\` \`tests/unit/markdown/ast.test.ts\` passes
- [x] \`cmd:\` \`pnpm lint\` exits 0, see [the docs](https://example.com/docs "Docs")

## Won't

- Move any caller.

## Steps

Steps:
1. Run the build.
2. Read the output.

Options:
- (a) Close the story as done
- (b) Leave the story open

\`\`\`sh
pnpm exec vitest run
\`\`\`
`

const sectionsOf = (doc: DocumentNode): SectionNode[] => doc.children.filter((n): n is SectionNode => n.type === 'section')
const section = (doc: DocumentNode, title: string): SectionNode => {
  const found = sectionsOf(doc).find((s) => s.title === title)
  if (found === undefined) throw new Error(`no section ${title}`)
  return found
}
const blocksOf = (s: SectionNode, type: BlockNode['type']): BlockNode[] => s.children.filter((n) => n.type === type)

describe('parseMarkdown', () => {
  const doc = parseMarkdown(BODY)

  it('keeps text before the first heading as document children', () => {
    expect(doc.type).toBe('document')
    expect(doc.children[0]).toMatchObject({ type: 'paragraph', children: [{ type: 'text', text: 'A story that adds a parser.' }] })
  })

  it('yields one section per heading with its depth and plain title', () => {
    expect(sectionsOf(doc).map((s) => [s.depth, s.title])).toEqual([[2, 'Done when'], [2, "Won't"], [2, 'Steps']])
  })

  it('nests a deeper heading inside the section above it and closes it at the next heading of equal depth', () => {
    const nested = parseMarkdown('# A\n\n## B\n\ntext\n\n### C\n\n## D\n')
    const a = nested.children[0] as SectionNode
    expect(a.title).toBe('A')
    expect(a.children.filter((n): n is SectionNode => n.type === 'section').map((s) => s.title)).toEqual(['B', 'D'])
    const b = a.children[0] as SectionNode
    expect(b.children.filter((n): n is SectionNode => n.type === 'section').map((s) => s.title)).toEqual(['C'])
  })

  it('parses a checkbox list item with its state and inline children', () => {
    const [list] = blocksOf(section(doc, 'Done when'), 'list')
    expect(list).toMatchObject({ type: 'list', ordered: false, label: null })
    if (list?.type !== 'list') throw new Error('not a list')
    expect(list.items.map((i) => [i.type, i.type === 'checkbox' ? i.checked : null])).toEqual([['checkbox', false], ['checkbox', true]])
    const first = list.items[0]
    expect(first?.children[0]).toEqual({
      type: 'paragraph',
      children: [
        { type: 'code-span', text: 'test:' },
        { type: 'text', text: ' ' },
        { type: 'code-span', text: 'tests/unit/markdown/ast.test.ts' },
        { type: 'text', text: ' passes' },
      ],
    })
  })

  it('parses an inline link with its href, title and text', () => {
    const links = [...walk(doc)].filter((n) => n.type === 'link')
    expect(links).toEqual([{ type: 'link', href: 'https://example.com/docs', title: 'Docs', children: [{ type: 'text', text: 'the docs' }] }])
  })

  it('parses a numbered Steps: list as an ordered list labelled Steps', () => {
    const lists = blocksOf(section(doc, 'Steps'), 'list')
    expect(lists).toHaveLength(1)
    const [steps] = lists
    if (steps?.type !== 'list') throw new Error('not a list')
    expect(steps.ordered).toBe(true)
    expect(steps.label).toBe('Steps')
    expect(steps.items.map((i) => plainText(i.children))).toEqual(['Run the build.', 'Read the output.'])
  })

  it('parses an Options: list with (a) and (b) items as an options node', () => {
    const [options] = blocksOf(section(doc, 'Steps'), 'options')
    if (options?.type !== 'options') throw new Error('no options node')
    expect(options.items.map((o) => [o.letter, plainText(o.children)])).toEqual([['a', 'Close the story as done'], ['b', 'Leave the story open']])
  })

  it('parses Options: written as one paragraph with inline (a) and (b) markers', () => {
    const inline = parseMarkdown('Options: (a) Close the story as done by the merged PR; (b) Leave the story open.\n')
    const [options] = inline.children
    if (options?.type !== 'options') throw new Error('no options node')
    expect(options.items.map((o) => [o.letter, plainText(o.children)])).toEqual([['a', 'Close the story as done by the merged PR'], ['b', 'Leave the story open.']])
  })

  it('parses Options: on one line followed by (a) and (b) on their own lines', () => {
    const inline = parseMarkdown('Options:\n(a) Merge now\n(b) Wait for CI\n')
    const [options] = inline.children
    if (options?.type !== 'options') throw new Error('no options node')
    expect(options.items.map((o) => o.letter)).toEqual(['a', 'b'])
  })

  it('parses a fenced block with its info string and body', () => {
    const [fence] = blocksOf(section(doc, 'Steps'), 'fence')
    expect(fence).toEqual({ type: 'fence', info: 'sh', text: 'pnpm exec vitest run', style: 'fenced' })
  })

  it('parses an inline code span anywhere in a paragraph', () => {
    const para = parseMarkdown('Run `pnpm lint` first.\n')
    expect(para.children[0]).toEqual({ type: 'paragraph', children: [{ type: 'text', text: 'Run ' }, { type: 'code-span', text: 'pnpm lint' }, { type: 'text', text: ' first.' }] })
  })

  it('flattens emphasis into its children and keeps a link inside bold text', () => {
    const para = parseMarkdown('**Read [this](https://x.test)** now\n')
    const [first] = para.children
    if (first?.type !== 'paragraph') throw new Error('not a paragraph')
    expect(plainText(first.children)).toBe('Read this now')
    expect([...walk(para)].filter((n) => n.type === 'link')).toHaveLength(1)
  })

  it('returns an empty document for an empty body', () => {
    expect(parseMarkdown('')).toEqual({ type: 'document', children: [] })
  })
})
