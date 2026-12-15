// REGEX-239: syntax that looks like a section, checkbox or options list but sits inside a fence, a code span or a different list kind yields no such node.
import { describe, expect, it } from 'vitest'
import { parseMarkdown, walk, type MarkdownNode } from '../../../packages/markdown/src/index.ts'

const typesIn = (body: string): MarkdownNode['type'][] => [...walk(parseMarkdown(body))].map((n) => n.type)
const count = (body: string, type: MarkdownNode['type']): number => typesIn(body).filter((t) => t === type).length

interface LookAlike { name: string; body: string; absent: MarkdownNode['type']; present?: MarkdownNode['type'] }

const CORPUS: LookAlike[] = [
  { name: 'a ## Parked line inside a backtick fence', body: 'Notes\n\n```md\n## Parked\n- ask the owner\n```\n', absent: 'section', present: 'fence' },
  { name: 'a ## Parked line inside a tilde fence', body: '~~~\n## Parked\n~~~\n', absent: 'section', present: 'fence' },
  { name: 'a ## Parked line inside a four-backtick fence that holds a three-backtick line', body: '````md\n```\n## Parked\n```\n````\n', absent: 'section', present: 'fence' },
  { name: 'a ## Parked line inside an indented code block', body: 'Text\n\n    ## Parked\n', absent: 'section', present: 'fence' },
  { name: 'a ## Parked line inside an HTML comment', body: '<!--\n## Parked\n-->\n', absent: 'section' },
  { name: 'a hash line with no space after the hashes', body: '##Parked\n', absent: 'section' },
  { name: 'a ## line escaped with a backslash', body: '\\## Parked\n', absent: 'section' },
  { name: 'a - [ ] item inside a code span', body: 'Write `- [ ]` for an open item.\n', absent: 'checkbox', present: 'code-span' },
  { name: 'a bullet item that starts with a code span holding - [ ]', body: '- `- [ ]` is the open marker\n', absent: 'checkbox', present: 'code-span' },
  { name: 'a - [ ] item inside a fenced block', body: '```\n- [ ] not a task\n```\n', absent: 'checkbox', present: 'fence' },
  { name: 'a [ ] with no list marker', body: '[ ] not a task\n', absent: 'checkbox' },
  { name: 'a - [] item with no space inside the brackets', body: '- [] not a task\n', absent: 'checkbox' },
  { name: 'a numbered Steps: list', body: 'Steps:\n1. Run the build.\n2. Read the output.\n', absent: 'options', present: 'list' },
  { name: 'a numbered Steps: list whose items start with (a) and (b)', body: 'Steps:\n1. (a) Run the build.\n2. (b) Read the output.\n', absent: 'options', present: 'list' },
  { name: 'a bulleted Steps: list whose items start with (a) and (b)', body: 'Steps:\n- (a) Run the build.\n- (b) Read the output.\n', absent: 'options', present: 'list' },
  { name: 'a Steps: paragraph with inline (a) and (b) markers', body: 'Steps: (a) run the build; (b) read the output.\n', absent: 'options', present: 'paragraph' },
  { name: 'an Options: label inside a fenced block', body: '```\nOptions:\n- (a) Yes\n- (b) No\n```\n', absent: 'options', present: 'fence' },
  { name: 'an Options: label whose items carry no (a) marker', body: 'Options:\n- Merge now\n- Wait\n', absent: 'options', present: 'list' },
  { name: 'an Options: list whose letters skip (a)', body: 'Options:\n- (b) Merge now\n- (c) Wait\n', absent: 'options', present: 'list' },
  { name: 'a [text](url) link inside a code span', body: 'Use `[text](https://x.test)` for links.\n', absent: 'link', present: 'code-span' },
  { name: 'a [text](url) link inside a fenced block', body: '```\n[text](https://x.test)\n```\n', absent: 'link', present: 'fence' },
]

describe('look-alike corpus', () => {
  it.each(CORPUS)('$name', ({ body, absent, present }) => {
    expect(count(body, absent)).toBe(0)
    if (present !== undefined) expect(count(body, present)).toBeGreaterThan(0)
  })

  it('keeps the text of a fenced ## Parked line in the fence body', () => {
    const [fence] = parseMarkdown('```md\n## Parked\n```\n').children
    expect(fence).toEqual({ type: 'fence', info: 'md', text: '## Parked', style: 'fenced' })
  })

  it('still yields a section for a ## Parked line after a fence closes', () => {
    expect(count('```\nx\n```\n\n## Parked\n\n- ask\n', 'section')).toBe(1)
  })

  it('yields a checkbox for the real item next to a code-span look-alike', () => {
    expect(count('- [ ] real item with `- [ ]` in it\n', 'checkbox')).toBe(1)
    expect(count('- [ ] real item with `- [ ]` in it\n', 'code-span')).toBe(1)
  })

  it('yields an options node for an Options: list next to a Steps: list and no options node for the Steps: list', () => {
    const body = 'Steps:\n1. Run it.\n2. Read it.\n\nOptions:\n- (a) Yes\n- (b) No\n'
    expect(count(body, 'options')).toBe(1)
    expect(count(body, 'list')).toBe(1)
  })
})
