// REGEX-240: the Done-when readers read the Markdown AST. `tests/fixtures/done-when-items/legacy-regex-rows.json` holds every story body found in tests/fixtures/ on c20587b
// with the edges, lines and item rows the regex readers returned for it; the AST readers must return the same. The leak scan keeps the owner's name and a home path out of tests/,
// so those two words were replaced in the file after it was written.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { doneWhenEdges, doneWhenLines, hasDoneWhenSection, isDoneWhenItemLine, scanDoneWhenItems, unreadCmdLineFindings, type DoneWhenItemLine } from '../../../src/core/done-when-items.js'

interface LegacyEntry {
  source: string
  body: string
  hasSection: boolean
  edges: Array<'open' | 'close' | null>
  doneWhenLines: string[]
  rows: DoneWhenItemLine[]
}

const entries = JSON.parse(readFileSync(join(import.meta.dirname, '../../fixtures/done-when-items/legacy-regex-rows.json'), 'utf8')) as LegacyEntry[]
const split = (body: string): string[] => body.split(/\r\n|\r|\n/)

describe('Done-when readers over the fixture bodies', () => {
  it('reads at least one body with items', () => {
    expect(entries.length).toBeGreaterThan(100)
    expect(entries.filter((entry) => entry.rows.length > 0).length).toBeGreaterThanOrEqual(5)
  })

  it.each(entries.map((entry) => [entry.source, entry] as const))('returns the regex readers\' edges, lines and rows for %s', (_source, entry) => {
    expect(hasDoneWhenSection(entry.body)).toBe(entry.hasSection)
    expect(doneWhenEdges(split(entry.body))).toEqual(entry.edges)
    expect(doneWhenLines(entry.body)).toEqual(entry.doneWhenLines)
    expect(scanDoneWhenItems(entry.body)).toEqual(entry.rows)
  })
})

const section = (...lines: string[]): string => ['## Done when', '', ...lines, '', "## Won't", '', '- nothing'].join('\n')

describe('Done-when items outside the list structure', () => {
  it('reads no item from a fenced block that holds a `- cmd:` line', () => {
    const body = section('- `cmd:` `pnpm lint` exits 0', '', '```md', '- cmd: x', '- `cmd:` `rm -rf /tmp/x`', '```')
    expect(scanDoneWhenItems(body).map((item) => item.command)).toEqual(['pnpm lint'])
    expect(unreadCmdLineFindings(body)).toEqual([])
  })

  it('reads a tilde fence and an indented code block the same way', () => {
    const body = section('~~~', '- `cmd:` `pnpm a`', '~~~', '', '    - `cmd:` `pnpm b`')
    expect(scanDoneWhenItems(body)).toEqual([])
  })

  it('reads a nested item and a checkbox item as written', () => {
    const body = section('- parent', '  - `cmd:` `pnpm a` exits 0', '* [ ] cmd: `pnpm b`', '- [x] `journey:` flux/a')
    expect(scanDoneWhenItems(body).map((item) => [item.tag, item.line, item.rest])).toEqual([
      ['cmd', '  - `cmd:` `pnpm a` exits 0', '`pnpm a` exits 0'],
      ['cmd', '* [ ] cmd: `pnpm b`', '`pnpm b`'],
      ['journey', '- [x] `journey:` flux/a', 'flux/a'],
    ])
  })

  it('ends the section at a heading inside it only outside a fence', () => {
    const body = ['## Done when', '', '```', '# not a heading', '```', '', '- `cmd:` `pnpm a`', '', '## Next', '- `cmd:` `pnpm b`'].join('\n')
    expect(scanDoneWhenItems(body).map((item) => item.command)).toEqual(['pnpm a'])
  })

  it('opens the section on an inline Done when line and closes it on a bold Won\'t line', () => {
    const body = ['Done when:', '- `cmd:` `pnpm a`', '', "**Won't:**", '- `cmd:` `pnpm b`'].join('\n')
    expect(hasDoneWhenSection(body)).toBe(true)
    expect(scanDoneWhenItems(body).map((item) => item.command)).toEqual(['pnpm a'])
  })

  it('opens nothing for a Done when progress label under a Handoff heading', () => {
    const body = ['## Handoff', '', 'Done when:', '- [x] `cmd:` `pnpm a`'].join('\n')
    expect(hasDoneWhenSection(body)).toBe(false)
    expect(scanDoneWhenItems(body)).toEqual([])
  })

  it('reads a bullet line alone as the item the section reader reads', () => {
    expect(isDoneWhenItemLine('  - `cmd:` `pnpm a`')).toBe(true)
    expect(isDoneWhenItemLine('+ `cmd:` `pnpm a`')).toBe(false)
    expect(isDoneWhenItemLine('1. `cmd:` `pnpm a`')).toBe(false)
    expect(isDoneWhenItemLine('`cmd:` `pnpm a`')).toBe(false)
  })
})
