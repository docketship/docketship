// reqts/parked-answer-pass.md "Parked again": the row of a story whose parked question already got its `parked-answer` launch says so in the card's why line.
import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { questionFingerprint } from '../../../src/core/answer-pass.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type Sources } from '../../../src/core/model.js'
import { issueFacts } from '../../helpers/core-row-source.js'

const NOW = new Date('2026-11-18T12:00:00.000Z')
const REPO = 'acme/widgets'
const KEY = `story:${REPO}#7`
const QUESTION = 'Should story 7 cache the lookup in memory or on disk?'

function whyOf(automation: AutomationRecord[], question = QUESTION): string | undefined {
  const sources: Sources = {
    github: { issues: [issueFacts(REPO, 7, { labels: ['approved', 'needs-decision'], parked: [question] })], prs: [], envs: [], problem: null },
    t3: { threads: [], problem: null },
    ledger: { launches: [], adopted: {}, snoozes: [], automation },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
  }
  return deriveRows(sources, NOW).rows.find((r) => r.key === KEY)?.presentation.decision?.why
}

const record = (key: string): AutomationRecord => ({ threadId: KEY, rule: 'parked-answer', key, value: 'launched', at: NOW.toISOString() }) as AutomationRecord

describe('a story card after its parked-answer launch', () => {
  it('says the thread parked the question twice when the record names this question', () => {
    expect(whyOf([record(questionFingerprint(QUESTION, ''))])).toContain('parked this question twice')
  })

  it('stays silent with no record, and with a record for another question', () => {
    expect(whyOf([])).not.toContain('twice')
    expect(whyOf([record(questionFingerprint('Some other question?', ''))])).not.toContain('twice')
  })
})
