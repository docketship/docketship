// docketship#210 (story 4): the parsers behind a needs-you card keep what a thread wrote across lines, and stop reading text that is not the thread's.
// A multi-line `Owner-only` bullet keeps its question and options; a `Claude recommends:` heading takes the paragraph under it; a trailing recommendation line ends the last option;
// a bot attribution header or YAML frontmatter is not "What it changes"; an approved card does not outlive the state it described.
import { describe, expect, it } from 'vitest'
import { parkedBullets } from '../../../src/core/parked-bullets.js'
import { parseParkedQuestion } from '../../../src/core/parked-options.js'
import { claudeRecommendsLine, writtenRecommendation } from '../../../src/core/recommendation-line.js'
import { insightReadOf } from '../../../src/core/card-insight.js'
import { withApprovedCards, type ApprovedCard } from '../../../src/core/approved-cards.js'
import { reportsPassedVerification } from '../../../src/core/epic-verified.js'
import { verifyMessage } from '../../../src/templates/briefs.js'
import { issueOption } from '../../helpers/start-fixtures.js'
import type { Presentation, RowState } from '../../../src/core/model.js'

const OPTION = [{ label: 'Merge', outcome: 'merge the PR' }]

describe('parkedBullets: a multi-line bullet', () => {
  const body = [
    '## Parked',
    '',
    '- Owner-only: spend',
    '  Pay for the second seat on the example-bank account?',
    '  Options: (a) pay now; (b) wait a month.',
    '  Claude recommends: wait a month. The first seat has 3 unused weeks.',
    '- Plain question?',
    '  - Answer: yes.',
    '',
    '## Guesses',
  ].join('\n')

  it('asks the line under a class tag, and keeps the question, options and recommendation of the bullet in its detail', () => {
    const [first] = parkedBullets(body)!
    expect(first!.text).toBe('Pay for the second seat on the example-bank account?')
    expect(first!.detail).toBe('Pay for the second seat on the example-bank account? Options: (a) pay now; (b) wait a month. Claude recommends: wait a month. The first seat has 3 unused weeks.')
    expect(first!.answered).toBe(false)
  })

  it('hands parseParkedQuestion the question and both options', () => {
    const parsed = parseParkedQuestion(parkedBullets(body)![0]!.detail!)
    expect(parsed?.question).toBe('Pay for the second seat on the example-bank account?')
    expect(parsed?.options.map((o) => o.label)).toEqual(['pay now', 'wait a month'])
  })

  it('keeps an untagged bullet’s indented lines and still reads its Answer child', () => {
    const bullets = parkedBullets('## Parked\n- Which flag stays?\n  Options: (a) old; (b) new\n  - Answer: new')!
    expect(bullets).toEqual([{ text: 'Which flag stays?', detail: 'Which flag stays? Options: (a) old; (b) new', answered: true }])
  })

  it('stops a bullet at the next top-level bullet, and skips hidden markers and unindented lines', () => {
    const bullets = parkedBullets('## Parked\n- First?\n  <!-- docketship:park abc -->\n```bash\ncd ~\n```\n- Second?\n  more of second')!
    expect(bullets.map((b) => b.detail ?? b.text)).toEqual(['First?', 'Second? more of second'])
  })

  it('keeps the old single-nested-bullet form: the first nested bullet of a tagged bullet is the question', () => {
    expect(parkedBullets('## Parked\n- Owner-only: spend\n  - Pay for the second seat?')).toEqual([{ text: 'Pay for the second seat?', answered: false }])
    expect(parkedBullets('## Parked\n- Owner-only: spend')).toEqual([{ text: 'Owner-only: spend', answered: false }])
  })
})

describe('writtenRecommendation: a heading with its paragraph on the next line', () => {
  it('reads the paragraph under `Claude recommends:`', () => {
    const body = 'What changes: the label.\n\nClaude recommends:\nApprove it. The change touches one file.\n\nDone when:\n1. x'
    expect(claudeRecommendsLine(body)).toBe('Approve it. The change touches one file.')
    expect(writtenRecommendation(body)).toBe('Approve it. The change touches one file.')
  })
  it('reads the paragraph after a blank line, and still reads the same-line form', () => {
    expect(claudeRecommendsLine('Claude recommends:\n\nApprove it. One file.')).toBe('Approve it. One file.')
    expect(claudeRecommendsLine('Claude recommends: Approve it. One file.')).toBe('Approve it. One file.')
  })
  it('is null for a heading with nothing under it', () => {
    expect(claudeRecommendsLine('Claude recommends:')).toBeNull()
    expect(claudeRecommendsLine('Claude recommends:\n')).toBeNull()
  })
  it('does not take a following section heading as the recommendation', () => {
    expect(claudeRecommendsLine('Claude recommends:\nDone when:\n1. x')).toBeNull()
  })
})

describe('writtenRecommendation: a quoted report of an edit is no recommendation (docketship#235)', () => {
  it.each([
    'The open questions bullet now reads "Claude recommends option A, because it is cheaper."',
    'The sentence reads: "Claude recommends you run both commands first."',
    '- **What changed:** the open questions bullet now reads \u201cClaude recommends A, because it is cheaper.\u201d',
    "It says 'Claude recommends A.'",
  ])('returns null for %s', (text) => {
    expect(writtenRecommendation(text)).toBeNull()
  })
  it.each([
    ['Claude recommends waiting a week. The window is closed.', 'Claude recommends waiting a week.'],
    ['Done. Claude recommends the second option.', 'Claude recommends the second option.'],
    ['- Claude recommends merging now.', 'Claude recommends merging now.'],
    ['The build is red.\nClaude recommends a rerun.', 'Claude recommends a rerun.'],
  ])('still reads a sentence that opens with it: %s', (text, want) => {
    expect(writtenRecommendation(text)).toBe(want)
  })
})

describe('parseParkedQuestion: a trailing recommendation line ends the last option', () => {
  const ask = (tail: string): string => `Which flag stays? Options: (a) keep the old flag; (b) switch to the new flag. ${tail}`
  it.each([
    ['Claude recommends (b): the new flag has no known bug.', /new flag has no known bug/],
    ['Claude’s recommendation: (b) because the new flag has no known bug.', /new flag has no known bug/],
    ['Recommendation: (b), the new flag has no known bug.', /new flag has no known bug/],
    ['Default: (b), the new flag has no known bug.', /new flag has no known bug/],
  ])('cuts %s off option (b)', (tail, reason) => {
    const parsed = parseParkedQuestion(ask(tail))!
    expect(parsed.options.map((o) => o.text)).toEqual(['keep the old flag', 'switch to the new flag'])
    expect(`${parsed.stated ?? ''} ${parsed.reason ?? ''}`).toMatch(reason)
  })
  it('keeps an explicit `Claude’s default: (b), because` reason as before', () => {
    const parsed = parseParkedQuestion('Which flag stays? Options: (a) old; (b) new. Claude’s default: (b), because it has no known bug.')!
    expect(parsed.recommended).toBe('b')
    expect(parsed.reason).toBe('it has no known bug')
  })
})

describe('insightReadOf: bot headers and frontmatter are not prose', () => {
  it('drops a leading docketship attribution header, and reads the sentence under it', () => {
    const r = insightReadOf({ options: OPTION, prBody: '🤖 docketship · Sonnet 5.5\n\nOpens the release PR with a token.' })!
    expect(r.changes).toEqual(['Opens the release PR with a token.'])
  })
  it('returns null when only the attribution header is left', () => {
    expect(insightReadOf({ options: OPTION, prBody: '🤖 docketship · Sonnet 5.5' })).toBeNull()
    expect(insightReadOf({ options: OPTION, storyOutcome: '🤖 docketship · Sonnet 5.5\n' })).toBeNull()
  })
  it('drops leading YAML frontmatter', () => {
    const r = insightReadOf({ options: OPTION, storyOutcome: '---\nid: "x-1"\nstatus: open\n---\nThe promote job opens the release PR.' })!
    expect(r.changes).toEqual(['The promote job opens the release PR.'])
    expect(insightReadOf({ options: OPTION, thread: '---\nid: "x-1"\n---\n' })).toBeNull()
  })
  it('drops a one-line `yaml id:` block', () => {
    expect(insightReadOf({ options: OPTION, thread: 'yaml id: "x-1" status: open' })).toBeNull()
  })
  it('keeps the story line free of the header too', () => {
    const r = insightReadOf({ options: OPTION, storyTitle: 'Open the PR', storyOutcome: '🤖 docketship · Sonnet 5.5\n\nThe promote job opens the release PR.' })!
    expect(r.story).toBe('Open the PR. The promote job opens the release PR.')
  })
})

describe('insightReadOf: "No PR yet"', () => {
  const inputs = { options: OPTION, storyOutcome: 'The promote job opens the release PR.' }
  it('still says so for a story card with no PR', () => {
    expect(insightReadOf(inputs)!.reason).toContain('No PR yet')
  })
  it('says nothing of the kind for an epic, which has no PR of its own', () => {
    expect(insightReadOf({ ...inputs, epic: true })!.reason).not.toContain('No PR yet')
  })
  it('says nothing of the kind for a story whose PR is linked', () => {
    expect(insightReadOf({ ...inputs, hasPr: true })!.reason).not.toContain('No PR yet')
  })
})

describe('withApprovedCards: a card does not outlive its state', () => {
  const card = (question: string, group: ApprovedCard['group'] = 'red'): ApprovedCard => ({ group, tone: 'red', head: 'RED · PR #7', meta: 'widgets · asked 11-20', question, options: ['Fix'], refs: [{ repo: 'widgets', number: 7, pr: true }] })
  const facts = (why: Array<'checks' | 'conflict'>): RowState => ({ kind: 'idle', t3: 'ok', facts: { kind: 'red', why } as never })
  const row = (state: RowState, section: Presentation['section'] = 'needs-you') => ({
    key: 'pr:acme/widgets#7',
    repo: 'acme/widgets',
    state,
    presentation: { section, label: 'x', actions: [], decision: { question: 'live question', why: 'live why', options: [] } } as unknown as Presentation,
  })
  const asked = (state: RowState, c: ApprovedCard): string | undefined => withApprovedCards([row(state)], [c])[0]!.presentation.decision?.question

  it('lays the card over a red row whose card still matches', () => {
    expect(asked(facts(['conflict']), card('Rebase #7? It has a merge conflict.'))).toBe('Rebase #7? It has a merge conflict.')
  })
  it('keeps the live card when the approved card claims a merge conflict and the row is red on checks only', () => {
    expect(asked(facts(['checks']), card('Rebase #7? It has a merge conflict.'))).toBe('live question')
  })
  it('keeps the live card when the approved card is a "Do:" task and the row is idle with no thread waiting', () => {
    expect(asked({ kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'answer' } as never }, card('Do: Copy the projects over.', 'hand'))).toBe('live question')
  })
  // docketship#284: the 2026-11-24 sheet describes the cards of that day. A row the thread has since asked about, or ended after the sheet, or that carries a brief or run, shows its live card.
  const thread = { threadId: 'dk.abc.1' }
  const busy = (work: object): RowState => ({ kind: 'busy', facts: { kind: 'ready' } as never, work: work as never }) as RowState
  const withDecision = (state: RowState, decision: object) => ({ ...row(state), presentation: { ...row(state).presentation, decision: { question: 'live question', why: 'live why', options: [], ...decision } } as unknown as Presentation })
  const askedBy = (r: ReturnType<typeof withDecision>, c: ApprovedCard) => withApprovedCards([r], [c])[0]!.presentation.decision
  const handCard = card('Do: Copy the projects over.', 'hand')

  it('keeps the live card of an idle row for a by-hand card, whatever its words', () => {
    const idle: RowState = { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'answer' } as never }
    expect(askedBy(withDecision(idle, {}), card('Copy the projects over?', 'hand'))?.question).toBe('live question')
    expect(askedBy(withDecision(idle, {}), card('Copy the projects over?', 'decide'))?.question).toBe('Copy the projects over?')
  })
  it.each([
    ['a brief', { brief: { head: null, parts: {} } }],
    ['a run', { run: { commands: ['make deploy'] } }],
    ['an owner run', { ownerRun: { commands: ['make deploy'], where: null, when: null, changes: null, pasteBack: null } }],
  ])('keeps the live card when the carrier holds %s', (_name, decision) => {
    expect(askedBy(withDecision(facts(['conflict']), decision), card('Rebase #7? It has a merge conflict.'))?.question).toBe('live question')
  })
  it('keeps the live card when a thread is asking on the row', () => {
    expect(askedBy(withDecision(busy({ kind: 'asking', thread, question: 'Which?' }), {}), card('Rebase #7? It has a merge conflict.'))?.question).toBe('live question')
  })
  it('keeps the live card when the thread ended after the 2026-11-24 sheet, and lays the card when it ended before', () => {
    const ended = (endedAt?: string) => busy({ kind: 'ended', thread, draining: false, ending: { kind: 'waiting-on' }, ...(endedAt === undefined ? {} : { endedAt }) })
    expect(askedBy(withDecision(ended('2026-11-25T00:00:00Z'), {}), card('Rebase #7?'))?.question).toBe('live question')
    expect(askedBy(withDecision(ended('2026-12-03T09:00:00Z'), {}), card('Rebase #7?'))?.question).toBe('live question')
    expect(askedBy(withDecision(ended('2026-11-24T23:59:59Z'), {}), card('Rebase #7?'))?.question).toBe('Rebase #7?')
    expect(askedBy(withDecision(ended(), {}), card('Rebase #7?'))?.question).toBe('Rebase #7?')
  })
  it('drops the live task from a card laid over it, so the card shows no second how-to', () => {
    const idleBusy = busy({ kind: 'ended', thread, draining: false, ending: { kind: 'waiting-on' }, endedAt: '2026-11-20T00:00:00Z' })
    const d = askedBy(withDecision(idleBusy, { task: { step: 'Copy the projects' } }), handCard)
    expect(d?.approved).toBeDefined()
    expect(d?.task).toBeUndefined()
  })
  it('leaves a row outside needs-you as it was', () => {
    const served = withApprovedCards([row(facts(['conflict']), 'waiting')], [card('Rebase #7? It has a merge conflict.')])
    expect(served[0]!.presentation.section).toBe('waiting')
  })
  it('keeps working for a row that carries no state at all', () => {
    const { state: _s, ...bare } = row(facts(['checks']))
    expect(withApprovedCards([bare], [card('Rebase #7? It has a merge conflict.')])[0]!.presentation.decision?.question).toBe('Rebase #7? It has a merge conflict.')
  })
})

describe('the epic verify brief’s pass line', () => {
  const text = verifyMessage({ ...issueOption, rung: 'epic', status: 'verify' } as typeof issueOption, [], [], { autostart: true })
  it('reads as a passed verification and carries no third-person owner parenthetical', () => {
    const line = /`(WAITING ON OWNER: epic verification passed[^`]*)`/.exec(text)?.[1]
    expect(line).toBeDefined()
    expect(reportsPassedVerification(line!.replace('WAITING ON OWNER: ', ''))).toBe(true)
    expect(line).not.toContain('docketship closes the epic unless a hold keeps it for')
    expect(line).toContain('accept each remaining owner check')
  })
})
