// James, 2026-11-12: the card turns a brief's Options prose into questions. Three layouts reach the queue: a dash list, numbered questions, and quoted labels.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { isPick, questionsOf } from '../../../src/core/brief-options.js'
import { headlineOf } from '../../../src/page/needs-helpers.js'

// docketship#3251: the page holds no copy of the parser; src/core/brief-options.ts is the one.
describe('the needs page parser', () => {
  const page = readFileSync(new URL('../../../src/page/v2/needs-v2.tsx', import.meta.url), 'utf8')
  it('is imported from src/core/brief-options and not defined in src/page/v2/needs-v2.tsx', () => {
    // reqts/card-contract.md: the page reads the brief's questions through `cardQuestions` (src/core/card-contract.ts), which calls `questionsOf`.
    expect(page).toMatch(/import \{[^}]*\bcardQuestions\b[^}]*\} from '\.\.\/\.\.\/core\/card-contract\.js'/)
    expect(page).not.toMatch(/(?:const|function)\s+(?:questionsOf|rawQuestionsOf|choicesIn|splitLabel|topLevelChoices|labelColon)\b/)
  })
})

describe('questionsOf', () => {
  it('reads a dash list as one question', () => {
    const q = questionsOf('- Ready, mark reviewed: James presses Merge. - Needs a fix: Claude names the fix. - Blocked: the PR waits.')
    expect(q).toHaveLength(1)
    expect(q[0]?.header).toBeNull()
    expect(q[0]?.choices.map((c) => c.label)).toEqual(['Ready, mark reviewed', 'Needs a fix', 'Blocked'])
  })

  it('reads numbered questions as one group each, with every labelled choice', () => {
    const text = '1. Dev database detach. Approve: Claude lists logical slots and runs `pulumi up --stack dev`. Decline: the delete stays in every drift report and the story waits. 2. Merge order. Approve #1424 first: story 1371 merges it. Decline: this story stays blocked, because the Done-when cannot pass before #1424. 3. Refresh entries. Confirm the guess: the 185 entries stay out of `drift-ignore.json`. Override: James comments to ignore each URN with property `*`.'
    const q = questionsOf(text)
    expect(q.map((x) => x.header)).toEqual(['Dev database detach', 'Merge order', 'Refresh entries'])
    expect(q.map((x) => x.choices.map((c) => c.label))).toEqual([['Approve', 'Decline'], ['Approve #1424 first', 'Decline'], ['Confirm the guess', 'Override']])
    expect(q[1]?.choices[1]?.outcome).toBe('This story stays blocked, because the Done-when cannot pass before #1424.')
  })

  it('turns a "(Recommended)" marker into the choice\'s flag and drops it from the text', () => {
    const q = questionsOf('- Approve (Recommended): the thread merges. - Decline: nothing changes.')
    expect(q[0]?.choices).toEqual([{ label: 'Approve', outcome: 'The thread merges.', recommended: true }, { label: 'Decline', outcome: 'Nothing changes.' }])
  })

  it('reads one "X, or Y" sentence as two choices and never splits a label at a colon inside a code span', () => {
    const q = questionsOf('close the epic now (accepts the `James:` item without a live example), or wait for the next displayed-data story and close then.')
    expect(q).toHaveLength(1)
    expect(q[0]?.choices.map((c) => c.label)).toEqual(['Close the epic now (accepts the `James:` item without a live example)', 'Wait for the next displayed-data story and close then'])
  })

  it('reads "A (…); B; or C" as three choices, keeping semicolons inside parentheses and code', () => {
    const q = questionsOf('apply everything (Claude or James runs `pulumi up --stack prod`, then Claude runs the monitor); split the policy (the `a; b` part waits); or close it.')
    expect(q[0]?.choices.map((c) => c.label)).toEqual(['Apply everything (Claude or James runs `pulumi up --stack prod`, then Claude runs the monitor)', 'Split the policy (the `a; b` part waits)', 'Close it'])
  })

  it('splits a dash choice at the first colon outside a code span', () => {
    const q = questionsOf('- Run `docketship fix-clear`: the row clears. - Leave it: nothing changes.')
    expect(q[0]?.choices).toEqual([{ label: 'Run `docketship fix-clear`', outcome: 'The row clears.' }, { label: 'Leave it', outcome: 'Nothing changes.' }])
  })

  it('reads quoted labels as one question', () => {
    const q = questionsOf('"Phone stays signed in": James closes #3197 and nothing else follows. "Phone still asks for the secret": James comments on #3197 with what he saw.')
    expect(q).toHaveLength(1)
    expect(q[0]?.choices.map((c) => c.label)).toEqual(['Phone stays signed in', 'Phone still asks for the secret'])
  })
})

describe('headlineOf', () => {
  const parked = "Merge PR #1701 (https://github.com/Example-Org/example-app/pull/1701, head 13a532ae). The per-PR verdict is `Merge: held (hold: login)`, so only James's Merge button approves it. CI on 13a532ae shows `hygiene` SUCCESS."
  it('leads with the brief\'s first What sentence over the thread\'s parked paragraph, without links or code ticks', () => {
    expect(headlineOf(parked, 'The parked question asks James to merge PR #1701, which already merged. The choice left is whether #1684 closes now.')).toBe('The parked question asks James to merge PR #1701, which already merged.')
  })
  it('falls back to the question\'s first sentence when the brief\'s What sentence is over 140 characters', () => {
    expect(headlineOf('Close #1684 now?', `The story ${'has a long clause '.repeat(10)}here.`)).toBe('Close #1684 now?')
  })

  it('uses the question\'s first sentence, links dropped, when no brief exists', () => {
    expect(headlineOf(parked)).toBe('Merge PR #1701.')
  })
  it('cuts a first sentence over 140 characters at a word and marks the cut', () => {
    const long = `${'word '.repeat(40)}end.`
    const h = headlineOf(long)
    expect(h.length).toBeLessThanOrEqual(141)
    expect(h.endsWith('…')).toBe(true)
  })
})

// docketship#3447: a pick matches whole words, and a colon inside a code span starts no choice.
describe('isPick', () => {
  it('with lead "Merge", only the Merge label is a pick', () => {
    expect(isPick('Merge button in the picker', 'Merge')).toBe(true)
    expect(isPick('Gap in the third Done-when item: the post-merge check cannot tell runs apart', 'Merge')).toBe(false)
    expect(isPick('A post-merge check', 'Merge')).toBe(false)
  })
  it('still matches a label that holds the lead clause or sits inside it', () => {
    expect(isPick('Ready, mark reviewed', 'Mark reviewed')).toBe(true)
    expect(isPick('Mark reviewed', 'Ready, mark reviewed')).toBe(true)
    expect(isPick('Hold', 'Merge')).toBe(false)
  })
})

describe('questionsOf code spans', () => {
  it('starts no choice at a colon inside a code span', () => {
    const q = questionsOf('Approve: the PR merges. Decline: nothing changes. All 3 runs report `branch: develop` after the merge.')
    expect(q[0]?.choices.map((c) => c.label)).toEqual(['Approve', 'Decline'])
    expect(q[0]?.choices[1]?.outcome).toBe('Nothing changes. All 3 runs report `branch: develop` after the merge.')
  })
})

describe('headlineOf leads and questions (docketship#3792)', () => {
  it('shows the question sentence when the question ends in a ? sentence after a statement', () => {
    expect(headlineOf('Fix ran 3 times, and example-review still fails. Run a Fix by hand, or close the PR?')).toBe('Run a Fix by hand, or close the PR?')
  })
  it('keeps the first sentence when the question has no ? sentence', () => {
    expect(headlineOf('Merge PR #5. CI is green.')).toBe('Merge PR #5.')
  })
  it('drops a leading (Answered ...) note', () => {
    expect(headlineOf('(Answered 2026-10-19, then superseded.) Should #5 close now?')).toBe('Should #5 close now?')
  })
})
