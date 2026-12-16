// docketship#184: the one TypeSafe call that picks a drafted recommendation also asks for a card's What it changes, Risk and After this.
// TypeSafe answers choices, not prose, so each field is a candidate sentence the code built and the Choice picked. A field whose answer is missing, outside the candidates or below the thresholds stays unset.
import { describe, expect, it } from 'vitest'
import { diffStat, insightReadOf, readInsight, withInsight } from '../../../src/core/card-insight.js'
import { pickRequest, readPick, type RecommendationRead } from '../../../src/core/recommendation-pick.js'

const read: RecommendationRead = {
  question: 'Merge the release PR?',
  why: 'The PR is green and waits on the owner.',
  options: [
    { op: 'merge', label: 'Merge', outcome: 'merge the PR' },
    { op: 'close-pr', label: 'Close PR', outcome: 'close the pull request' },
  ],
  thread: 'The promote job opens the release PR.',
  prBody: 'Opens the release PR with PROMOTE_PR_TOKEN when that secret exists.',
  insight: {
    story: 'The promote job opens the release PR with a token.',
    epic: 'Release automation',
    diff: { files: 3, added: 80, removed: 2 },
    changes: ['The promote job opens the release PR with PROMOTE_PR_TOKEN when that secret exists.', 'Nothing else changes.'],
    after: ['Linked card: story #1924.', 'The PR merges and story #1924 closes.'],
    reason: '3 files, none on a hold path; CI is green.',
  },
}
const answer = (choice: string, p = 0.9, confidence = 0.9) => ({ type: 'choice', choice, confidence, probabilities: { [choice]: p } })
const good = {
  answers: {
    option: answer('merge'),
    risk: answer('low'),
    reversible: answer('reversible'),
    changes: answer('c0'),
    after: answer('a1'),
  },
}

describe('diffStat', () => {
  it('prints files and signed line counts', () => {
    expect(diffStat({ files: 3, added: 80, removed: 2 })).toBe('3 files, +80 −2')
    expect(diffStat({ files: 1, added: 4, removed: 0 })).toBe('1 file, +4 −0')
  })
})

describe('pickRequest with an insight', () => {
  it('asks the option, risk, reversible, changes and after questions in one request, with the story and epic in the state', () => {
    const body = pickRequest(read)
    expect(Object.keys(body.questions)).toEqual(['option', 'fits', 'risk', 'reversible', 'changes', 'after'])
    expect(Object.keys(body.questions.risk?.criteria ?? {})).toEqual(['low', 'some', 'high'])
    expect(Object.keys(body.questions.reversible?.criteria ?? {})).toEqual(['reversible', 'not-reversible'])
    expect(Object.keys(body.questions.changes?.criteria ?? {})).toEqual(['c0', 'c1'])
    expect(Object.keys(body.questions.after?.criteria ?? {})).toEqual(['a0', 'a1'])
    expect(body.state).toContain('Release automation')
    expect(body.state).toContain('3 files, +80 −2')
  })
  it('asks only the option question when the read carries no insight', () => {
    const { insight: _, ...plain } = read
    expect(Object.keys(pickRequest(plain).questions)).toEqual(['option', 'fits'])
  })
  it('asks only the insight questions, and reads no pick, when the card has no option to name', () => {
    const noOptions: RecommendationRead = { ...read, options: [] }
    expect(Object.keys(pickRequest(noOptions).questions)).toEqual(['risk', 'reversible', 'changes', 'after'])
    expect(readPick({ answers: {} }, noOptions)).toBeNull()
  })
})

describe('readInsight', () => {
  it('builds each field from the picked candidate, and adds the diff stat to what it changes', () => {
    expect(readInsight(good, read)).toEqual({
      changes: 'The promote job opens the release PR with PROMOTE_PR_TOKEN when that secret exists. 3 files, +80 −2.',
      risk: { level: 'low', reversible: true, reason: '3 files, none on a hold path; CI is green.' },
      after: 'The PR merges and story #1924 closes.',
    })
  })
  it('leaves a field unset when its answer is missing, outside the candidates, or below the thresholds', () => {
    const answers = { ...good.answers, changes: answer('c9'), after: answer('a0', 0.2), risk: answer('low', 0.9, 0.1) }
    expect(readInsight({ answers }, read)).toEqual({})
  })
  it('leaves risk unset when reversible is missing', () => {
    const { reversible: _, ...answers } = good.answers
    expect(readInsight({ answers }, read).risk).toBeUndefined()
  })
  it('returns no fields for a response with no answers', () => {
    expect(readInsight({}, read)).toEqual({})
    expect(readInsight(null, read)).toEqual({})
  })
})

describe('insightReadOf', () => {
  const inputs = { options: [{ label: 'Merge', outcome: 'merge the PR' }], prBody: 'Opens the release PR with a token. Adds a test for it.', storyOutcome: 'The promote job opens the release PR.', epicTitle: 'Release automation' }
  it('lists the sentences of the PR body and the story, and one After sentence per option', () => {
    const r = insightReadOf({ ...inputs, closes: ['story:acme/app#1924'], ci: 'success', heldFiles: 0, diff: { files: 3, added: 80, removed: 2 } })!
    expect(r.changes).toEqual(['Opens the release PR with a token.', 'Adds a test for it.', 'The promote job opens the release PR.'])
    expect(r.after).toEqual(['The PR merges and closes #1924.', 'After Merge: merge the PR.'])
    expect(r.reason).toBe('3 files, +80 −2; no file on a hold path; CI success.')
    expect(r.epic).toBe('Release automation')
  })
  it('names the hold path files in the Risk reason, and says a card with no PR has none', () => {
    expect(insightReadOf({ ...inputs, ci: 'failure', heldFiles: 2 })!.reason).toBe('2 files on a hold path; CI failure.')
    expect(insightReadOf(inputs)!.reason).toContain('No PR yet')
  })
  // docketship#235: What it changes reads as plain English: no markdown link, tracker section name or build tag, and no first-person chatter or bare closing line.
  it('unwraps a markdown link to its label', () => {
    const r = insightReadOf({ ...inputs, storyOutcome: undefined, prBody: 'Read [issue #3686](https://github.com/acme/widgets/issues/3686) before the merge. Adds a test for the guard.' })!
    expect(r.changes).toEqual(['Read issue #3686 before the merge.', 'Adds a test for the guard.'])
  })
  it('says open questions, scope rules, owner sign-off and automated check for the tracker words', () => {
    const r = insightReadOf({ ...inputs, storyOutcome: undefined, prBody: 'The `## Parked` bullet and the story’s `## Won’t` list keep `owner:` items apart from `cmd:` items. Each `test:` item and each `owner:` item runs on its own.' })!
    expect(r.changes).toEqual([
      'The open questions bullet and the scope rules list keep owner sign-off items apart from automated check items.',
      'Each automated check item and each owner sign-off item runs on its own.',
    ])
  })
  it.each([
    'I added a recommendation to the `## Parked` bullet on issue 1924.',
    'I checked epic #20 against develop and found no drift.',
    'The line below was cut to one plain request.',
    'Here they are as body text, with the line shortened.',
    'Here it is as one sentence.',
    'Part of #2405.',
    'Fixes #2405.',
  ])('drops the meta sentence %s', (line) => {
    const r = insightReadOf({ ...inputs, storyOutcome: undefined, prBody: `${line} Adds a test for the guard.` })!
    expect(r.changes).toEqual(['Adds a test for the guard.'])
  })
  it('returns null for a card with no text, story or diff', () => {
    expect(insightReadOf({ options: [{ label: 'Merge', outcome: 'merge the PR' }] })).toBeNull()
  })
})

describe('withInsight', () => {
  it('keeps what the decision has for a field the insight leaves unset, and takes the fields it sets', () => {
    expect(withInsight({ changes: '3 files, +80 −2' }, { after: 'The PR merges.' })).toEqual({ changes: '3 files, +80 −2', after: 'The PR merges.' })
    expect(withInsight({ changes: '3 files, +80 −2' }, { changes: 'Opens it. 3 files, +80 −2.' })).toEqual({ changes: 'Opens it. 3 files, +80 −2.' })
    expect(withInsight({ after: 'x' }, undefined)).toEqual({ after: 'x' })
  })
})

// docketship#278: an option with no description never prints "After Leave it open: ."
describe('insightReadOf with an option that has no outcome (docketship#278)', () => {
  it('writes no After sentence for an option whose outcome is blank', () => {
    const r = insightReadOf({ options: [{ label: 'Merge', outcome: 'merge the PR' }, { label: 'Leave the story open', outcome: '' }, { label: 'Wait', outcome: '  ' }], prBody: 'Opens the release PR with a token.' })!
    expect(r.after).toEqual(['After Merge: merge the PR.'])
  })
})
