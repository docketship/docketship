// reqts/automation-liveness.md: the pure check behind the health fault for a switched-off or silent answer pass.
import { describe, expect, it } from 'vitest'
import { answerPassFault } from '../../src/core/automation-liveness.js'

const NOW = new Date('2026-11-18T12:00:00.000Z')
const question = (askedAt: string, text = 'Which backoff, 1 s or 2 s?', repo = 'acme/app') => ({ kind: 'story' as const, repo, text, askedAt })
const base = { ownerOnly: () => undefined, now: NOW }

describe('answerPassFault', () => {
  it('flags a disabled pass while an eligible question is open', () => {
    const fault = answerPassFault({ ...base, enabled: false, started: 0, questions: [question('2026-11-18T11:00:00.000Z')] })
    expect(fault).toEqual({ reason: 'answer pass is off while 1 thread question waits for it', since: '2026-11-18T11:00:00.000Z' })
  })

  it('flags an enabled pass with no start once the oldest eligible question is 24 h old', () => {
    const fault = answerPassFault({ ...base, enabled: true, started: 0, questions: [question('2026-11-18T10:00:00.000Z'), question('2026-11-17T12:00:00.000Z')] })
    expect(fault?.since).toBe('2026-11-17T12:00:00.000Z')
    expect(fault?.reason).toContain('has not started')
  })

  // reqts/answer-pass-reads-tag.md: a question the thread tagged with an owner-only class is not one the pass would take, so it raises no fault.
  it('does not count a question the thread tagged with an owner-only class', () => {
    const tagged = question('2026-11-17T10:00:00.000Z', 'Architecture. Create a key pair, a firewall rule and an IAM role in the dev AWS account. Yes, create them?')
    expect(answerPassFault({ ...base, enabled: false, started: 0, questions: [tagged] })).toBeNull()
  })

  it('does not flag an enabled pass with no start while the oldest question is under 24 h old', () => {
    expect(answerPassFault({ ...base, enabled: true, started: 0, questions: [question('2026-11-17T12:00:01.000Z')] })).toBeNull()
  })

  it('does not flag an enabled pass that has started', () => {
    expect(answerPassFault({ ...base, enabled: true, started: 3, questions: [question('2026-11-01T00:00:00.000Z')] })).toBeNull()
  })

  it('does not flag with no question open', () => {
    expect(answerPassFault({ ...base, enabled: false, started: 0, questions: [] })).toBeNull()
  })

  it('ignores a question the owner-only list holds', () => {
    const fault = answerPassFault({ ...base, enabled: false, started: 0, questions: [question('2026-11-18T11:00:00.000Z', 'Owner-only: secret\nWhich token?'), question('2026-11-18T11:00:00.000Z', 'Rotate the API key?')] })
    expect(fault).toBeNull()
  })

  // docketship#4317: the pass leaves a PR thread's merge-hold question with the owner, so it waits for no pass.
  it('counts a merge-hold question of a story thread and not one of a PR thread', () => {
    const held = question('2026-11-18T11:00:00.000Z', 'The PR sits under a merge hold. Merge it now?')
    expect(answerPassFault({ ...base, enabled: false, started: 0, questions: [held] })).not.toBeNull()
    expect(answerPassFault({ ...base, enabled: false, started: 0, questions: [{ ...held, kind: 'pr' }] })).toBeNull()
  })

  it('reads the repo\'s own owner-only list', () => {
    const ownerOnly = (repo: string) => (repo === 'acme/app' ? ['backoff'] : undefined)
    expect(answerPassFault({ ...base, ownerOnly, enabled: false, started: 0, questions: [question('2026-11-18T11:00:00.000Z')] })).toBeNull()
    expect(answerPassFault({ ...base, ownerOnly, enabled: false, started: 0, questions: [question('2026-11-18T11:00:00.000Z', 'Which backoff?', 'acme/other')] })).not.toBeNull()
  })
})
