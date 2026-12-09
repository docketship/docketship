// docketship#3780: the owner flagged the card for acme/app#1666 ("Which AWS account should run the nightly jobs"). The thread ended with one message holding the question,
// `Claude recommends ...`, `Options: x; y; or z.` and `Default Claude takes if nobody answers: ...`. The card printed that whole message as its question, because the
// ended-question path never split a bullet and the splitter only knew lettered options `(a)`, `(b)`.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import type { Presentation, RowState } from '../../../src/core/model.js'

const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const ended = (text: string): RowState => ({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'question', text } }, facts: { kind: 'ready' } }) as unknown as RowState
const needsOwner = (detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail } }) as unknown as RowState

// The row's `decision.question`, word for word (its `Owner-only:` label and `Asked:` prefix come off first).
const ENDING = "Owner-only: architecture. Which AWS account should run the nightly jobs, since the job setup exists only in the old account? Claude recommends a new setup in the dev account (111111111111), because the owner's 2026-08-26 rule makes the old account (222222222222) read-only and the dev profile works today. Options: set up key pair, security group, results bucket and instance role in the dev account and edit `doe/aws_deploy.sh` to use them; run both solves locally over a weekend; or drop the solve comparison. Default Claude takes if nobody answers: nothing runs; PR #2103 merges with `Refs #1666` and the story stays open."

const endedCard = (text: string) => decisionFor(ended(text), pres(`Asked: ${text}`, ['reply', 'settle', 'open-issue']), { title: 'L2L case 2 solid side faces run cyclic and the heat duty is compared against adiabatic' })
const answerCard = (text: string) => decisionFor(needsOwner(text), pres(text, ['answer', 'close', 'open-issue']), { title: 'L2L case 2 solid side faces run cyclic and the heat duty is compared against adiabatic' })

describe.each([['a thread that ended on its question', endedCard], ['a story marked as needing an answer', answerCard]])('%s, with unlettered options', (_name, card) => {
  it('asks the one question sentence', () => {
    expect(card(ENDING).question).toBe('Which AWS account should run the nightly jobs, since the job setup exists only in the old account?')
  })

  it('lists each semicolon-separated option as a choice, with the trailing "or" removed', () => {
    const d = card(ENDING)
    expect(d.questions).toHaveLength(1)
    expect(d.questions![0]!.options.map((o) => o.label)).toEqual([
      'set up key pair, security group, results bucket and instance role in the dev account and edit `doe/aws_deploy.sh` to use them',
      'run both solves locally over a weekend',
      'drop the solve comparison',
    ])
    expect(d.questions![0]!.multiSelect).toBe(false)
  })

  it('keeps the thread\'s own recommendation sentence as the recommendation, and leaves it out of the why line', () => {
    const d = card(ENDING)
    expect(d.recommendation).toBe("Claude recommends a new setup in the dev account (111111111111), because the owner's 2026-08-26 rule makes the old account (222222222222) read-only and the dev profile works today.")
    expect(d.why).not.toContain('Claude recommends')
  })

  it('shows the default the thread takes when nobody answers in the why line', () => {
    expect(card(ENDING).why).toContain('If nobody answers: nothing runs; PR #2103 merges with `Refs #1666` and the story stays open.')
  })

  it('prints no part of the options or the default inside the question', () => {
    const d = card(ENDING)
    expect(d.question).not.toMatch(/Options:|Default Claude takes|Claude recommends/)
  })
})

describe('a bullet with one semicolon-free option clause', () => {
  it('stays a plain question, with no choices', () => {
    const ask = 'Which name should the flag use? Options: --quiet.'
    const d = endedCard(ask)
    expect(d.question).toBe(ask)
    expect(d.questions).toBeUndefined()
  })
})
