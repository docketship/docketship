// REGEX-247: the corpus for src/core/legacy-second-person.ts, which scripts/lint-regex-baseline.json allowlists. Third-person text stored before a brief and an AskUserQuestion rejected it at write time reads as "you" with its verb in agreement; second-person text and look-alike words pass through unchanged.
import { describe, expect, it } from 'vitest'
import { legacySecondPerson } from '../../../src/core/legacy-second-person.js'

describe('positive: third-person text stored before the write-time gate reads as you', () => {
  const owner = { login: 'danaokafor', name: 'Dana Okafor' }

  it('replaces the full name, the first name and the login with "you", and fixes the verb after it', () => {
    expect(legacySecondPerson('Dana has not issued the dev probe invite.', owner)).toBe('You have not issued the dev probe invite.')
    expect(legacySecondPerson('The story is parked waiting on Dana Okafor.', owner)).toBe('The story is parked waiting on you.')
    expect(legacySecondPerson('Only Dana can send that request, and @danaokafor is the only reviewer.', owner)).toBe('Only you can send that request, and you are the only reviewer.')
    expect(legacySecondPerson('Dana needs to approve it. Dana applies the label.', owner)).toBe('You need to approve it. You apply the label.')
    expect(legacySecondPerson("The merge waits for Dana's approval.", owner)).toBe('The merge waits for your approval.')
  })

  it('(#220) agrees the verb after "and" with the subject "you"', () => {
    expect(legacySecondPerson('Alex Rivera opens the live inbox on a phone and confirms that five cards read well.', { login: 'alexr', name: 'Alex Rivera' })).toBe('You open the live inbox on a phone and confirm that five cards read well.')
    expect(legacySecondPerson('Alex opens one real card and accepts the epic.', { login: 'alexr', name: 'Alex Rivera' })).toBe('You open one real card and accept the epic.')
    expect(legacySecondPerson('Alex reads the card and confirms it.', { login: 'alexr', name: 'Alex Rivera' })).toBe('You read the card and confirm it.')
  })

  it('(#235) writes a possessive as your and a colon-led verb as a subject verb', () => {
    expect(legacySecondPerson("Where: Dana's machine. Dana Okafor's laptop is the other.", owner)).toBe('Where: your machine. Your laptop is the other.')
    expect(legacySecondPerson('Dana: confirms the total. Dana: approves it. Dana: records the sha.', owner)).toBe('You confirm the total. You approve it. You record the sha.')
  })

  it('(#235) agrees the verb after an adverb that follows you', () => {
    expect(legacySecondPerson('Dana then merges the PR. Dana also records the sha. Dana still has the token. Dana just pastes it.', owner)).toBe('You then merge the PR. You also record the sha. You still have the token. You just paste it.')
  })

  it('(#235) agrees a verb coordinated by or, or by a comma and then', () => {
    expect(legacySecondPerson('Dana compares the totals or lists the rows.', owner)).toBe('You compare the totals or list the rows.')
    expect(legacySecondPerson('Dana compares `/page` to `docs/ref-1440.png` and approves each section or lists the differences.', owner)).toBe('You compare `/page` to `docs/ref-1440.png` and approve each section or list the differences.')
    expect(legacySecondPerson('Dana runs the sync, then pastes the output.', owner)).toBe('You run the sync, then paste the output.')
    expect(legacySecondPerson('Dana runs the sync, then opens the page and copies the total.', owner)).toBe('You run the sync, then open the page and copy the total.')
  })

  it('(#235) leaves a noun after or alone', () => {
    expect(legacySecondPerson('Dana runs one or two checks.', owner)).toBe('You run one or two checks.')
  })

  it('(#235) conjugates the verb after scope rules', () => {
    expect(legacySecondPerson('The scope rules reserves it, the scope rules bars it, and the scope rules requires a note.', owner)).toBe('The scope rules reserve it, the scope rules bar it, and the scope rules require a note.')
    expect(legacySecondPerson('The scope rules forbids it. The scope rules keeps it.', owner)).toBe('The scope rules forbid it. The scope rules keep it.')
  })

  it('(#292) drops a greeting that opens a sentence or follows a colon', () => {
    expect(legacySecondPerson('Dana, a read-only path does not exist.', owner)).toBe('A read-only path does not exist.')
    expect(legacySecondPerson('Question: Dana, how should Claude reach the db?', owner)).toBe('Question: how should Claude reach the db?')
    expect(legacySecondPerson('Question: Dana, Claude found another route.', owner)).toBe('Question: Claude found another route.')
    expect(legacySecondPerson('Checks passed. Dana Okafor, should Claude merge now?', owner)).toBe('Checks passed. Should Claude merge now?')
    expect(legacySecondPerson('@danaokafor, Claude found another route.', owner)).toBe('Claude found another route.')
  })

  it('(#292) keeps "You," when the name is a subject followed by a clause or a list', () => {
    expect(legacySecondPerson('Dana, who owns the repo, approves it.', owner)).toBe('You, who owns the repo, approves it.')
    expect(legacySecondPerson('Dana, Sam, and Alex review the diff.', owner)).toBe('You, Sam, and Alex review the diff.')
    expect(legacySecondPerson('Tell Dana, then merge.', owner)).toBe('Tell you, then merge.')
  })

  it('positive: a name that is part of a longer word, and text with no owner, stay as they were', () => {
    expect(legacySecondPerson('Danaher wrote the test.', owner)).toBe('Danaher wrote the test.')
    expect(legacySecondPerson('All 20 checks pass.', owner)).toBe('All 20 checks pass.')
    expect(legacySecondPerson('The owner merges it.', { login: 'owner', name: 'the owner' })).toBe('The owner merges it.')
  })
})

describe('negative: second-person text and look-alike words stay as written', () => {
  const owner = { login: 'danaokafor', name: 'Dana Okafor' }

  it('negative: a text already written to you has no verb changed', () => {
    const text = 'You merge the PR once the checks pass. You have the diff, and you are done. You press Merge.'
    expect(legacySecondPerson(text, owner)).toBe(text)
  })

  it('(#292) negative: a comma after a name in the middle of a sentence is no greeting', () => {
    expect(legacySecondPerson('Ask Dana, then merge.', owner)).toBe('Ask you, then merge.')
    expect(legacySecondPerson('The reviewer is Dana, a read-only path does not exist.', owner)).toBe('The reviewer is you, a read-only path does not exist.')
  })

  it('negative: a name inside a longer word is no mention', () => {
    expect(legacySecondPerson('Danaher runs the suite.', owner)).toBe('Danaher runs the suite.')
  })
})
