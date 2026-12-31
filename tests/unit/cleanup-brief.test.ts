import { describe, expect, it } from 'vitest'
import { cleanupMessage } from '../../src/templates/briefs.js'
import type { CleanupRow } from '../../src/launch/autostart.js'

// docketship#838: the brief of the one cleanup thread the bridge starts per repo for stories missing an epic, a Done-when or a valid `after:` line.
const REPO = 'acme/widgets'
const ROWS: CleanupRow[] = [
  { key: `story:${REPO}#1`, number: 1, title: 'Cache the poll', url: `https://github.com/${REPO}/issues/1`, problem: 'Draft: no ## Done when section' },
  { key: `story:${REPO}#2`, number: 2, title: 'Retry the push', url: `https://github.com/${REPO}/issues/2`, problem: 'no epic' },
  { key: `story:${REPO}#3`, number: 3, title: 'Trim the log', url: `https://github.com/${REPO}/issues/3`, problem: 'after: #999 is unresolved' },
]

describe('cleanupMessage (docketship#838)', () => {
  const text = cleanupMessage(REPO, ROWS)

  it('lists every covered story with its issue url and its problem', () => {
    for (const row of ROWS) {
      expect(text).toContain(row.url)
      expect(text).toContain(row.problem)
      expect(text).toContain(`#${row.number} "${row.title}"`)
    }
  })

  it('tells the thread how to fix each kind of record: pick an epic, write the Done-when, correct the after: line', () => {
    expect(text).toContain(`gh issue list --repo ${REPO} --label epic --state open`)
    expect(text).toContain(`gh issue edit <number> --repo ${REPO} --parent <epic number>`)
    expect(text).toContain('"## Done when"')
    expect(text).toMatch(/body-template acme\/widgets story/)
    for (const tag of ['`test:`', '`cmd:`', '`owner:`']) expect(text).toContain(tag)
    expect(text).toContain('`after:`')
    expect(text).toContain(`body-edit ${REPO} <number> --append-file <file>`)
    expect(text).not.toContain('-X PATCH -F body=@file')
  })

  // A story created from 2026-10-30 on needs a `## Related` section (#1207). Its Draft row passes the cleanup's filter, and a brief with no step for it left the row Draft after the cleanup ran.
  it('tells the thread to run `story related` and write the `## Related` section from its candidates', () => {
    expect(text).toMatch(/story related acme\/widgets <number>/)
    expect(text).toContain('"## Related"')
    expect(text).toContain('. agrees`')
    expect(text).toContain('. conflicts: <how, and how it resolves>`')
    expect(text).toContain('`- none found:')
    expect(text).toContain('"## Open questions"')
  })

  it('parks a story it cannot resolve under ## Parked with the needs-decision label, and never asks in the thread', () => {
    expect(text).toContain('`## Parked`')
    expect(text).toContain(`gh issue edit <number> --repo ${REPO} --add-label needs-decision`)
    expect(text).toContain('Never call AskUserQuestion')
  })

  it('builds nothing and ends with the settle block', () => {
    expect(text).toContain('Do not build any story')
    expect(text).toContain('YOU CAN SETTLE THIS ISSUE NOW.')
  })
})
