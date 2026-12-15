// docketship#211: framing() puts a live thread question ahead of the story's old parked headline, frames every needs-you state a card can reach,
// splits a `WAITING ON OWNER: <step> (<why>)` ending into a step and a reason, and writes the whole frame in the second person.
import { describe, expect, it } from 'vitest'
import { cardLintProblems } from '../../../src/core/card-lint.js'
import { DONE_LABEL, decisionFor, finishDecision } from '../../../src/core/decision.js'
import { DEFAULT_REPO_POLICY, OWNER_WAIT, type Decision, type PresentAnnotations, type Presentation, type RowState } from '../../../src/core/model.js'
import { present } from '../../../src/core/present.js'
import { parkedQuestions } from '../../../src/producer/issue-graph/classify.js'

const pres = (label: string, ops: string[], need = 'answer'): Presentation => ({ section: 'needs-you', need, label, actions: ops.map((op) => ({ op })) }) as unknown as Presentation
const thread = { threadId: 't' }
const asking = (question: string, facts: unknown): RowState => ({ kind: 'busy', work: { kind: 'asking', thread, question }, facts }) as unknown as RowState
const waitingOn = (text: string, facts: unknown = { kind: 'ready' }): RowState => ({ kind: 'busy', work: { kind: 'ended', thread, ending: { kind: 'waiting-on', wait: { kind: OWNER_WAIT }, text }, draining: false }, facts }) as unknown as RowState
const idle = (facts: unknown): RowState => ({ kind: 'idle', facts, t3: 'ok' }) as unknown as RowState

const JARGON_FALLBACK = /no rule routes|Its need is/

describe('a live thread question outranks the story facts under it', () => {
  it('a live ask on a needs-owner story shows the live ask, not the parked headline (prediction#3556)', () => {
    const state = asking('Should Claude save the MechE draft to a local file?', { kind: 'needs-owner', need: 'answer', detail: 'Done-when widening.' })
    const d = decisionFor(state, pres('Asking: Should Claude save the MechE draft to a local file?', ['reply', 'open']))
    expect(d.question).toBe('Should Claude save the MechE draft to a local file?')
    expect(d.why).not.toContain('Done-when widening')
  })

  it('a live ask on a story awaiting approval shows the live ask (spend-master#5)', () => {
    const state = asking('Which currency should the report use?', { kind: 'needs-owner', need: 'approve', detail: 'Approve?' })
    const d = decisionFor(state, pres('Asking: Which currency should the report use?', ['reply', 'approve', 'open'], 'approve'))
    expect(d.question).toBe('Which currency should the report use?')
    expect(d.why).toBe('The thread asked this and waits until you answer it.')
  })

  it('a live ask on a held PR asks the live question and keeps the hold as the why', () => {
    const state = asking('Merge the PR now, or wait for the docs PR?', { kind: 'needs-review', holds: ['touches infra/**'] })
    const d = decisionFor(state, pres('Asking: Merge the PR now, or wait for the docs PR?', ['reply', 'open']), { pr: { number: 3779, headSha: 'abc1234', checks: 'success', files: [], holdPaths: [] } as never })
    expect(d.question).toBe('Merge the PR now, or wait for the docs PR?')
    expect(d.why).toContain('merge hold')
    expect(d.why).toContain('infra/**')
  })
})

describe('every needs-you state a card can reach has a plain frame', () => {
  const none: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
  const run = (state: RowState, subject: Parameters<typeof present>[3]): Decision => {
    const p = present(state, none, DEFAULT_REPO_POLICY, subject)
    expect(p.section).toBe('needs-you')
    return p.decision!
  }
  const plain = (d: Decision): void => {
    expect(`${d.question} ${d.why}`).not.toMatch(JARGON_FALLBACK)
    expect(cardLintProblems(d)).toEqual([])
  }

  it('a story whose verify command failed asks to inspect it or close the story', () => {
    const verify = { why: 'failed', tail: 'exit 1', cmd: 'pnpm test' }
    const d = run(idle({ kind: 'needs-owner', need: 'verify-failed', detail: 'verify failed: pnpm test\nexit 1', verify }), { kind: 'story' })
    expect(d.question).toBe('The story verification check failed. Inspect the failure or close the story?')
    expect(d.why).toContain('`pnpm test`')
    plain(d)
  })

  it('a PR whose verify command failed names the PR and asks to inspect it or close it', () => {
    const verify = { why: 'failed', tail: '', cmd: 'pnpm test' }
    const state = idle({ kind: 'needs-owner', need: 'verify-failed', detail: 'verify failed: pnpm test', verify })
    const d = decisionFor(state, pres('Verify failed', ['open', 'close-pr', 'open-pr'], 'review'), { pr: { number: 42, headSha: 'abc1234', checks: 'success', files: [], holdPaths: [] } as never })
    expect(d.question).toBe('PR #42 failed its verification check. Inspect the failure or close the PR?')
    expect(d.why).toContain('Verification failed before merge')
    plain(d)
  })

  it('a closed story with owner items left asks to accept them', () => {
    const one = decisionFor(idle({ kind: 'closed', how: 'done', reviewItems: [{ text: 'Check the dashboard\n-', referencePath: null }] }), pres('1 item to accept', ['accept-item', 'reopen'], 'accept'))
    expect(one.question).toBe('Accept this remaining owner check on the closed story? "Check the dashboard"')
    expect(one.why).toContain('closed while owner sign-off items were still open')
    plain(one)
    const two = decisionFor(idle({ kind: 'closed', how: 'done', reviewItems: [{ text: 'a', referencePath: null }, { text: 'b', referencePath: null }] }), pres('2 items to accept', ['accept-item'], 'accept'))
    expect(two.question).toBe('Accept these 2 remaining owner checks on the closed story?')
  })

  it('a PR held for a post-release verify that never ran asks whether to merge it first and recommends Merge', () => {
    const state = idle({ kind: 'auto', mergesAt: '2026-12-01T00:00:00.000Z', verifyUnreleased: true })
    const d = decisionFor(state, pres('Held: verify has not run', ['merge', 'open-pr'], 'merge'), { pr: { number: 9, headSha: 'abc1234', checks: 'success', files: [], holdPaths: [] } as never })
    expect(d.question).toBe('Merge PR #9 before its post-release verification has run?')
    expect(d.pick).toBe('merge')
    plain(d)
  })

  it('a comparing attempt group gets Discuss and a card that names the attempt count', () => {
    const settled = '2026-11-25T00:00:00.000Z'
    const attempt = (index: number) => ({ index, threadId: `dk.abc.a${index}`, branch: `story/1-a${index}`, model: 'm', launchFailed: false, settledAt: settled })
    const ended = (index: number) => ({ kind: 'ended', thread: { threadId: `dk.abc.a${index}` }, ending: { kind: 'claims-done' }, draining: false })
    const pr = (n: number) => ({ ref: `o/r#${n}`, state: 'open', checks: 'success' })
    const input = (now: string) => ({
      record: { startedAt: settled, attempts: [attempt(1), attempt(2), attempt(3)], decision: null },
      works: new Map([[ 'dk.abc.a1', ended(1) ], [ 'dk.abc.a2', ended(2) ], [ 'dk.abc.a3', ended(3) ]]),
      prs: new Map([[ 'dk.abc.a1', pr(11) ], [ 'dk.abc.a2', pr(12) ], [ 'dk.abc.a3', pr(13) ]]),
      now,
    }) as never
    const p = present(idle({ kind: 'ready' }), none, DEFAULT_REPO_POLICY, { kind: 'story', attemptGroup: input('2026-11-25T12:00:00.000Z') })
    expect(p.actions.map((a) => a.op)).toContain('discuss')
    expect(p.decision?.question).toBe('Compare the 3 finished attempts and pick which one to keep?')
    expect(p.decision?.why).toContain('The parallel attempts finished')
    const late = present(idle({ kind: 'ready' }), none, DEFAULT_REPO_POLICY, { kind: 'story', attemptGroup: input('2026-12-20T00:00:00.000Z') })
    expect(late.label).toContain('overdue')
    expect(late.decision?.why).toContain('more than three days ago')
  })

  it('a state no rule frames reads in plain words with no rule or fact names', () => {
    const state = idle({ kind: 'stopped-weird' })
    const d = decisionFor(state, pres('Odd state', ['open']))
    expect(d.question).toBe('Review this item (Odd state)?')
    expect(d.why).not.toMatch(JARGON_FALLBACK)
    plain(d)
  })

  it('a failed start reads without raw launch codes', () => {
    const notListed = decisionFor({ kind: 'busy', work: { kind: 'failed', why: 'not-listed' }, facts: { kind: 'ready' } } as unknown as RowState, pres('Start failed: not-listed', ['retry', 'dismiss']))
    expect(notListed.question).toBe('The start failed (T3 did not list the new thread in time): try again?')
    plain(notListed)
    const bug = decisionFor({ kind: 'busy', work: { kind: 'failed', why: 'internal' }, facts: { kind: 'ready' } } as unknown as RowState, pres('Start failed: the bridge hit a bug', ['retry', 'dismiss']))
    expect(bug.question).toBe('The start failed (an internal launch step failed): try again?')
    plain(bug)
  })

  // docketship#235: a start that failed twice names its cause once, in plain words, not as the nested `Retried once, stuck again (Start failed: ...)` label.
  it('a start that failed twice reads as one plain sentence with its cause once', () => {
    const failed = (why: string): RowState => ({ kind: 'busy', work: { kind: 'failed', why }, facts: { kind: 'ready' } }) as unknown as RowState
    const same = decisionFor(failed('not-listed'), pres('Retried once, stuck again (Start failed: not-listed; T3 did not list the thread in time): retry or drop', ['retry', 'close']))
    expect(same.question).toBe('The start failed twice (T3 did not list the new thread in time): try again?')
    const two = decisionFor(failed('internal'), pres('Retried once, stuck again (Start failed: the bridge hit a bug; T3 did not answer): retry or drop', ['retry', 'close']))
    expect(two.question).toBe('The start failed twice (an internal launch step failed; T3 did not answer): try again?')
    plain(same)
    plain(two)
    expect(`${same.question} ${two.question}`).not.toMatch(/Retried once|Start failed:|not-listed/)
  })

  it('a `owner:` or `cmd:` tag in a question reads in plain words, singular and plural', () => {
    const d = finishDecision({ question: 'Does each `owner:` item pass, and do `owner:` items and `cmd:` items hold?', why: 'The `test:` item runs. The `## Won’t` bars it and the `## Won’t` keeps the rest.', options: [] } as unknown as Decision, '')
    expect(d.question).toBe('Does each owner sign-off item pass, and do owner sign-off items and automated check items hold?')
    expect(d.why).toBe('The automated check item runs. The scope rules bar it and the scope rules keep the rest.')
  })
})

describe('a WAITING ON OWNER ending splits its step from its reason', () => {
  const RAW = 'WAITING ON OWNER: Run doctor on the hub machine and one other (Claude can reach only the local host)'
  it('puts the step in the question and the reason in the why', () => {
    const d = decisionFor(waitingOn(RAW), pres(RAW, ['reply', 'open']))
    expect(d.question).toBe('Run doctor on the hub machine and one other')
    expect(d.why).toContain('Claude can reach only the local host')
    expect(d.why).not.toContain("last run ended waiting on you for the step its message names")
    expect(d.task).toEqual({ step: 'Run doctor on the hub machine and one other' })
  })

  it('keeps a parenthetical that is not a reason in the question', () => {
    const raw = 'WAITING ON OWNER: Run the migration (see docs/migrate.md for the flags)'
    const d = decisionFor(waitingOn(raw), pres(raw, ['reply', 'open']))
    expect(d.question).toBe('Run the migration (see docs/migrate.md for the flags)')
  })

  it.each([
    ['Restart the hub on the second machine (Claude does not own that service)', 'Restart the hub on the second machine'],
    ['Issue the dev probe invite (only you can mint it)', 'Issue the dev probe invite'],
    ['Grant the thread a new launch window (Claude cannot grant one)', 'Grant the thread a new launch window'],
    ['Copy the value into the vault (Claude has no access to the vault)', 'Copy the value into the vault'],
  ])('%s becomes a task card with a Done option', (step, question) => {
    const raw = `WAITING ON OWNER: ${step}`
    const d = decisionFor(waitingOn(raw), pres(raw, ['reply', 'open']))
    expect(d.question).toBe(question)
    expect(d.task).toEqual({ step: question })
    expect(d.options.map((o) => o.label)).toContain(DONE_LABEL)
  })
})

describe('a frame reads in the second person', () => {
  it('the marker reason and a held PR waiting for the owner say "you"', () => {
    const state = { kind: 'busy', work: { kind: 'ended', thread, ending: { kind: 'waiting-on', wait: { kind: OWNER_WAIT }, text: 'WAITING ON OWNER: x' }, draining: false }, facts: { kind: 'held', why: { code: 'marker', text: 'Waiting for the vendor' } } } as unknown as RowState
    const d = decisionFor(state, pres('WAITING ON OWNER: Press the vendor button', ['reply']))
    expect(d.why).toContain('The thread stopped until you do this step.')
    expect(cardLintProblems(d)).toEqual([])
  })

  it('a mergeable PR says the merge is your step', () => {
    const d = decisionFor(idle({ kind: 'mergeable' }), pres('Ready to merge', ['merge', 'open-pr'], 'merge'), { pr: { number: 4, headSha: 'abc1234', checks: 'success', files: [], holdPaths: [] } as never })
    expect(d.why).toContain('your step')
    expect(cardLintProblems(d)).toEqual([])
  })
})

describe('a parked bullet keeps its options', () => {
  const body = [
    '## Parked',
    '',
    '- Owner-only: spend',
    '  Should the cyclic solves run on AWS?',
    '  Options: (a) run them on AWS; (b) run them locally.',
    "  Claude's default: (b), because the local box is idle.",
    '- Context: nothing to decide here',
  ].join('\n')

  it('returns the whole multi-line bullet when it lists lettered options, and the plain text otherwise', () => {
    const questions = parkedQuestions({ body, comments: [] })!
    expect(questions[0]).toContain('Options: (a) run them on AWS; (b) run them locally.')
    expect(questions[1]).toBe('Context: nothing to decide here')
  })

  it('parses a multi-paragraph production-data question with a fenced SQL block, Claude default, and "Question for ...: A, or B?" fork', () => {
    const sqlBody = [
      '## Parked',
      '',
      "- Owner-only: production data. The second Done-when item needs a read-only query on the production database, and the story's `## Won't` reserves production queries for Alex Rivera. Claude's default: Alex runs it after PR https://github.com/acme/widgets/pull/3651 merges, and it does not gate the PR, because the fix tolerates the value on read. Starting query (read-only):",
      '',
      '  ```sql',
      '  SELECT count(*) AS rejected_snapshots FROM savestate_versions;',
      '  ```',
      '',
      '  Question for Alex: run this (or a fuller count) after the merge, or drop the owner item now?',
    ].join('\n')
    const [q] = parkedQuestions({ body: sqlBody, comments: [] })!
    const state: RowState = {
      kind: 'busy',
      work: { kind: 'ended', thread, ending: { kind: 'question', text: q!, parked: true }, draining: false },
      facts: { kind: 'needs-owner', need: 'answer', detail: q! },
    } as unknown as RowState
    const d = decisionFor(state, pres('Parked question', ['reply', 'settle']), {
      title: 'fix(api): backfilled design 500',
      progress: { doneWhen: [], prs: [{ number: 3651, state: 'open' }] },
      draft: { storyTitle: 'fix(api)', storyOutcome: 'Fixes 500 on GET /api/designs/.' },
    } as never)
    expect(d.question).toBe('Run this (or a fuller count) after the merge, or drop your item now?')
    expect(d.questions?.[0]?.options.map((o) => o.label)).toEqual([
      'Run this (or a fuller count) after the merge (Recommended)',
      'Drop your item now',
    ])
    expect(d.lastMessage?.commands).toEqual(['SELECT count(*) AS rejected_snapshots FROM savestate_versions;'])
    expect(JSON.stringify(d.recommendationRead?.insight ?? {})).not.toContain('No PR yet')
    expect(cardLintProblems(d)).toEqual([])
  })

  it('preserves thousand-separator commas in option labels and handles inline "(b) Claude\'s recommendation:"', () => {
    const text = "**The 361 kW baseline does not fit this recipe's mesh limit.** Options: (a) keep 72 h and 1,150 USD as the story says; (b) Claude's recommendation: mesh limit 120 h and spend limit 1,500 USD (most_usd 1,454). Default if unanswered: (a), as built."
    const state: RowState = {
      kind: 'busy',
      work: { kind: 'ended', thread, ending: { kind: 'question', text, parked: true }, draining: false },
      facts: { kind: 'needs-owner', need: 'answer', detail: text },
    } as unknown as RowState
    const d = decisionFor(state, pres('Parked question', ['reply', 'settle']))
    expect(d.questions?.[0]?.options.map((o) => o.label)).toEqual([
      'mesh limit 120 h and spend limit 1,500 USD (Recommended)',
      'keep 72 h and 1,150 USD as the story says',
    ])
    expect(cardLintProblems(d)).toEqual([])
  })

  it('rewrites negated hold globs and 40-char SHAs into clean reader prose', () => {
    const held = decisionFor(idle({ kind: 'needs-review', holds: ['touches infra/[!t]*'] }), pres('Needs review', ['merge', 'review', 'close-pr'], 'merge'))
    expect(held.question).toContain('infra/* (except t*)')
    expect(cardLintProblems(held)).toEqual([])
    const sha40 = '2f30ff143a79cc1d0d579f3e50a05e210a0d5194'
    const looksDone = decisionFor(idle({ kind: 'needs-owner', need: 'answer', detail: `Story #477 looks done: close it? Options: (a) Close the story; (b) Leave it open. A dry run at commit ${sha40} passed.` }), pres('Needs answer', ['answer', 'close']))
    expect(JSON.stringify(looksDone)).not.toContain(sha40)
    expect(JSON.stringify(looksDone)).toContain('2f30ff1')
    expect(cardLintProblems(looksDone)).toEqual([])
  })
})
