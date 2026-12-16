// Every needs-you row carries a decision for James (James, 2026-11-11): a question, why it is his, each option with what it does, and Claude's pick when the facts settle it.
import { describe, expect, it } from 'vitest'
import { cardRecommendation } from '../../../src/core/card-contract.js'
import { decisionFor } from '../../../src/core/decision.js'
import { headlineOf } from '../../../src/page/needs-helpers.js'
import { DEFAULT_REPO_POLICY, type Facts, type Presentation, type RowState } from '../../../src/core/model.js'
import { present } from '../../../src/core/present.js'
import { ownerName } from '../../../src/core/owner.js'
import type { PrDecisionInput } from '../../../src/core/decision.js'

const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)

describe('decisionFor', () => {
  it('turns a closing-closed PR into a question naming how and when its story closed, with Close PR and what it does', () => {
    const state = { kind: 'idle', facts: { kind: 'closing-closed', closed: [{ ref: 'o/r#847', reason: 'COMPLETED', at: '2026-10-21T18:27:49Z' }] } } as unknown as RowState
    const d = decisionFor(state, pres('closing stories closed: close or reopen', ['close-pr', 'open-pr']))
    expect(d.question).toBe('Is this PR still needed? Story #847 closed as completed on 2026-10-21, while the PR stayed open.')
    expect(d.why).toContain('reopen #847')
    expect(d.options).toEqual([{ op: 'close-pr', label: 'Close PR', outcome: 'the PR closes unmerged, and its change does not land' }])
    expect(d.pick).toBeUndefined()
  })

  it('offers a closing-closed PR whose row has a thread action "Rebase, fix and merge", carrying the instruction text', () => {
    const state = { kind: 'idle', facts: { kind: 'closing-closed', closed: [{ ref: 'o/r#847', reason: 'COMPLETED', at: '2026-10-21T18:27:49Z' }] } } as unknown as RowState
    const d = decisionFor(state, pres('closing stories closed: close or reopen', ['close-pr', 'thread-on-this', 'open-pr']))
    expect(d.options.map((o) => o.op)).toEqual(['close-pr', 'thread-on-this'])
    const rebase = d.options.find((o) => o.op === 'thread-on-this')
    expect(rebase?.label).toBe('Rebase, fix and merge')
    expect(rebase?.text).toContain('Reopen #847')
    expect(rebase?.text).toContain('rebase')
  })

  it('gives a red PR whose thread ended asking for Merge the red card, with a reply that sends the thread back to fix the checks', () => {
    const state = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'press Merge on PR 1008 once its checks are green on `910dd439`' } }, facts: { kind: 'red', why: ['checks'] } } as unknown as RowState
    const d = decisionFor(state, pres('Waiting on you: press Merge on PR 1008 once its checks are green', ['open', 'reply', 'settle', 'open-issue']))
    expect(d.question).not.toBe('press Merge on PR 1008 once its checks are green on `910dd439`')
    expect(d.question.toLowerCase()).toContain('red')
    const fix = d.options.find((o) => o.op === 'reply')
    expect(fix?.label).toBe('Fix the checks, then ask again')
    expect(fix?.text).toMatch(/fix/i)
  })

  // docketship#4291: the question says each red reason in words; the reason codes never reach it.
  const heldRed = (why: string[]) => decisionFor(
    { kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'press Merge' } }, facts: { kind: 'red', why } } as unknown as RowState,
    pres('Waiting on you: press Merge', ['open', 'reply', 'settle']),
  )

  it('keeps both reason codes out of the question of a held PR with a stuck status and a conflict', () => {
    const { question } = heldRed(['stale-status', 'conflict'])
    expect(question).toBe('The thread asks you to merge, but the PR has a status check stuck pending and has a merge conflict. Send the thread back to unblock the merge?')
    // The card's headline is the ask alone, so the ask names what is sent back and why.
    expect(headlineOf(question)).toBe('Send the thread back to unblock the merge?')
    expect(question).not.toMatch(/stale-status|\(conflict|conflict\)/)
  })

  it.each([
    ['checks', 'has red checks'],
    ['stale-status', 'has a status check stuck pending'],
    ['conflict', 'has a merge conflict'],
    ['changes-requested', 'has a review asking for changes'],
    ['queue-ejected', 'was removed from the merge queue'],
    ['batch-failed', 'failed the batch run'],
  ])('words the held-red reason %s in the question and the reply text', (why, words) => {
    const d = heldRed([why])
    expect(d.question).toContain(`the PR ${words}.`)
    expect(d.options.find((o) => o.op === 'reply')?.text).toContain(`The PR ${words}.`)
  })

  it('tells the thread of a PR with red checks and a conflict to fix both', () => {
    const reply = heldRed(['checks', 'conflict']).options.find((o) => o.op === 'reply')
    expect(reply?.label).toBe('Fix the PR, then ask again')
    expect(reply?.text).toContain('Fix the red checks.')
    expect(reply?.text).toContain('resolve the conflicts')
  })

  it('never calls a conflict red checks on an idle PR card that picks Fix', () => {
    const state = { kind: 'idle', facts: { kind: 'red', why: ['conflict'] } } as unknown as RowState
    const d = decisionFor(state, pres('Red: merge conflict', ['fix', 'close-pr']), { fixNote: 'Fix thread failed to start' })
    expect(d.pick).toBe('fix')
    expect(d.recommendation).toBe('Fix again. The PR has a merge conflict; a Fix thread reads what blocks the PR and works on it.')
    expect([d.question, d.why, d.recommendation, ...d.options.map((o) => o.outcome)].join('\n')).not.toMatch(/checks (are|is) red|red checks/i)
  })

  // docketship#3456: a conflicting PR whose thread ended waiting on the owner is sent back to rebase by the hub, so its card offers no `Rebase and rerun CI`.
  it('offers no "Rebase and rerun CI" option on a conflicting PR whose thread ended waiting on James', () => {
    for (const why of [['conflict'], ['checks', 'conflict']]) {
      const state = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'merge once CI on 740dde0b is green' } }, facts: { kind: 'red', why } } as unknown as RowState
      const d = decisionFor(state, pres('Waiting on you: merge once CI on 740dde0b is green', ['open', 'reply', 'settle', 'open-issue']))
      expect(d.options.some((o) => o.label === 'Rebase and rerun CI')).toBe(false)
      expect(d.question.toLowerCase()).not.toContain('rebase it and rerun ci')
    }
  })

  it('asks whether to accept a thread that says it is done, and carries no pick', () => {
    const state = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'claims-done' } }, facts: { kind: 'in-review', prs: [] } } as unknown as RowState
    const d = decisionFor(state, pres('Says done', ['open', 'reply', 'settle']))
    expect(d.question).toBe('The thread says the work is done. Accept it?')
    expect(d.options.map((o) => o.op)).toEqual(['reply', 'settle'])
    expect(d.pick).toBeUndefined()
  })

  it('leaves out a pick whose button the row does not offer', () => {
    const state = { kind: 'idle', facts: { kind: 'needs-owner', need: 'approve', detail: 'approve?' } } as unknown as RowState
    expect(decisionFor(state, pres('Approve?', ['open-issue'])).pick).toBeUndefined()
  })

  // #3191: the Done-when's boundary: the card's options come from the presented row, not from a hand-built action list.
  it('offers an idle held PR Merge, Start review and Close PR, and disables Merge when the PR has no CI', () => {
    const idle = (facts: Facts): RowState => ({ kind: 'idle', facts, t3: 'ok' })
    const card = (facts: Facts, checks: PrDecisionInput['checks']) => {
      const state = idle(facts)
      const p = present(state, { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, DEFAULT_REPO_POLICY, { kind: 'pr' })
      const pr: PrDecisionInput = { headSha: '6bb6a3f9c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6', checks, files: [], filesTruncated: false, holdPaths: [], createdAt: '2026-11-10T00:00:00Z', closes: [] }
      return decisionFor(state, p, { pr }).options
    }
    const green = card({ kind: 'needs-review', holds: ['risk some'] }, 'success')
    expect(green.map((o) => o.op)).toEqual(['merge', 'review', 'close-pr'])
    expect(green.find((o) => o.op === 'merge')?.disabled).toBeUndefined()
    const noCi = card({ kind: 'needs-review', holds: ['no CI'] }, 'none')
    expect(noCi.map((o) => o.op)).toEqual(['merge', 'review', 'close-pr'])
    expect(noCi.find((o) => o.op === 'merge')?.disabled).toBe('CI is not reported at 6bb6a3f')
  })

  it('names each held path once in a merge-hold question, joined with "and"', () => {
    const state = { kind: 'idle', facts: { kind: 'needs-review', holds: ['touches services/releases/migrations/**', 'touches infra/**'] } } as unknown as RowState
    expect(decisionFor(state, pres('Merge hold', ['merge'])).question).toBe('Review this PR and let it merge? It touches services/releases/migrations/** and infra/**.')
  })
})

// docketship#3189: a merge-hold card carries the brief the thread wrote at the PR's head, the facts the hub holds, and Merge, Start review and Close PR.
describe('decisionFor on a merge hold (#3189)', () => {
  const HEAD = '6bb6a3f9c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6'
  const state = {
    kind: 'busy',
    work: { kind: 'ended', ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'WAITING ON JAMES: merge hold touches infra/** (James’s Merge button on the PR row is the approval)' } },
    facts: { kind: 'needs-review', holds: ['touches infra/**'] },
  } as unknown as RowState
  const held = pres('Merge hold: touches infra/**', ['merge', 'reply', 'settle', 'open-pr'])
  const parts = { what: 'Adds migration 0042.', why: 'The repo holds infra/** for James.', evidence: 'CI green on 6bb6a3f9; 412 passed, 0 failed.', recommendation: 'Merge. No backfill.', options: 'Merge lands it.' }
  const pr = (over: Partial<PrDecisionInput> = {}): PrDecisionInput => ({
    headSha: HEAD, checks: 'success', files: ['infra/a.tf', 'src/b.ts'], filesTruncated: false, holdPaths: ['infra/**'], createdAt: '2026-11-10T00:00:00Z', closes: ['story:o/r#9'],
    fileStats: [{ path: 'infra/a.tf', additions: 12, deletions: 3 }, { path: 'src/b.ts', additions: 4, deletions: 0 }], ...over,
  })

  it('returns the brief’s five parts and the hub facts, with Merge, Start review and Close PR and no Settle', () => {
    const d = decisionFor(state, held, { brief: { head: HEAD, parts }, pr: pr() })
    expect(d.brief).toEqual(parts)
    expect(d.noBrief).toBeUndefined()
    expect(d.facts).toEqual({
      ci: { state: 'success', sha: HEAD },
      heldFiles: [{ path: 'infra/a.tf', added: 12, removed: 3 }],
      size: { files: 2, added: 16, removed: 3, truncated: false },
      createdAt: '2026-11-10T00:00:00Z',
      closes: ['story:o/r#9'],
      holds: [{ rule: 'touches infra/**', reason: 'The repo policy holds pull requests that change files matching infra/**, and this PR changes one.' }],
    })
    expect(d.options.map((o) => o.op)).toEqual(['merge', 'review', 'close-pr'])
    expect(d.options.find((o) => o.op === 'merge')?.disabled).toBeUndefined()
  })

  it('(#3244) carries the brief\'s questions as decision.questions, and none when the brief has none', () => {
    const questions = [{ question: 'Merge PR 91 now?', header: 'Merge', multiSelect: false, options: [{ label: 'Merge now (Recommended)', description: 'Squashes into develop.' }, { label: 'Start review', description: 'A thread re-checks.' }] }]
    expect(decisionFor(state, held, { brief: { head: HEAD, parts, questions }, pr: pr() }).questions).toEqual(questions)
    expect(decisionFor(state, held, { brief: { head: HEAD, parts }, pr: pr() })).not.toHaveProperty('questions')
    expect(decisionFor(state, held, { brief: { head: 'ffffffff0000', parts, questions }, pr: pr() })).not.toHaveProperty('questions')
  })

  it('disables Merge while CI at the head is not green, and names the state', () => {
    const d = decisionFor(state, held, { brief: { head: HEAD, parts }, pr: pr({ checks: 'pending' }) })
    expect(d.options.find((o) => o.op === 'merge')?.disabled).toBe('CI is pending at 6bb6a3f')
  })

  it('drops a brief written at an older head and says Start review writes one', () => {
    const d = decisionFor(state, held, { brief: { head: 'ffffffff0000', parts }, pr: pr() })
    expect(d.brief).toBeUndefined()
    expect(d.noBrief).toBe('No brief for 6bb6a3f: Start review writes one')
    expect(d.facts?.heldFiles).toHaveLength(1)
    expect(d.options.map((o) => o.op)).toEqual(['merge', 'review', 'close-pr'])
  })

  it('says so when no brief exists at all', () => {
    expect(decisionFor(state, held, { brief: null, pr: pr() }).noBrief).toBe('No brief for 6bb6a3f: Start review writes one')
  })

  it('(#3574) recommends Start review when no brief exists, with the hub\u2019s own facts as the reason', () => {
    const d = decisionFor(state, held, { brief: null, pr: pr() })
    expect(d.pick).toBe('review')
    expect(d.recommendation).toBe('Start review. CI is green at 6bb6a3f and the diff is 2 files +16 \u22123; a thread reads the held files and writes the brief.')
  })

  it('(#3574) names a CI state that is not green in the recommendation, and a stale brief gets the same recommendation', () => {
    const d = decisionFor(state, held, { brief: { head: 'ffffffff0000', parts }, pr: pr({ checks: 'pending', fileStats: undefined }) })
    expect(d.pick).toBe('review')
    expect(d.recommendation).toBe('Start review. CI is pending at 6bb6a3f and the diff is 2 files; a thread reads the held files and writes the brief.')
  })

  it('(#3574) leaves the recommendation to the brief when a current brief exists', () => {
    const d = decisionFor(state, held, { brief: { head: HEAD, parts }, pr: pr() })
    expect(d).not.toHaveProperty('recommendation')
    expect(d.pick).toBeUndefined()
  })

  it('reports a held file’s line counts as null when the read carried none', () => {
    const d = decisionFor(state, held, { brief: null, pr: pr({ fileStats: undefined }) })
    expect(d.facts?.heldFiles).toEqual([{ path: 'infra/a.tf', added: null, removed: null }])
  })
})

describe('decisionFor on a WAITING ON JAMES card (#3189)', () => {
  it('carries the issue brief, with no head check', () => {
    const state = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'WAITING ON JAMES: add the secret' } }, facts: { kind: 'in-review', prs: [] } } as unknown as RowState
    const parts = { what: 'w', why: 'y', evidence: 'e', recommendation: 'r', options: 'o' }
    const d = decisionFor(state, pres('add the secret', ['reply', 'settle']), { brief: { head: null, parts } })
    expect(d.brief).toEqual(parts)
    expect(d.noBrief).toBeUndefined()
    expect(d.options.map((o) => o.op)).toEqual(['reply', 'settle'])
  })
})

// A brief expires once the thread ran again or the owner answered it after the brief was written.
describe('decisionFor on a brief the thread or the owner moved past', () => {
  const state = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'WAITING ON JAMES: add the secret' } }, facts: { kind: 'in-review', prs: [] } } as unknown as RowState
  const parts = { what: 'w', why: 'y', evidence: 'e', recommendation: 'r', options: 'o' }
  const card = pres('add the secret', ['reply', 'settle'])
  const WRITTEN = '2026-11-14T10:00:00Z'
  const BEFORE = '2026-11-14T09:00:00Z'
  const AFTER = '2026-11-14T11:00:00Z'

  it('drops an issue brief written before the newest run of the ending thread started', () => {
    expect(decisionFor(state, card, { brief: { head: null, at: WRITTEN, parts }, endingRunAt: AFTER }).brief).toBeUndefined()
  })

  it('keeps an issue brief written during the run that ended', () => {
    expect(decisionFor(state, card, { brief: { head: null, at: WRITTEN, parts }, endingRunAt: BEFORE }).brief).toEqual(parts)
  })

  it('drops an issue brief followed by an accepted owner press', () => {
    expect(decisionFor(state, card, { brief: { head: null, at: WRITTEN, parts }, ownerAnsweredAt: AFTER }).brief).toBeUndefined()
  })

  it('keeps an issue brief when the owner last pressed before it was written', () => {
    expect(decisionFor(state, card, { brief: { head: null, at: WRITTEN, parts }, ownerAnsweredAt: BEFORE }).brief).toEqual(parts)
  })

  it('keeps a brief that carries no time, whatever the later activity', () => {
    expect(decisionFor(state, card, { brief: { head: null, parts }, endingRunAt: AFTER, ownerAnsweredAt: AFTER }).brief).toEqual(parts)
  })

  // docketship#2744: the owner answered by editing the story body (the question moved from `## Parked` to `## Answered`), which leaves no launch or thread message for `ownerAnsweredAt` to see.
  describe('a brief whose question the story body holds under ## Answered', () => {
    const question = (text: string) => ({ question: text, header: 'h', multiSelect: false, options: [{ label: 'a', description: 'a' }, { label: 'b', description: 'b' }] })
    const brief = (...texts: string[]) => ({ head: null, at: WRITTEN, parts, questions: texts.map(question) })
    const asked = 'Which backoff should the retry use, 1 s or 2 s?'

    it('shows no brief, no questions and no pick', () => {
      const d = decisionFor(state, card, { brief: brief(asked), answeredEntries: [`${asked} Answer: 2 s, because the hub polls every second.`] })
      expect(d).not.toHaveProperty('brief')
      expect(d).not.toHaveProperty('questions')
    })

    it('matches the question through case, markdown and spacing', () => {
      const d = decisionFor(state, card, { brief: brief(asked), answeredEntries: ['**which backoff should the retry use,**  `1 s` or 2 s? Answer: 2 s'] })
      expect(d).not.toHaveProperty('brief')
    })

    it('keeps a brief when only one of its two questions is answered', () => {
      const d = decisionFor(state, card, { brief: brief(asked, 'Should the cache live on disk?'), answeredEntries: [asked] })
      expect(d.brief).toEqual(parts)
    })

    it('keeps a brief whose question is not under ## Answered', () => {
      expect(decisionFor(state, card, { brief: brief(asked), answeredEntries: ['Should the cache live on disk? Answer: yes'] }).brief).toEqual(parts)
      expect(decisionFor(state, card, { brief: brief(asked), answeredEntries: [] }).brief).toEqual(parts)
    })

    it('keeps a brief that carries no questions, because nothing ties it to an entry', () => {
      expect(decisionFor(state, card, { brief: { head: null, at: WRITTEN, parts }, answeredEntries: [asked] }).brief).toEqual(parts)
    })

    it('drops the brief even when it carries no time', () => {
      expect(decisionFor(state, card, { brief: { head: null, parts, questions: [question(asked)] }, answeredEntries: [asked] })).not.toHaveProperty('brief')
    })
  })

  it('drops the questions and the pick of a brief it drops', () => {
    const d = decisionFor(state, card, { brief: { head: null, at: WRITTEN, parts, questions: [{ question: 'q', header: 'h', multiSelect: false, options: [{ label: 'a', description: 'a' }, { label: 'b', description: 'b' }] }] }, endingRunAt: AFTER })
    expect(d).not.toHaveProperty('questions')
    expect(d).not.toHaveProperty('brief')
  })
})

// docketship#5555: the hub re-checked a blocked story, its thread ended on the same ask, and the card dropped the brief nobody had answered.
describe('decisionFor on a brief only the hub ran past', () => {
  const ASK = 'issue the dev probe invite and send its token (Claude has no dev admin session)'
  const ending = (text: string): RowState => ({ kind: 'busy', work: { kind: 'ended', thread: { threadId: 't1' }, ending: { kind: 'waiting-on', wait: { kind: 'james' }, text } }, facts: { kind: 'held', why: { code: 'marker', text: 'Ada has not issued the dev probe invite' } } } as unknown as RowState)
  const parts = {
    what: "Issue the dev probe account's invite so the merged script can mint its staff API key.",
    why: 'Owner-only: secret. The invite needs a dev admin session, and the invite token is a credential Claude cannot create.',
    evidence: 'The script and its 6 tests are on develop.',
    recommendation: 'Issue the invite (Recommended): it uses the session Ada already has.',
    options: '- Issue the invite (Recommended): Ada sends the invite link from the form. - Claude runs bootstrap_admin.py: Claude issues the invite itself.',
  }
  const questions = [{ question: 'Who issues the dev probe invite?', header: 'Dev invite', multiSelect: false, options: [{ label: 'Issue the invite (Recommended)', description: 'Ada sends the invite link from the form.' }, { label: 'Claude runs bootstrap_admin.py', description: 'Claude issues the invite itself.' }] }]
  const brief = { head: null, at: '2026-11-16T00:57:06Z', parts, questions }
  const hubRan = { endingRunAt: '2026-11-30T01:02:59Z', hubLaunchedAt: '2026-11-30T01:01:31Z', ownerAnsweredAt: null }
  const card = (text: string) => pres(text, ['open', 'reply', 'settle'])

  it('keeps the brief, its questions and its recommendation while the thread still asks for the same step', () => {
    const d = decisionFor(ending(ASK), card(ASK), { brief, ...hubRan })
    expect(d.brief).toEqual(parts)
    expect(d.questions).toEqual(questions)
    expect(cardRecommendation(d)?.lead).toContain('Issue the invite')
  })

  it('drops the brief when the thread now asks for something else', () => {
    const other = "press the new-budget button on this story's row in the picker (Claude cannot grant spend)"
    expect(decisionFor(ending(other), card(other), { brief, ...hubRan }).brief).toBeUndefined()
  })

  // docketship#284: a thread that ran again after the owner answered, and asks for the same step, re-asks the brief; the answer no longer expires it.
  it('keeps the brief when the owner answered it and the thread then ran again and asks for the same step', () => {
    expect(decisionFor(ending(ASK), card(ASK), { brief, ...hubRan, ownerAnsweredAt: '2026-11-29T09:00:00Z' }).brief).toEqual(parts)
  })

  it('drops the brief once the owner answered it after the last run, though the thread asks for the same step', () => {
    expect(decisionFor(ending(ASK), card(ASK), { brief, ...hubRan, ownerAnsweredAt: '2026-12-01T09:00:00Z' }).brief).toBeUndefined()
  })

  it('drops the brief once the owner answered it and the thread then ran again and asks for something else', () => {
    const other = "press the new-budget button on this story's row in the picker (Claude cannot grant spend)"
    expect(decisionFor(ending(other), card(other), { brief, ...hubRan, ownerAnsweredAt: '2026-11-29T09:00:00Z' }).brief).toBeUndefined()
  })

  it('drops the brief when the ask is too short to compare, or names only an owner-only class', () => {
    for (const text of ['issue the invite', 'Owner-only: secret']) expect(decisionFor(ending(text), card(text), { brief, ...hubRan }).brief).toBeUndefined()
  })

  it('reads the parked question of an idle story as its ask', () => {
    const idle = (detail: string) => ({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail } }) as unknown as RowState
    const activity = { hubLaunchedAt: hubRan.hubLaunchedAt }
    expect(decisionFor(idle(`Owner-only: secret. ${ASK}`), card(ASK), { brief, ...activity }).brief).toEqual(parts)
    expect(decisionFor(idle('Which backoff should the retry queue use between attempts?'), card('x'), { brief, ...activity }).brief).toBeUndefined()
  })

  it('shows the reason of the blocked marker as the why when the card has no brief', () => {
    const d = decisionFor(ending(ASK), card(ASK), {})
    // docketship#211: the ask's trailing parenthetical is the reason Claude cannot run the step, so it leads the why and the marker reason follows.
    expect(d.why).toBe(`Claude has no dev admin session. Ada has not issued the dev probe invite. The thread stopped until you do this step.`)
  })
})

// docketship#3204: a merge ask that went red offers no merge.
describe('decisionFor on a merge ask that went red (docketship#3204)', () => {
  it('offers no merge', () => {
    const state = {
      kind: 'busy',
      work: { kind: 'ended', ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'merge hold: touches infra/**' } },
      facts: { kind: 'red', why: ['conflict'] },
    } as unknown as RowState
    const p = present(state, { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, DEFAULT_REPO_POLICY, { kind: 'pr', closesIssue: true })
    const d = decisionFor(state, p, {})
    expect(d.options.map((o) => o.op)).not.toContain('merge')
    expect(d.question).not.toMatch(/merge this|let it merge/i)
  })
})

// docketship#3214: a red PR card names why its Fix is not running and the one action that unblocks it.
describe('decisionFor on a red PR row (docketship#3214)', () => {
  const state: RowState = { kind: 'idle', facts: { kind: 'red', why: ['checks', 'conflict'] }, t3: 'ok' }
  const base = present(state, { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, DEFAULT_REPO_POLICY, { kind: 'pr', closesIssue: true })
  const card = (fixNote: string | null) => decisionFor(state, base, { fixNote })

  it('starts from a red needs-you row', () => {
    expect(base.section).toBe('needs-you')
    expect(base.label).toBe('Red: checks failing, merge conflict')
  })

  it('tells James to answer the closing story first, with an Open story option', () => {
    for (const note of ['story #652 held', 'story #959 needs-decision', 'story #12 blocked']) {
      const d = card(note)
      const n = note.split(' ')[1]!
      expect(d.question).toBe(`Story ${n} is ${note.split(' ')[2]}, so this PR's Fix waits`)
      expect(d.options.map((o) => o.label)).toContain('Open story')
      expect(d.options.map((o) => o.op)).toContain('open-issue')
    }
  })

  it('names how often the Fix ran, offers a manual Fix and Close PR, and picks neither', () => {
    for (const [note, runs] of [['3 Fix launches spent', 3], ['3 conflict-only Fix launches in a row', 3]] as const) {
      const d = card(note)
      expect(d.question).toBe(`Fix ran ${runs} times, and the PR is still red: checks failing, merge conflict. Run a Fix by hand, or close the PR?`)
      expect(d.options.map((o) => o.label)).toEqual(['Run Fix by hand', 'Close PR'])
      expect(d.pick).toBeUndefined()
    }
  })

  it('says the Fix could not start for a launch fault, and offers Fix again', () => {
    const causes: Array<[string, string]> = [['Fix thread failed: Claude could not authenticate', 'Claude could not sign in'], ['Fix thread is not listed in T3', 'T3 does not list the Fix thread'], ['checks rerun failed to start', "the rerun of the PR's checks did not start"]]
    for (const [note, cause] of causes) {
      const d = card(note)
      expect(d.question).toBe(`Fix could not start: ${cause}`)
      expect(d.options.map((o) => o.op)).toContain('fix')
      expect(d.pick).toBe('fix')
    }
  })

  it('says the Fix asked for a merge while the PR is red, and offers Fix again', () => {
    const d = card('Fix ended WAITING ON james: press Merge on PR #40 (merge hold: touches infra/**)')
    expect(d.question).toBe('The Fix asked for a merge but the PR is red')
    expect(d.options.map((o) => o.op)).toEqual(['fix', 'close-pr'])
  })

  it('offers Fix again and Close PR when the note names no cause, or there is no note', () => {
    for (const note of [null, 'Fix settled with no push', 'bridge full 3 of 3']) {
      expect(card(note).options.map((o) => o.op)).toEqual(['fix', 'close-pr'])
    }
  })

  it('never leaves a red needs-you card with zero options, even without a Fix action', () => {
    const noFix: Presentation = { ...base, actions: base.actions.filter((a) => a.op !== 'fix') }
    expect(decisionFor(state, noFix, {}).options.map((o) => o.op)).toEqual(['close-pr'])
    expect(decisionFor(state, base).question).not.toBe('This row waits on you.')
  })

describe('epic closure card (2026-11-13: the card named no epic detail)', () => {
  it('names how many stories closed and which, from the facts detail', () => {
    const state = { kind: 'idle', facts: { kind: 'needs-owner', need: 'verify', detail: '3 stories closed: #2849, #2850, #2851' } } as unknown as RowState
    const d = decisionFor(state, pres('All stories closed', ['verify', 'thread-on-this', 'close']))
    expect(d.question).toBe('Close this epic? All 3 of its stories are closed.')
    expect(d.why).toBe('Closed: #2849, #2850, #2851. You own epic closure; Verify starts a thread that checks the epic delivered its outcome before closing it.')
  })

  it('keeps a plain question for a detail with no count', () => {
    const state = { kind: 'idle', facts: { kind: 'needs-owner', need: 'verify', detail: 'all stories closed' } } as unknown as RowState
    expect(decisionFor(state, pres('All stories closed', ['verify'])).question).toBe('Close this epic? All of its stories are closed.')
  })
})

})

// A held PR whose thread ended waiting on the owner badged Reply as Claude's pick, so the owner's "yes" went to the thread as text and the card came back.
describe('decisionFor on a held PR whose thread ended waiting on the owner', () => {
  const state = {
    kind: 'busy',
    work: { kind: 'ended', ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'press Mark reviewed, then Merge, on the PR #1577 row' } },
    facts: { kind: 'needs-review', holds: ['touches infra/**'] },
  } as unknown as RowState
  const p = present(state, { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, DEFAULT_REPO_POLICY, { kind: 'pr', closesIssue: true })

  it('offers Mark reviewed, which records the review the thread cannot, and picks nothing', () => {
    const d = decisionFor(state, p, {})
    expect(d.options.map((o) => o.op)).toContain('mark-reviewed')
    expect(d.pick).toBeUndefined()
  })

  it('picks nothing on a waiting card that offers no Mark reviewed', () => {
    const issue = { ...state, facts: { kind: 'in-review', prs: [] } } as unknown as RowState
    expect(decisionFor(issue, pres('add the secret', ['reply', 'settle'])).pick).toBeUndefined()
  })
})

describe('decisionFor names the what on thin cards', () => {
  const needsOwner = (need: string, detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need, detail } }) as unknown as RowState

  it('names the story on an Approve card and says approval starts automation', () => {
    const d = decisionFor(needsOwner('approve', 'approve?'), pres('Approve?', ['approve', 'open-issue']), { title: 'Cache the picker feed' })
    expect(d.question).toContain('Cache the picker feed')
    expect(d.question).toContain('Approve')
    expect(d.why).toContain('automation builds it')
    expect(d.pick).toBeUndefined()
  })

  describe('an Approve card for a story whose Done-when is read (story facts)', () => {
    const approve = (doneWhen: Array<{ tag: string; text: string; kind: 'build' | 'owner' }>): RowState =>
      ({ kind: 'idle', facts: { kind: 'needs-owner', need: 'approve', detail: 'approve?', story: { outcome: 'The card says what the story does.', doneWhen } } }) as unknown as RowState
    const build = (tag: string) => ({ tag, text: `${tag} line`, kind: 'build' as const })
    const owner = (tag: string) => ({ tag, text: `${tag} line`, kind: 'owner' as const })

    it('picks Approve and names the count and tags when every Done-when line is a build line', () => {
      const d = decisionFor(approve([build('test'), build('cmd'), build('test')]), pres('Approve?', ['approve', 'open-issue']), { title: 'Cache the picker feed' })
      expect(d.pick).toBe('approve')
      expect(d.brief).toBeUndefined()
      expect(d.story?.outcome).toBe('The card says what the story does.')
      expect(cardRecommendation(d)?.rest).toBe('Its Done-when has 3 checks automation can run (test, cmd) and no step reserved for you.')
    })

    it('says one check in the singular', () => {
      const d = decisionFor(approve([build('cmd')]), pres('Approve?', ['approve', 'open-issue']))
      expect(cardRecommendation(d)?.rest).toContain('has 1 check automation can run (cmd)')
    })

    it('picks Approve on a mixed story and says which lines stay the owner’s', () => {
      const d = decisionFor(approve([build('test'), owner('James')]), pres('Approve?', ['approve', 'open-issue']), { title: 'Cache the picker feed' })
      expect(d.pick).toBe('approve')
      expect(d.why).toContain('1 Done-when line (you)')
      expect(d.why).toContain('stays yours')
    })

    it('asks one short sentence for a story with only owner lines, picks nothing and recommends recording them on the issue', () => {
      const d = decisionFor(approve([owner('James'), owner('James')]), pres('Approve?', ['approve', 'open-issue']), { title: 'Cache the picker feed' })
      expect(d.question).toBe('Approve a story with no build work?')
      expect(headlineOf(d.question)).toBe(d.question)
      expect(d.question.length).toBeLessThan(100)
      expect(d.why).toBe('Every Done-when line is one only you can close, so approving starts a thread with nothing to build.')
      expect(d.pick).toBeUndefined()
      const rec = cardRecommendation(d)
      expect(rec?.lead).toBe('Open issue and record the 2 Done-when lines (you) there, because approving would start a thread with nothing to build')
      expect(rec?.rest).toBe('')
      expect(d.recommendation).not.toContain('. ')
    })

    it('words the all-owner recommendation in the singular for one line', () => {
      const d = decisionFor(approve([owner('owner')]), pres('Approve?', ['approve', 'open-issue']))
      expect(cardRecommendation(d)?.lead).toBe('Open issue and record the 1 Done-when line (owner) there, because approving would start a thread with nothing to build')
    })

    it('keeps today’s card when the row carries no story facts', () => {
      const d = decisionFor(needsOwner('approve', 'approve?'), pres('Approve?', ['approve', 'open-issue']), { title: 'Cache the picker feed' })
      expect(d.pick).toBeUndefined()
      expect(d.story).toBeUndefined()
      expect(d.recommendation).toBeUndefined()
    })
  })

  it('keeps the generic Approve question when the row carries no title', () => {
    const d = decisionFor(needsOwner('approve', 'approve?'), pres('Approve?', ['approve', 'open-issue']))
    expect(d.question).toBe('Approve this story so automation can build it?')
  })

  // The owner, 2026-11-18: the why no longer lists the buttons ("Answer: a thread takes your answer…"); the buttons say what they do.
  it('drops the Owner-only tag and names the story on a bare class tag, with no list of the buttons', () => {
    const d = decisionFor(needsOwner('answer', 'Owner-only: spend'), pres('Owner-only: spend', ['answer', 'close']), { title: 'Raise the LLM budget' })
    expect(d.question).not.toMatch(/Owner-only/i)
    expect(d.question).toContain('Raise the LLM budget')
    expect(d.question).toContain('spend')
    expect(d.why).toContain('spend')
    expect(d.why).not.toMatch(/Answer:|Close:/)
  })

  // The owner, 2026-11-25: "I click Answer, but is Claude going to answer, or am I supposed to?" The press starts a T3 thread that asks the owner each open question.
  it('names T3 and who asks on the Answer option', () => {
    const d = decisionFor(needsOwner('answer', 'Owner-only: spend'), pres('Owner-only: spend', ['answer', 'close']), { title: 'Raise the LLM budget' })
    const answer = d.options.find((o) => o.op === 'answer')
    expect(answer?.label).toBe('Answer in T3')
    expect(answer?.outcome).toBe('opens a thread in T3 that asks you each open question, one at a time; you answer there')
  })

  it('strips Asking:, WAITING ON JAMES: and the owner name prefix from a question', () => {
    const asked = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'question', text: 'Asking: which region should it use?' } }, facts: { kind: 'ready' } } as unknown as RowState
    expect(decisionFor(asked, pres('Asked: x', ['reply'])).question).toBe('which region should it use?')
    const waiting = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'question', text: 'WAITING ON JAMES: add the secret' } }, facts: { kind: 'ready' } } as unknown as RowState
    expect(decisionFor(waiting, pres('x', ['reply'])).question).toBe('Add the secret for this story?')
    const name = ownerName()
    const held = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'x' } }, facts: { kind: 'needs-review', holds: ['touches infra/**'] } } as unknown as RowState
    const d = decisionFor(held, pres(`${name}: press Mark reviewed, then Merge, on the PR #1577 row`, ['mark-reviewed', 'reply']))
    expect(d.question).toBe('press Mark reviewed, then Merge, on the PR #1577 row')
  })
  // docketship#3625: Acme/prediction#1602's card read "Reply" only, because the thread's AskUserQuestion options never reached the card.
  it('puts the options of the thread\'s open AskUserQuestion on the card as questions', () => {
    const questions = [
      { question: 'How should #1602 merge?', header: 'Merge', multiSelect: false, options: [{ label: 'Merge now (Recommended)', description: 'Claude merges the PR' }, { label: 'Hold', description: 'leave it open' }] },
    ]
    const state = { kind: 'busy', work: { kind: 'asking', thread: { threadId: 't' }, question: 'How should #1602 merge?', questions }, facts: { kind: 'in-review', prs: [] } } as unknown as RowState
    const d = decisionFor(state, pres('Asking: How should #1602 merge?', ['open', 'reply', 'settle']))
    expect(d.questions).toEqual(questions)
    expect(d.pick).toBeUndefined()
  })

  it('keeps a brief\'s questions over the open request\'s when both exist', () => {
    const asked = [{ question: 'Q?', header: 'H', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }]
    const briefed = [{ question: 'Brief Q?', header: 'B', multiSelect: false, options: [{ label: 'X (Recommended)', description: 'x' }, { label: 'Y', description: 'y' }] }]
    const state = { kind: 'busy', work: { kind: 'asking', thread: { threadId: 't' }, question: 'Q?', questions: asked }, facts: { kind: 'in-review', prs: [] } } as unknown as RowState
    const brief = { head: null, parts: { what: 'w', why: 'y', evidence: 'e', recommendation: 'X (Recommended): z', options: 'o' }, questions: briefed }
    const d = decisionFor(state, pres('Asking: Q?', ['open', 'reply']), { brief })
    expect(d.questions).toEqual(briefed)
  })
})
