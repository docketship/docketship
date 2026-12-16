// REGEX-241 (epic #237): a numbered `Steps:` list is owner steps and never multiple-choice options; an `Options:` list with `(a)` and `(b)` is options. Bold or a list marker around the label changes neither.
import { describe, expect, it } from 'vitest'
import { parseOwnerRun } from '../../../src/core/owner-run.js'
import { parseParkedQuestion } from '../../../src/core/parked-options.js'

const stepsBlock = (label: string): string => ['## For the owner', '', label, '1. Open the DNS panel', '2. Add the record'].join('\n')
const optionsBullet = (label: string): string => `Which record type should the owner add? ${label} (a) an A record; (b) a CNAME. Claude's default: (b), because the host already has an A record.`

describe('a Steps: numbered list', () => {
  const wrappers = ['Steps:', '**Steps:**', '**Steps**:', '- Steps:', '- **Steps:**', '* Run:']
  it.each(wrappers)('yields owner steps and no options when the label is %s', (label) => {
    expect(parseOwnerRun(stepsBlock(label))).toMatchObject({ commands: [], steps: ['Open the DNS panel', 'Add the record'] })
    expect(parseParkedQuestion(`What should the owner do first? ${label}\n1. Open the DNS panel\n2. Add the record`)).toBeNull()
  })

  it('reads every wrapper as the same owner run', () => {
    const [first, ...rest] = wrappers.map((label) => parseOwnerRun(stepsBlock(label)))
    for (const other of rest) expect(other).toEqual(first)
  })

  it('stays steps under a question line, as one list line each', () => {
    expect(parseParkedQuestion('What should the owner do?\nSteps once you have both:\n- Open the DNS panel\n- Add the record')).toBeNull()
  })
})

describe('an Options: list with (a) and (b)', () => {
  const wrappers = ['Options:', '**Options:**', '**Options**:', '`Options:`']
  it.each(wrappers)('yields options when the label is %s', (label) => {
    const parsed = parseParkedQuestion(optionsBullet(label))
    expect(parsed?.options.map((o) => o.letter)).toEqual(['a', 'b'])
    expect(parsed?.recommended).toBe('b')
    expect(parseOwnerRun(['## For the owner', '', optionsBullet(label)].join('\n'))).toBeNull()
  })

  it('reads every wrapper as the same question', () => {
    const [first, ...rest] = wrappers.map((label) => parseParkedQuestion(optionsBullet(label)))
    for (const other of rest) expect(other).toEqual(first)
  })

  it('reads a bulleted (a) and (b) list under an Options: line as options', () => {
    const parsed = parseParkedQuestion('Which record type?\n- Options:\n  - (a) an A record\n  - (b) a CNAME')
    expect(parsed?.options.map((o) => o.letter)).toEqual(['a', 'b'])
  })
})
