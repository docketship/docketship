import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { threadMessage, } from '../../src/templates/context-bundle.js'
import { discussMessage } from '../../src/templates/briefs.js'
import { setOwner, type Owner } from '../../src/core/owner.js'
import type { OwnerRun } from '../../src/core/owner-run.js'
import { ruleVars } from '../../src/templates/templates.js'
import { ruleTexts, withRules } from '../helpers/rule-files.js'
import { DISCUSS_CASES, ROWS, THREAD_CASES } from '../fixtures/brief/rows.js'
import { BUILDERS } from '../helpers/rendered-briefs.js'
import { TEST_OWNER } from '../helpers/test-owner.js'

// docketship#3293: a brief names the owner the config names. The `James:` Done-when tag is #3294's to rename (its Won't line), so it is the one occurrence this test allows.
const ADA: Owner = { login: 'ada', name: 'Ada' }
const TAG = /`James:`/g
const withoutTag = (text: string): string => text.replaceAll(TAG, '')

let previous: Owner
beforeEach(() => {
  previous = setOwner(ADA)
})
afterEach(() => {
  setOwner(previous ?? TEST_OWNER)
})

describe('docketship#3293: briefs name the owner from config', () => {
  for (const [name, row] of Object.entries(ROWS)) {
    it(`${name} renders with owner Ada and no James outside the tag`, () => {
      const message = BUILDERS[name.split('-')[0] as keyof typeof BUILDERS](row)
      expect(withoutTag(message)).not.toMatch(/James/)
    })
  }
  for (const [name, [row, history]] of Object.entries(THREAD_CASES)) {
    it(`${name} renders with owner Ada and no James outside the tag`, () => {
      expect(withoutTag(threadMessage(row, history))).not.toMatch(/James/)
    })
  }
  for (const [name, [row, history]] of Object.entries(DISCUSS_CASES)) {
    it(`${name} renders with owner Ada and no James`, () => {
      expect(discussMessage(row, history)).not.toMatch(/James/)
    })
  }
  it('the Start brief names Ada in the contract and work rules', () => {
    const message = withRules(BUILDERS.start(ROWS['start-issue']))
    expect(message).toContain('Ada')
    expect(message).toContain('Never ask Ada:')
    expect(message).toContain('WAITING ON OWNER:')
  })
  it('the contract and work rules partials hold no James outside the tag', () => {
    const { contract, workRules } = ruleVars()
    expect(withoutTag(contract)).not.toMatch(/James/)
    expect(withoutTag(workRules)).not.toMatch(/James/)
    expect(withoutTag(ruleTexts())).not.toMatch(/James/)
  })
})

// docketship#419: the discussion thread reads the owner's step (commands, steps, where, when, changes, paste-back) from the first message.
describe('discussMessage carries the card\'s owner run (docketship#419)', () => {
  const [base] = DISCUSS_CASES['discuss-story-brief']!
  const withRun = (ownerRun: OwnerRun): typeof base => ({ ...base, decision: { ...base.decision!, ownerRun } })
  it('lists the commands, steps, where, when, changes and paste-back', () => {
    const text = discussMessage(withRun({ commands: ['cd /work/widgets/infra', 'pulumi up --stack prod'], steps: ['Open the console.'], where: 'the build box', when: 'after #12 merges', changes: '72 resources', pasteBack: 'the last 30 lines' }), [])
    expect(text).toContain('pulumi up --stack prod')
    expect(text).toContain('cd /work/widgets/infra')
    expect(text).toContain('Open the console.')
    expect(text).toContain('Where: the build box')
    expect(text).toContain('When: after #12 merges')
    expect(text).toContain('Changes: 72 resources')
    expect(text).toContain('Paste back: the last 30 lines')
  })
  it('names no owner-run section when the card has none', () => {
    expect(discussMessage(base, [])).not.toMatch(/owner's step|Commands to run/i)
  })
})
