// #432: the hub's whole-body writers write through `editBody`, so a correction another writer made between the writer's read and its write survives.
// Each case records one concurrent edit with `concurrentIssue` (tests/helpers/fakes/concurrent-issue.ts) and asserts the final body holds both edits.
// The answer pass, the keep-attempt verb and done-check run in their own suites (tests/integration/hub/answer-pass.test.ts, keep-attempt.test.ts; tests/unit/done-check.test.ts).
import { describe, expect, it } from 'vitest'
import { createOutcomeFold, foldStoryBody } from '../../packages/hub/src/story-outcome-fold.ts'
import { writeParkedQuestion } from '../../src/github-writes/park-issue.js'
import { appendGuess } from '../../src/core/answer-pass.ts'
import { concurrentIssue } from '../helpers/fakes/concurrent-issue.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

const REPO = 'o/r'

describe('#432: park-issue writes the question into the body it wrote against', () => {
  it('keeps a sentence corrected after the read, and adds the question', async () => {
    const issue = concurrentIssue('Story.\n\n## Done when\n\n- `test:` it works.\n\nWrong sentence.\n', { afterRead: (read, held) => (read === 1 ? held.edit('Wrong sentence.', 'Right sentence.') : undefined) })
    const gh = fakeGitHub({ run: (args) => issue.serve(args)?.stdout ?? '' })
    expect(await writeParkedQuestion(gh, REPO, 5, { id: 'q1', text: 'Which flag stays?' })).toBe(true)
    expect(issue.body).toContain('Right sentence.')
    expect(issue.body).not.toContain('Wrong sentence.')
    expect(issue.body).toContain('Which flag stays?')
    expect(issue.writes).toHaveLength(1)
  })
})

const CLOSED_BODY = appendGuess("Story 5.\n\nWrong sentence.\n\n## Done when\n\n- [x] `test:` it works.\n\n## Won't\n\n- more.\n\n## Guesses\n\n- Took the narrow reading.\n", {
  threadId: 'dk.t.1', askedAt: '2026-11-20T10:00:00Z', question: 'Rename it?', answer: 'no', rejected: 'yes',
})

/** `gh` over one closed story: the fold's other reads (comments, closing PR) answer nothing. */
const foldGh = (issue: ReturnType<typeof concurrentIssue>) =>
  fakeGitHub({
    run: (args) => {
      const served = issue.serve(args)
      if (served !== null) return served.stdout
      if (args[0] === 'issue' && args[1] === 'view') return JSON.stringify({ closedByPullRequestsReferences: [{ number: 7, repository: { name: 'r', owner: { login: 'o' } } }] })
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ state: 'MERGED' })
      return '[]'
    },
  })

describe('#432: the outcome fold writes its fold of the body it wrote against', () => {
  it('keeps a sentence corrected after the fold read the story, and still folds the log sections', async () => {
    // The fold reads the story first (read 1), then the PR; the correction lands after the read `editBody` starts from would have been (read 2 in the old code).
    const issue = concurrentIssue(CLOSED_BODY, { state: 'closed', afterRead: (read, held) => (read === 2 ? held.edit('Wrong sentence.', 'Right sentence.') : undefined) })
    const fold = createOutcomeFold({ gh: foldGh(issue) })
    await fold.onStoryClosed({ repo: REPO, number: 5 })
    await fold.idle()
    expect(issue.body).toContain('Right sentence.')
    expect(issue.body).not.toContain('Wrong sentence.')
    expect(issue.body).toContain('## Outcome')
    expect(issue.body).not.toContain('## Guesses')
  })

  it('writes nothing when the story reopened after the first read', async () => {
    const issue = concurrentIssue(CLOSED_BODY, { state: 'open' })
    expect(await foldStoryBody(fakeGitHub({ run: (args) => issue.serve(args)?.stdout ?? '' }), REPO, 5, 7)).toBe(false)
    expect(issue.writes).toEqual([])
  })
})
