// docketship#207: card lint. `secondPersonText` and `secondPersonDecision` write the reader as "you"; `cardLintProblems` finds the jargon, third person, repeats and raw artifacts that reach a needs-you card.
import { describe, expect, it } from 'vitest'
import { cardLintProblems, secondPersonDecision, secondPersonText } from '../../../src/core/card-lint.js'
import { secondPerson } from '../../../src/core/card-reason.js'
import type { Decision } from '../../../src/core/model.js'

const NAMES = ['Alex Rivera']
const base: Decision = {
  question: 'Merge the PR now?',
  why: 'The PR touches a held path.',
  options: [{ op: 'merge', label: 'Merge', outcome: 'the PR merges' }],
}
const with_ = (over: Partial<Decision>): Decision => ({ ...base, ...over })

// docketship#235: a Run step's where, when, changes, paste-back and numbered steps are card text too; its commands are code and stay.
describe('secondPersonDecision: an owner run (docketship#235)', () => {
  it('writes the owner as you in each prose field of the run, and leaves the commands alone', () => {
    const ownerRun = { commands: ['export PROFILE=live && pnpm sync', '# the owner pastes the totals'], steps: ['The owner opens the billing page.', 'Alex Rivera copies the total.'], where: "the owner's machine", when: 'after #3 merges, the owner runs it', changes: "the owner's live profile", pasteBack: 'the totals, which Alex Rivera pastes here' }
    const d = secondPersonDecision(with_({ ownerRun }), NAMES)
    expect(d.ownerRun).toEqual({
      commands: ownerRun.commands,
      steps: ['You open the billing page.', 'You copy the total.'],
      where: 'your machine',
      when: 'after #3 merges, you run it',
      changes: 'your live profile',
      pasteBack: 'the totals, which you paste here',
    })
  })
  it('keeps a null field null and leaves an absent steps list absent', () => {
    const d = secondPersonDecision(with_({ ownerRun: { commands: ['pnpm sync'], where: null, when: null, changes: null, pasteBack: null } }), NAMES)
    expect(d.ownerRun).toEqual({ commands: ['pnpm sync'], where: null, when: null, changes: null, pasteBack: null })
  })
})

describe('cardLintProblems: a backticked Done-when tag is jargon (docketship#235)', () => {
  it.each(['`cmd:`', '`test:`', '`journey:`'])('flags %s in the why', (tag) => {
    expect(cardLintProblems(with_({ why: `Each ${tag} item runs on its own.` })).join()).toMatch(/jargon/)
  })
  it('does not flag an unbackticked cmd: in a command summary', () => {
    expect(cardLintProblems(with_({ why: 'Done-when has 3 checks automation can run (cmd: pnpm test) and no owner step.' }))).toEqual([])
  })
})

describe('secondPersonText', () => {
  it.each([
    ["Waiting on the owner's answer.", 'Waiting on your answer.'],
    ['The owner already approved the merge.', 'You already approved the merge.'],
    ['The owner has to run the script.', 'You have to run the script.'],
    ['Ask the owner before merging.', 'Ask you before merging.'],
    ['Pick a branch for the owner.', 'Pick a branch for you.'],
  ])('writes the generic owner as you: %s', (input, expected) => {
    expect(secondPersonText(input, [])).toBe(expected)
  })

  it.each([
    ["Alex Rivera's call", 'Your call'],
    ['Waiting on Alex Rivera to answer.', 'Waiting on you to answer.'],
    ['This is for Alex.', 'This is for you.'],
    ["Alex's call", 'Your call'],
    ['Alex runs the script.', 'You run the script.'],
    ['Alex opens the PR.', 'You open the PR.'],
    ['Alex posts the comment.', 'You post the comment.'],
    ['Alex confirms the check.', 'You confirm the check.'],
    ['Alex approves the spec.', 'You approve the spec.'],
    ['Alex compares the two builds.', 'You compare the two builds.'],
    ['Alex creates the branch.', 'You create the branch.'],
    ['Alex copies the file.', 'You copy the file.'],
    ['Alex pastes the output.', 'You paste the output.'],
    ['Can Alex run it?', 'Can you run it?'],
    ['Does Alex want it?', 'Do you want it?'],
    ['Is Alex done?', 'Are you done?'],
    ['Will Alex Rivera merge it?', 'Will you merge it?'],
  ])('writes a named owner as you: %s', (input, expected) => {
    expect(secondPersonText(input, NAMES)).toBe(expected)
  })

  it('matches the first word of a name only when it has three characters', () => {
    expect(secondPersonText('Al runs the script.', ['Al Smith'])).toBe('Al runs the script.')
    expect(secondPersonText('Al Smith runs the script.', ['Al Smith'])).toBe('You run the script.')
  })

  it('reads the installed owner when no names are passed, and leaves the default owner name alone of a bare word', () => {
    // The default owner is "the owner", so the generic rule runs and nothing else changes.
    expect(secondPersonText('The owner decides. Alex stays.')).toBe('You decide. Alex stays.')
  })

  it('leaves text with no owner in it as it was', () => {
    expect(secondPersonText('CI is green at the head.', NAMES)).toBe('CI is green at the head.')
  })
})

describe('secondPersonDecision', () => {
  const full = with_({
    question: 'Can the owner merge the PR?',
    why: "It is the owner's call.",
    recommendation: 'Merge. The owner approved it.',
    threadAsk: 'Should the owner merge?',
    after: 'The owner sees the merge.',
    changes: "The owner's two files change.",
    options: [{ op: 'merge', label: 'Merge for the owner', outcome: "the owner's PR merges", text: 'Tell the owner it merged' }],
    questions: [{ question: 'Does the owner want it?', header: 'Q', multiSelect: false, options: [{ label: 'Yes, for the owner', description: "the owner's pick" }] }],
    brief: { what: 'The owner decides.', why: "The owner's hold.", evidence: 'The owner saw the evidence.', recommendation: 'Merge. The owner agreed.', options: '- Merge: the owner merges.' },
  })
  const out = secondPersonDecision(full, [])

  it('writes every reader-facing text field as you', () => {
    expect(out.question).toBe('Can you merge the PR?')
    expect(out.why).toBe('It is your call.')
    expect(out.recommendation).toBe('Merge. You approved it.')
    expect(out.threadAsk).toBe('Should you merge?')
    expect(out.after).toBe('You see the merge.')
    expect(out.changes).toBe('Your two files change.')
    expect(out.options[0]!.label).toBe('Merge for you')
    expect(out.options[0]!.outcome).toBe('your PR merges')
    expect(out.questions![0]!.question).toBe('Do you want it?')
    expect(out.questions![0]!.options[0]).toEqual({ label: 'Yes, for you', description: 'your pick' })
    expect(out.brief).toEqual({ what: 'You decide.', why: 'Your hold.', evidence: 'You saw the evidence.', recommendation: 'Merge. You agreed.', options: '- Merge: you merge.' })
  })

  it('keeps the text an option sends, because it keys a marker or is a thread instruction', () => {
    expect(out.options[0]!.text).toBe('Tell the owner it merged')
  })

  it('does not mutate the decision it was given', () => {
    expect(full.question).toBe('Can the owner merge the PR?')
    expect(full.options[0]!.label).toBe('Merge for the owner')
  })

  it('returns the same decision when nothing names the owner', () => {
    expect(secondPersonDecision(base, NAMES)).toEqual(base)
  })
})

describe('cardLintProblems', () => {
  it('passes a clean card', () => expect(cardLintProblems(base)).toEqual([]))

  it.each([
    'owner: confirm the walkthrough',
    'The story needs-decision label is set.',
    'See ## Parked in the issue.',
    "See ## Won't in the issue.",
    'See ## For the owner in the issue.',
    'The merge_hold filter flags it.',
    'It is [!t] marked.',
    'The row is not-listed.',
    'Sorry, the bridge hit a bug.',
    'No rule routes that pair to a thread.',
  ])('flags the jargon in %s (R3)', (why) => {
    expect(cardLintProblems(with_({ why })).join()).toMatch(/jargon/)
  })

  it('looks for jargon in the recommendation, changes, after and option text too (R3)', () => {
    expect(cardLintProblems(with_({ recommendation: 'Merge. The merge_hold clears.' })).join()).toMatch(/jargon/)
    expect(cardLintProblems(with_({ changes: 'Two ## Parked lines.' })).join()).toMatch(/jargon/)
    expect(cardLintProblems(with_({ after: 'needs-decision clears.' })).join()).toMatch(/jargon/)
    expect(cardLintProblems(with_({ options: [{ op: 'merge', label: 'Merge [!t]', outcome: 'x' }] })).join()).toMatch(/jargon/)
    expect(cardLintProblems(with_({ options: [{ op: 'merge', label: 'Merge', outcome: 'merge_hold' }] })).join()).toMatch(/jargon/)
  })

  it('(#220) lints the hold reasons and the approved-card fields a card shows', () => {
    const holds = [{ rule: 'x', reason: 'The repo lists it under merge_hold.hold_paths and waits for the owner.' }]
    const problems = cardLintProblems(with_({ facts: { holds } as Decision['facts'] })).join()
    expect(problems).toMatch(/jargon/)
    expect(problems).toMatch(/third person/)
    const approved = { head: 'DECIDE', meta: 'm', tone: 'ask', chips: [], steps: ['Read ## Parked first.'], recommendation: "Merge. The owner's call.", options: [{ label: 'Hold for the owner' }] } as Decision['approved']
    const approvedProblems = cardLintProblems(with_({ approved })).join()
    expect(approvedProblems).toMatch(/jargon in the card text: ## Parked/)
    expect(approvedProblems).toMatch(/third person/)
  })

  it('(#220) agrees a coordinated verb after "you"', () => {
    expect(secondPersonText('The owner opens the inbox on a phone and confirms that five cards read well.', [])).toBe('You open the inbox on a phone and confirm that five cards read well.')
  })

  it('flags "the owner" and "owner\'s" in any case (R6)', () => {
    expect(cardLintProblems(with_({ question: 'Can the owner merge?' })).join()).toMatch(/third person/)
    expect(cardLintProblems(with_({ why: "It is The Owner's call." })).join()).toMatch(/third person/)
    expect(cardLintProblems(with_({ after: "Owner's repo changes." })).join()).toMatch(/third person/)
  })

  it('flags a supplied owner name, full or first word (R6)', () => {
    expect(cardLintProblems(with_({ question: 'Can Alex Rivera merge?' }), { ownerNames: NAMES }).join()).toMatch(/third person/)
    expect(cardLintProblems(with_({ why: 'Waiting on Alex.' }), { ownerNames: NAMES }).join()).toMatch(/third person/)
    expect(cardLintProblems(with_({ why: 'Waiting on Alex.' }))).toEqual([])
  })

  it('flags a threadAsk that repeats the question in another case, while allowing the exact-match docketship#25 sentinel (R7)', () => {
    expect(cardLintProblems(with_({ question: 'Merge the PR now?', threadAsk: 'merge the pr now?' })).join()).toMatch(/repeats/)
    expect(cardLintProblems(with_({ question: 'Merge the PR now?', threadAsk: 'Merge the PR now?' }))).toEqual([])
    expect(cardLintProblems(with_({ question: 'Merge the PR now?', why: 'merge the pr now?' })).join()).toMatch(/why repeats/)
    expect(cardLintProblems(with_({ question: 'Merge the PR now?', recommendation: 'Merge the PR now?' })).join()).toMatch(/recommendation repeats/)
    expect(cardLintProblems(with_({ threadAsk: 'Is the PR ready?' }))).toEqual([])
  })

  it('flags a threadAsk on a card whose row has no thread (R7)', () => {
    expect(cardLintProblems(with_({ threadAsk: 'Is the PR ready?' }), { hasThread: false }).join()).toMatch(/no thread/)
    expect(cardLintProblems(with_({ threadAsk: 'Is the PR ready?' }), { hasThread: true })).toEqual([])
    expect(cardLintProblems(base, { hasThread: false })).toEqual([])
  })

  it('flags a raw machine artifact (R10)', () => {
    expect(cardLintProblems(with_({ why: '🤖 docketship opened this.' })).join()).toMatch(/machine artifact/)
    expect(cardLintProblems(with_({ why: '---\nid: x\n---\nBody' })).join()).toMatch(/machine artifact/)
    expect(cardLintProblems(with_({ why: 'yaml id: abc' })).join()).toMatch(/machine artifact/)
    expect(cardLintProblems(with_({ why: `Head ${'a'.repeat(40)} is green.` })).join()).toMatch(/machine artifact/)
    expect(cardLintProblems(with_({ why: 'Its need is "approve" and its facts read "ci green".' })).join()).toMatch(/machine artifact/)
    expect(cardLintProblems(with_({ why: 'Head aaaaaaa is green.' }))).toEqual([])
  })
})

// docketship#278: an After this that names an option and no outcome is a card defect.
describe('cardLintProblems: an After this with no outcome after the colon (docketship#278)', () => {
  it.each(['After Leave the story open: .', 'After Leave the story open:', 'After Wait: !', 'After Wait: ?'])('flags %j', (after) => {
    expect(cardLintProblems(with_({ after }))).toContain('After this names no outcome after the colon')
  })
  it('passes an After this with an outcome, and one with no colon', () => {
    expect(cardLintProblems(with_({ after: 'After Merge: the PR merges.' }))).toEqual([])
    expect(cardLintProblems(with_({ after: 'The PR merges and closes #8.' }))).toEqual([])
    expect(cardLintProblems(base)).toEqual([])
  })
})

// docketship#292: a question the card builds from a step that ended in a period or a bang reads `step.?`.
describe('cardLintProblems: a question that ends in double punctuation (docketship#292)', () => {
  it.each(['Run the command.?', 'Run the command!?', 'Run the command: ?', 'Run the command; ?'])('flags %j', (question) => {
    expect(cardLintProblems(with_({ question }))).toContain('question ends with double punctuation')
  })
  it.each(['Run the command?', 'Confirm predictor.py?', 'Run the command, then accept epic #20?'])('passes %j', (question) => {
    expect(cardLintProblems(with_({ question }))).not.toContain('question ends with double punctuation')
  })
})

// docketship#292: a greeting that opens a sentence or follows a colon (`Dana, a read-only path ...`) is dropped, not rewritten to `You, a read-only path ...`.
describe('a vocative greeting to the owner (docketship#292)', () => {
  const owner = { login: 'danaokafor', name: 'Dana Okafor' }
  it.each([
    ['Dana, a read-only path does not exist.', 'A read-only path does not exist.'],
    ['Question: Dana, how should Claude reach the db?', 'Question: how should Claude reach the db?'],
    ['Question: Dana, Claude found another route.', 'Question: Claude found another route.'],
    ['Checks passed. Dana Okafor, should Claude merge now?', 'Checks passed. Should Claude merge now?'],
    ['Checks passed.\nDana, should Claude merge now?', 'Checks passed.\nShould Claude merge now?'],
    ['Dana,\ta read-only path does not exist.', 'A read-only path does not exist.'],
  ])('drops the greeting: %j', (input, expected) => {
    expect(secondPersonText(input, [owner.name])).toBe(expected)
    expect(secondPerson(input, owner)).toBe(expected)
  })

  it('drops an @login greeting', () => {
    expect(secondPerson('@danaokafor, Claude found another route.', owner)).toBe('Claude found another route.')
  })

  it.each([
    ['Dana, who owns the repo, approves it.', 'You, who owns the repo, approves it.'],
    ['Dana, Sam, and Alex review the diff.', 'You, Sam, and Alex review the diff.'],
    ['Dana, Sam, or Alex review the diff.', 'You, Sam, or Alex review the diff.'],
    ['Tell Dana, then merge.', 'Tell you, then merge.'],
  ])('keeps a subject or an object as you: %j', (input, expected) => {
    expect(secondPerson(input, owner)).toBe(expected)
  })

  it('keeps "the owner" as a subject, never a greeting', () => {
    expect(secondPerson('The owner, a read-only path does not exist.', owner)).toBe('You, a read-only path does not exist.')
  })
})

// docketship#419: "the owner note" is a possessive; the rewrite wrote "you note".
describe('secondPersonText: "the owner" before a note (docketship#419)', () => {
  it.each([
    ['Read the owner note on the issue.', 'Read your note on the issue.'],
    ['The owner notes are in the thread.', 'Your notes are in the thread.'],
    ['Per the owner note, hold the merge.', 'Per your note, hold the merge.'],
  ])('writes %j as %j', (input, expected) => {
    expect(secondPersonText(input)).toBe(expected)
  })
})
