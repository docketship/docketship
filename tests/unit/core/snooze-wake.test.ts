// docketship#2273: a snooze wakes when the story's facts change and stays in the ledger. A snooze verb only writes the ledger row, so the case writes it directly and lets the core derive.
import { describe, expect, it } from 'vitest'
import { issueFacts, rowFeed } from '../../helpers/row-feed.js'

const REPO = 'o/r'
const KEY = `story:${REPO}#12`
// Far enough ahead that the real clock never expires it.
const UNTIL = '2099-10-07T09:00:00-04:00'

describe('a snooze in the ledger', () => {
  it('reads the row as snoozed, in the snoozed section, with its until', async () => {
    const feed = rowFeed({ issues: [issueFacts(REPO, 12)] })
    feed.ledger.setSnooze(KEY, UNTIL, 'ready')
    await feed.automation.rederive()
    expect(feed.automation.row(KEY)?.presentation.section).toBe('snoozed')
    expect(feed.automation.row(KEY)?.annotations.snoozed).toEqual({ until: UNTIL })
  })

  it('wakes when the story changes, and the ledger row stays', async () => {
    const feed = rowFeed({ issues: [issueFacts(REPO, 12)] })
    feed.ledger.setSnooze(KEY, UNTIL, 'ready')
    await feed.automation.rederive()
    expect(feed.automation.row(KEY)?.annotations.snoozed).toEqual({ until: UNTIL })
    feed.set({ issues: [issueFacts(REPO, 12, { blockedBy: [{ ref: 'o/r#3', state: 'open' }], marker: { status: 'blocked', rawStatus: 'blocked', reason: null, until: null, confirmedAt: null, refs: ['o/r#3'] } })] })
    await feed.automation.rederive()
    expect(feed.automation.row(KEY)?.annotations.snoozed).toBeNull()
    expect(feed.ledger.snoozes()).toHaveLength(1)
  })
})
