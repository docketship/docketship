import { describe, expect, it } from 'vitest'
import { OWNER_ONLY_DEFAULT } from '../../../src/core/answer-pass.js'
import { endedAutoAnswer } from '../../../src/core/ended-answer.js'
import { OWNER_WAIT, type Ending } from '../../../src/core/model.js'

const ownerWait = (over: Partial<Extract<Ending, { kind: 'waiting-on' }>> = {}): Ending => ({
  kind: 'waiting-on',
  pr: null,
  wait: { kind: OWNER_WAIT },
  text: 'Which retry backoff should the client use, 1 s or 2 s?',
  recommendation: 'Use 2 s backoff, because the hub already retries at 1 s.',
  ...over,
})

describe('endedAutoAnswer', () => {
  it('returns an auto-reply with the recommendation for a reversible non-owner-only story wait', () => {
    const res = endedAutoAnswer(ownerWait(), OWNER_ONLY_DEFAULT)
    expect(res).not.toBeNull()
    expect(res!.recommendation).toBe('Use 2 s backoff, because the hub already retries at 1 s.')
    expect(res!.replyText).toContain('Use 2 s backoff')
    expect(res!.replyText).toContain('## Guesses')
    expect(res!.fingerprint).toMatch(/^ended-answer:/)
  })

  it('auto-replies to a reversible code-cleanup choice when no hands-on command or owner-only class is present', () => {
    const res = endedAutoAnswer(
      ownerWait({
        text: 'name legacy-a.ts, legacy-b.ts and legacy-c.ts keep or delete',
        recommendation: 'keep all three legacy readers for now.',
      }),
      OWNER_ONLY_DEFAULT,
    )
    expect(res).not.toBeNull()
    expect(res!.recommendation).toBe('keep all three legacy readers for now.')
  })

  it('returns null for non-owner waits, missing recommendations, or hands-on shell commands', () => {
    expect(endedAutoAnswer({ kind: 'silent' }, OWNER_ONLY_DEFAULT)).toBeNull()
    expect(endedAutoAnswer(ownerWait({ wait: { kind: 'person', login: 'alice' } }), OWNER_ONLY_DEFAULT)).toBeNull()
    expect(endedAutoAnswer(ownerWait({ recommendation: undefined }), OWNER_ONLY_DEFAULT)).toBeNull()
    expect(endedAutoAnswer(ownerWait({ recommendation: '   ' }), OWNER_ONLY_DEFAULT)).toBeNull()
    expect(endedAutoAnswer(ownerWait({ steps: { commands: ['pnpm check'], paths: [], links: [] } }), OWNER_ONLY_DEFAULT)).toBeNull()
  })

  it.each([
    ['owner-only secret', 'Rotate the API token before release?', 'Rotate it now.'],
    ['owner-only merge hold', 'Merge PR #42 into develop? It touches a merge hold path.', 'Merge PR #42.'],
    ['repo permissions', 'Should two engineers hold maintain instead of admin on this repository?', 'Move both to maintain.'],
    ['hands-on imperative run', 'run the paste block to write the secrets', 'Run it now.'],
    ['hands-on imperative open', 'open a Needs You card and verify the layout', 'Open one card.'],
    ['owner question will you', 'Will you check the ten picker screens at both widths now?', 'Check both widths.'],
    ['claude cannot', 'name the production table (Claude cannot find the lookup in the repo)', 'Check the DB.'],
    ['aws account ops', 'Can the shared AWS account get its missing image repository created now?', 'Create it.'],
    ['domain sign-off', 'sign-off on the physics change and add domain-reviewed', 'Ask the engineers.'],
  ])('keeps %s with the owner', (_why, text, recommendation) => {
    expect(endedAutoAnswer(ownerWait({ text, recommendation }), OWNER_ONLY_DEFAULT)).toBeNull()
  })
})
