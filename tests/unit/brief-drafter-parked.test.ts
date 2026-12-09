// docketship#4318: a story got `needs-decision` when a thread drafted it, with no question, so its card read `needs-decision label`.
// Every brief that drafts or files a story tells the drafter to write the `## Parked` bullet with the label.
import { describe, expect, it } from 'vitest'
import { cleanupMessage, defineMessage, firstMessage } from '../../src/templates/briefs.js'
import { ROWS } from '../fixtures/brief/rows.js'
import { withRules } from '../helpers/rule-files.js'

const RULE = 'A drafter that adds `needs-decision` writes a `## Parked` bullet in the same issue body, in the same step or before the label goes on'

describe('the drafter rule: no needs-decision label without a ## Parked bullet', () => {
  const briefs: Record<string, () => string> = {
    Start: () => withRules(firstMessage(ROWS['start-issue'])),
    Define: () => defineMessage(ROWS['define-issue']),
    'repo cleanup': () => cleanupMessage('acme/widgets', [{ key: 'acme/widgets#9', number: 9, title: 'A story', url: 'https://github.com/acme/widgets/issues/9', problem: 'no Done-when' } as never]),
  }
  it.each(Object.keys(briefs))('the %s brief states it, with what the bullet holds and the gh issue create case', (name) => {
    const text = briefs[name]!()
    expect(text).toContain(RULE)
    expect(text).toContain("the question, why the story waits on it, and Claude's recommendation")
    expect(text).toContain('`gh issue create --label needs-decision` takes a body that already holds the bullet')
  })
})
