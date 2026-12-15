// REGEX-240: `positionOf` gives each block node, list item and checkbox its source lines, and `fenceRanges` the lines of each fenced block.
import { describe, expect, it } from 'vitest'
import { fenceLines, fenceRanges, parseMarkdown, positionOf, walk, type MarkdownNode } from '../../../packages/markdown/src/index.ts'

const BODY = ['Intro', '', '## Done when', '', '- `cmd:` `a`', '- [ ] `cmd:` `b`', '', '  more of b', '- parent', '  - `cmd:` `c`', '', '```', '- cmd: x', '```', '', "Won't:", '- no', '', '### Sub', 'text', '', '~~~', 'open'].join('\n')

const at = (node: MarkdownNode): [number, number] | undefined => {
  const position = positionOf(node)
  return position === undefined ? undefined : [position.line, position.end]
}

describe('positionOf', () => {
  const doc = parseMarkdown(BODY)
  const nodes = [...walk(doc)]

  it('gives a section its heading line through its last child', () => {
    const sections = nodes.filter((node) => node.type === 'section')
    expect(sections.map((node) => [node.type === 'section' ? node.title : '', ...(at(node) ?? [])])).toEqual([
      ['Done when', 3, 23],
      ['Sub', 19, 23],
    ])
  })

  it('gives each list item and checkbox its own first line, nested items included', () => {
    const items = nodes.filter((node) => node.type === 'item' || node.type === 'checkbox')
    expect(items.map((node) => at(node))).toEqual([[5, 5], [6, 8], [9, 10], [10, 10], [17, 17]])
  })

  it('starts a labelled list at its label line', () => {
    const labelled = nodes.find((node) => node.type === 'list' && node.label === "Won't")
    expect(labelled !== undefined && at(labelled)).toEqual([16, 17])
  })

  it('gives a fence its opening through its closing line, and an unclosed fence the end of the body', () => {
    expect(fenceRanges(doc)).toEqual([{ line: 12, end: 14 }, { line: 22, end: 23 }])
    expect([...fenceLines(doc)]).toEqual([12, 13, 14, 22, 23])
  })

  it('leaves a node a caller built by hand without a position', () => {
    expect(positionOf({ type: 'paragraph', children: [] })).toBeUndefined()
  })
})
