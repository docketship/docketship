// REGEX follow-up to #244: a thread's `## Parked` bullet carries its options as a `docketship:questions` comment, and the brief tells the thread to write it.
import { describe, expect, it } from 'vitest'
import { contractLines } from '../../../src/templates/brief-lines.js'
import { parkedBullets } from '../../../src/core/parked-bullets.js'
import { parseParkedQuestion } from '../../../src/core/parked-options.js'
import { questionsIn } from '../../../src/core/recommendation-payload.js'

const MARKER =
  '<!-- docketship:questions [{"question":"Merge #12 now?","header":"Merge","multiSelect":false,"options":[{"label":"Merge now (Recommended)","description":"CI is green on abc1234"},{"label":"Hold","description":"Wait for a review"}]}] -->'

const readBullet = (body: string) => {
  const bullet = parkedBullets(body)?.[0]
  return bullet === undefined ? null : parseParkedQuestion(bullet.detail ?? bullet.text)
}

describe('a parked bullet with a questions comment', () => {
  it('reads the comment written on the bullet line', () => {
    expect(readBullet(`## Parked\n\n- Merge #12 now? ${MARKER}\n`)?.recommended).toBe('a')
  })

  it('reads the comment written on its own line under the bullet', () => {
    const read = readBullet(`## Parked\n\n- Merge #12 now?\n  ${MARKER}\n`)
    expect(read?.question).toBe('Merge #12 now?')
    expect(read?.options.map((o) => o.label)).toEqual(['Merge now', 'Hold'])
    expect(read?.reason).toBe('CI is green on abc1234')
  })

  it('still drops the hub park marker line under a bullet', () => {
    const body = '## Parked\n\n- Should a thread look at the red check?\n  <!-- docketship:park looks-done docketship/docketship#1 abc -->\n'
    expect(parkedBullets(body)?.[0]?.detail).toBeUndefined()
  })

  it('keeps one bullet per question when two bullets each carry a comment', () => {
    const body = `## Parked\n\n- First question?\n  ${MARKER}\n- Second question?\n  ${MARKER}\n`
    expect(parkedBullets(body)?.map((b) => b.text)).toEqual(['First question?', 'Second question?'])
  })
})

describe('the parked-mode brief', () => {
  const lead = contractLines(true, { previewRef: '', askGateNote: '' }).recommendLead ?? ''

  it('tells the thread to write the questions comment under each bullet', () => {
    expect(lead).toContain('docketship:questions')
    expect(lead).toContain('(Recommended)')
  })

  it('shows an example comment that passes the questions schema and reads back as a recommendation', () => {
    const start = lead.indexOf('<!-- docketship:questions')
    const end = lead.indexOf('-->', start) + 3
    const example = lead.slice(start, end)
    expect(questionsIn(example)).not.toBeNull()
    expect(readBullet(`## Parked\n\n- Question?\n  ${example}\n`)?.recommended).toBe('a')
  })
})
