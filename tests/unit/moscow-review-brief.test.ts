// docketship#4303: the brief of the review thread the hub starts on a red PR whose failing checks include `moscow-review`.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { reviewMessage } from '../../src/templates/briefs.js'
import { ROWS } from '../fixtures/brief/rows.js'

const HEAD = 'abc1234def5678abc1234def5678abc1234def56'
const pr = {
  ...ROWS['review-issue'],
  kind: 'pr' as const,
  title: 'feat: a thing',
  prUrl: 'https://github.com/o/r/pull/12',
  headSha: HEAD,
  prState: 'fix' as const,
  moscowReview: true as const,
}

describe('reviewMessage for a PR failing moscow-review', () => {
  const text = reviewMessage(pr)

  it('names the PR and its head sha', () => {
    expect(text).toContain('https://github.com/o/r/pull/12')
    expect(text).toContain(HEAD)
  })

  it('asks for a comment whose line 2 is "Independent review: <model> over <head sha>"', () => {
    expect(text).toContain(`Independent review: <model> over ${HEAD}`)
    expect(text).toMatch(/line 2/i)
  })

  it('names the MoSCoW heading and the required Won\'t', () => {
    expect(text).toContain('## MoSCoW review')
    expect(text).toMatch(/Won't/)
  })

  // 2026-11-28, the owner: Must and Should findings are fixed in the pull request and reviewed again, never filed as new stories.
  it('fixes a Must or a Should on the pull request branch instead of filing it, and opens no pull request', () => {
    expect(text).toMatch(/Do not open a pull request/i)
    expect(text).toMatch(/A Must or a Should is fixed in this pull request, never filed as a new issue/)
    expect(text).toMatch(/gh pr checkout/)
    expect(text).not.toMatch(/File a follow-up issue \(`gh issue create`\) for a finding/)
  })

  // docketship#5181: `gh-app-write` (#5132) denies a comment with no GH_TOKEN, and flux counts a `docketship[bot]` comment with this line 1 and line 2.
  it('posts as the docketship App through the gh-token lookup, with the repo from the PR url', () => {
    expect(text).toContain('app_token=$(')
    expect(text).toMatch(/gh-token o\/r\)/)
    expect(text).toContain('GH_TOKEN="$app_token" gh pr comment https://github.com/o/r/pull/12 --body-file <file>')
    expect(text).not.toMatch(/owner's `gh` login, not a bot's/)
  })

  it('asks for line 1 "## MoSCoW review" and line 2 "Independent review: <model> over <head sha>."', () => {
    expect(text).toMatch(/Line 1 is `## MoSCoW review`\. Line 2 is exactly `Independent review: <model> over abc1234def5678abc1234def5678abc1234def56\.`/)
  })

  // docketship#5182: the hub writes the status from the thread's final message, so the brief asks for the result line with the head sha.
  it('asks for a MOSCOW REVIEW RESULT line over the head sha with the open Must and Should counts', () => {
    expect(text).toContain(`MOSCOW REVIEW RESULT: ${HEAD} open-must=<n> open-should=<n>`)
    expect(text).toMatch(/hub writes the `moscow-review` status itself/)
  })

  it('is not the plain PR review brief or the findings-block brief', () => {
    expect(text).not.toContain('mark reviewed in the picker')
    expect(text).not.toContain('docketship:review')
  })

  it('a PR without the flag keeps the plain PR review brief', () => {
    expect(reviewMessage({ ...pr, moscowReview: undefined })).toContain('The picker holds it in review because')
  })
})

// docketship#2: the review-round cap sat only in the review brief, so an author or Fix thread that started its own reviewer never read it; seven passes ran on one PR.
describe('the review-round cap', () => {
  const read = (path: string) => readFileSync(new URL(`../../src/templates/${path}`, import.meta.url), 'utf8')
  const policy = read('rules/merge-policy.md')
  const review = read('review-moscow-pr.md')

  it('is named in merge-policy.md, which story and Fix briefs render, as the same 3 rounds and Musts only as review step 3', () => {
    expect(policy).toMatch(/3 or more earlier rounds/)
    expect(policy).toMatch(/fixes only the Musts/)
    expect(review).toMatch(/3 or more earlier rounds, fix only the Musts/)
  })

  it('counts rounds from the <details> history only, and names no count of "## MoSCoW review" comments', () => {
    expect(review).toMatch(/Count the earlier rounds from the `<details>` history/)
    expect(review).not.toMatch(/carries 3 or more/)
    expect(review).not.toMatch(/3 or more `## MoSCoW review` comments/)
  })
})
