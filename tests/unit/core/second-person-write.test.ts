// REGEX-247: a brief and an AskUserQuestion reject text that names the owner in the third person at write time, so card-reason.ts only redacts names.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runBrief, type BriefIo } from '../../../src/cli/commands/brief-cli.js'
import { evaluateAskGate, type AskGateFacts } from '../../../src/core/ask-gate.js'
import { readReason, secondPerson } from '../../../src/core/card-reason.js'
import { setOwner, type Owner } from '../../../src/core/owner.js'
import { fakeGitHub } from '../../helpers/fakes/github.js'

const DEFAULT_OWNER: Owner = { login: 'owner', name: 'the owner' }
const ALEX: Owner = { login: 'arivera', name: 'Alex Rivera' }

afterEach(() => void setOwner(DEFAULT_OWNER))

const block = (why: string): string =>
  [
    '## For the owner',
    '',
    '- What: PR 41 adds migration 0042.',
    `- Why owner: ${why}`,
    '- Evidence: CI green at 6bb6a3f9.',
    '- Recommendation: Merge. No backfill is needed.',
    '- Options: - Merge (Recommended): the thread merges. - Hold: the PR waits.',
  ].join('\n')

function post(text: string): { code: number; err: string; posted: number } {
  const file = join(mkdtempSync(join(tmpdir(), 'second-person-write-')), 'brief.md')
  writeFileSync(file, text)
  const err: string[] = []
  const gh = fakeGitHub({ run: () => '' })
  const io: BriefIo = { gh, out: () => undefined, err: (t) => void err.push(t) }
  const code = runBrief(['post', 'o/r', '5', '--file', file], io)
  return { code, err: err.join(''), posted: gh.runs.filter((args) => args.includes('POST')).length }
}

describe('brief post: third-person reader text', () => {
  it('rejects a reason that names "the owner" as subject', () => {
    const t = post(block('The owner needs to approve this because the PR touches infra/**.'))
    expect(t.code).toBe(2)
    expect(t.posted).toBe(0)
    expect(t.err).toContain('the owner')
    expect(t.err).toContain('"you"')
  })

  it('accepts the same reason written to "you"', () => {
    const t = post(block('You need to approve this because the PR touches infra/**.'))
    expect(t.err).toBe('')
    expect(t.code).toBe(0)
    expect(t.posted).toBe(1)
  })

  it('rejects the configured owner name and login the same way', () => {
    setOwner(ALEX)
    expect(post(block('Alex approves infra changes before they merge.')).code).toBe(2)
    expect(post(block('Alex Rivera approves infra changes before they merge.')).code).toBe(2)
    expect(post(block('@arivera approves infra changes before they merge.')).code).toBe(2)
    expect(post(block('You approve infra changes before they merge.')).code).toBe(0)
  })

  it('names the part that holds the third-person text', () => {
    const t = post(block('You approve infra changes.').replace('Merge. No backfill is needed.', 'Merge. The owner reads the diff first.'))
    expect(t.code).toBe(2)
    expect(t.err).toContain('Recommendation')
  })
})

describe('ask-gate: third-person reader text', () => {
  const PAD = 'The change is finished on the branch and the checks ran against the head commit. One choice remains before the next step can start, and the two outcomes differ in how long the work takes and in what the reader sees afterwards. '
  const facts = (question: string, over: Partial<AskGateFacts> = {}): AskGateFacts => ({
    questions: [
      {
        question: PAD + question,
        header: 'Scope',
        options: [
          { label: 'Yes, go ahead', description: 'The work continues today and the next step starts as soon as the checks finish on the head commit.' },
          { label: 'No, hold', description: 'The work waits for another day and nothing changes in the branch until the next answer comes in.' },
        ],
      },
    ],
    visibleText: '',
    hasPolicyMergeTrue: false,
    priorDenials: 0,
    ...over,
  })

  it('denies a question that names "the owner" as the reader', () => {
    const d = evaluateAskGate(facts('Should the owner approve the scope change?'))
    expect(d).toMatchObject({ kind: 'deny', rule: 'i' })
    expect(d.kind === 'deny' ? d.reason : '').toContain('"you"')
  })

  it('allows the same question written to "you"', () => {
    expect(evaluateAskGate(facts('Should you approve the scope change?'))).toEqual({ kind: 'allow' })
  })

  it('allows a question that names the configured owner, which the owner reads in the thread', () => {
    expect(evaluateAskGate(facts('Should Alex approve the scope change?', { ownerName: 'Alex Rivera' }))).toEqual({ kind: 'allow' })
  })

  it('denies "the owner" in an option description', () => {
    const optionNames = facts('Which scope do you want?', { ownerName: 'Alex Rivera' })
    optionNames.questions[0]!.options![1]!.description += ' The owner answers again later.'
    expect(evaluateAskGate(optionNames)).toMatchObject({ kind: 'deny', rule: 'i' })
  })
})

describe('card-reason: name redaction only', () => {
  it('leaves a second-person reason as it was apart from the owner name', () => {
    const reason = 'You merge the PR once the checks pass. Your review has no open items. You have the diff, and you are done.'
    expect(secondPerson(reason, undefined)).toBe(reason)
    expect(secondPerson(reason, ALEX)).toBe(reason)
    expect(secondPerson('You merge it. Alex Rivera is next.', ALEX)).toBe('You merge it. You is next.')
  })

  it('writes the name as "you" and its possessive as "your" without changing the verb after it', () => {
    expect(secondPerson('Alex runs the suite. Alex’s PR merges.', ALEX)).toBe('You runs the suite. Your PR merges.')
    expect(secondPerson('Ask arivera to merge.', ALEX)).toBe('Ask you to merge.')
  })

  it('returns the reply of readReason with only the name written as "you"', () => {
    const reply = { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ reason: 'You have two checks left. Alex Rivera confirms them.', after: 'You press Merge.' }) }] }
    expect(readReason(reply, ALEX)).toEqual({ reason: 'You have two checks left. You confirms them.', after: 'You press Merge.' })
    expect(readReason(reply)).toEqual({ reason: 'You have two checks left. Alex Rivera confirms them.', after: 'You press Merge.' })
  })
})
