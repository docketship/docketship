// docketship#3189: `docketship brief post` stores a thread's `## For James` block as a marked comment, on the PR for a merge hold and on the issue otherwise.
// A review thread's report goes through the same command, so it is stored as the row's brief marker.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runBrief, type BriefIo } from '../../src/cli/commands/brief-cli.js'
import { parseBriefComment } from '../../src/core/brief.js'
import { questionLimitViolation } from '../../src/core/question-limits.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

const BLOCK = '## For James\n\n- What: Adds migration 0042.\n- Why James: infra/** is held.\n- Evidence: CI green on 6bb6a3f9; 412 passed, 0 failed.\n- Recommendation: Merge. No backfill.\n- Options: - Merge (Recommended): the thread merges it. - Start review: a thread re-checks it. - Close PR: the PR is dropped.\n'

const OLD_BRIEF = '<!-- docketship:brief {} -->\n## For James\n\n- What: Old question.\n- Why James: held.\n- Evidence: none.\n- Recommendation: Merge.\n- Options: Merge.'

/** The `gh api --paginate .../comments` output for the comments in posting order: one JSON object per line. */
function commentLines(bodies: string[], firstId = 100): string {
  return bodies.map((body, i) => JSON.stringify({ id: firstId + i, body, user: 'u', userType: 'User', createdAt: null })).join('\n') + '\n'
}

function setupWithComments(bodies: string[]) {
  const file = join(mkdtempSync(join(tmpdir(), 'brief-cli-')), 'brief.md')
  writeFileSync(file, BLOCK)
  const err: string[] = []
  const gh = fakeGitHub({ run: (args) => (args.includes('--paginate') ? commentLines(bodies) : '') })
  const io: BriefIo = { gh, out: () => undefined, err: (t) => void err.push(t) }
  const writes = (): string[] => gh.runs.filter((args) => args.includes('POST') || args.includes('PATCH') || args.includes('DELETE')).map((args) => args.filter((a) => a !== '-f' && !a.startsWith('body=')).join(' '))
  return { file, io, gh, err, writes }
}

function setup(block = BLOCK) {
  const file = join(mkdtempSync(join(tmpdir(), 'brief-cli-')), 'brief.md')
  writeFileSync(file, block)
  const out: string[] = []
  const err: string[] = []
  const gh = fakeGitHub({ run: (args) => (args[0] === 'pr' && args[1] === 'view' ? '6bb6a3f9c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6\n' : '') })
  const io: BriefIo = { gh, out: (t) => void out.push(t), err: (t) => void err.push(t) }
  const posted = (): string[] => gh.runs.flatMap((args) => (args[0] === 'api' && args.includes('POST') ? [args.find((a) => a.startsWith('body='))!.slice('body='.length)] : []))
  return { file, io, gh, out, err, posted }
}

describe('brief post', () => {
  it('posts an issue brief as a comment on the issue, with no head', () => {
    const t = setup()
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(0)
    expect(t.gh.runs.some((a) => a.join(' ').includes('repos/o/r/issues/5/comments'))).toBe(true)
    expect(t.posted()).toHaveLength(1)
    expect(parseBriefComment(t.posted()[0]!)).toMatchObject({ head: null, parts: { what: 'Adds migration 0042.' } })
  })

  it('posts a PR brief at the PR’s current head sha', () => {
    const t = setup()
    expect(runBrief(['post', 'o/r', '91', '--pr', '--file', t.file], t.io)).toBe(0)
    expect(t.gh.runs.some((a) => a[0] === 'pr' && a[1] === 'view' && a.includes('91'))).toBe(true)
    expect(t.posted()[0]!.startsWith('<!-- docketship:brief {"head":"6bb6a3f9c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6"} -->')).toBe(true)
  })

  it('takes the head from --head without asking GitHub for it', () => {
    const t = setup()
    expect(runBrief(['post', 'o/r', '91', '--pr', '--head', 'abc1234', '--file', t.file], t.io)).toBe(0)
    expect(t.gh.runs.some((a) => a[0] === 'pr' && a[1] === 'view')).toBe(false)
    expect(parseBriefComment(t.posted()[0]!)?.head).toBe('abc1234')
  })

  it('refuses a block that misses a part and names it, posting nothing', () => {
    const t = setup('## For James\n\n- What: Adds migration 0042.\n- Why James: held.\n')
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(2)
    expect(t.err.join('')).toContain('evidence')
    expect(t.err.join('')).toContain('recommendation')
    expect(t.posted()).toEqual([])
  })

  it('prints usage for an unknown subcommand', () => {
    const t = setup()
    expect(runBrief(['nope'], t.io)).toBe(2)
    expect(t.err.join('')).toContain('usage: docketship brief post')
  })

  it('reposts the brief when its newest comment has 10 or more comments after it, so it stays inside the 20-comment window', () => {
    const t = setupWithComments([OLD_BRIEF, ...Array.from({ length: 10 }, (_, i) => `reply ${i}`)])
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(0)
    expect(t.writes()).toEqual(['api -X POST repos/o/r/issues/5/comments', 'api -X DELETE repos/o/r/issues/comments/100'])
  })

  it('reposts an unchanged brief that has fallen out of the window instead of treating it as a no-op', () => {
    const same = '<!-- docketship:brief {} -->\n' + BLOCK.trim()
    const t = setupWithComments([same, ...Array.from({ length: 12 }, (_, i) => `reply ${i}`)])
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(0)
    expect(t.writes()).toEqual(['api -X POST repos/o/r/issues/5/comments', 'api -X DELETE repos/o/r/issues/comments/100'])
  })

  it('edits the brief in place when fewer than 10 comments follow it', () => {
    const t = setupWithComments([OLD_BRIEF, ...Array.from({ length: 9 }, (_, i) => `reply ${i}`)])
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(0)
    expect(t.writes()).toEqual(['api -X PATCH repos/o/r/issues/comments/100'])
  })

  it('writes nothing when the newest brief is unchanged and still inside the window', () => {
    const same = '<!-- docketship:brief {} -->\n' + BLOCK.trim()
    const t = setupWithComments([same, 'reply'])
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(0)
    expect(t.writes()).toEqual([])
  })

  it('counts a quoted brief marker in a reply as no brief, and posts a new comment', () => {
    const t = setupWithComments(['reply quoting <!-- docketship:brief {} -->\n## For James'])
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(0)
    expect(t.writes()).toEqual(['api -X POST repos/o/r/issues/5/comments'])
  })
})

// docketship#3244: `brief post` checks the Options comment, the Recommendation's lead and the headline sentences before it stores a brief.
const Q = (over: Record<string, unknown> = {}) => ({ question: 'Merge PR 91 now?', header: 'Merge', multiSelect: false, options: [{ label: 'Merge now (Recommended)', description: 'The PR squashes into develop.' }, { label: 'Start review', description: 'A thread re-checks.' }], ...over })
const blockWith = (over: { what?: string; recommendation?: string; questions?: unknown }): string =>
  `## For James\n\n- What: ${over.what ?? 'Adds migration 0042.'}\n- Why James: infra/** is held.\n- Evidence: CI green on 6bb6a3f9; 412 passed, 0 failed.\n- Recommendation: ${over.recommendation ?? 'Merge now. No backfill.'}\n- Options:\n  - Merge now (Recommended): squashes.\n  - Start review: re-checks.\n<!-- docketship:questions ${JSON.stringify(over.questions ?? [Q()])} -->\n`

describe('brief post checks (#3244)', () => {
  it('stores a brief whose Recommendation opens with the recommended option label, and keeps the questions comment in the stored text', () => {
    const t = setup(blockWith({}))
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(0)
    expect(parseBriefComment(t.posted()[0]!)?.questions).toEqual([Q()])
  })

  it('accepts a Recommendation that opens with the label including its (Recommended) marker', () => {
    const t = setup(blockWith({ recommendation: 'Merge now (Recommended). No backfill.' }))
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(0)
  })

  it('refuses a Recommendation that does not open with the recommended label, naming both texts, and posts nothing', () => {
    const t = setup(blockWith({ recommendation: 'Claude picks the first option. No backfill.' }))
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(2)
    expect(t.err.join('')).toContain('Claude picks the first option.')
    expect(t.err.join('')).toContain('Merge now')
    expect(t.posted()).toEqual([])
  })

  it('docketship#3454: refuses a brief whose Recommendation names no option, names the rule, and posts nothing', () => {
    const t = setup(BLOCK.replace('Merge (Recommended)', 'Merge').replace('Recommendation: Merge. No backfill.', 'Recommendation: Mark reviewed. No backfill.'))
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(2)
    expect(t.err.join('')).toContain('recommendation names no option')
    expect(t.posted()).toEqual([])
  })

  it('refuses a questions comment that fails the schema and names the field', () => {
    const t = setup(blockWith({ questions: [Q({ header: 'Thirteen char' })] }))
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(2)
    expect(t.err.join('')).toContain('header')
    expect(t.posted()).toEqual([])
  })

  it('refuses a What whose first sentence is over 140 characters, naming the sentence and its length', () => {
    const what = `${'Adds a long clause here '.repeat(8)}end.`
    const t = setup(blockWith({ what }))
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(2)
    expect(t.err.join('')).toContain(what)
    expect(t.err.join('')).toContain(`${what.length} characters`)
    expect(t.posted()).toEqual([])
  })

  it('checks only the first sentence of What, so a long second sentence passes', () => {
    const t = setup(blockWith({ what: `Adds migration 0042. ${'A second sentence can run long. '.repeat(10)}` }))
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(0)
  })

  it.each([
    ['over 100 characters', `Should Claude merge the pull request now, or wait for the review thread to finish its pass over the diff first${'?'}`, /\d+ characters/],
    ['a URL', 'Merge https://github.com/o/r/pull/91 now?', /URL/],
    ['a SHA', 'Merge the PR at 6bb6a3f9 now?', /SHA/],
    ['a code span', 'Merge `pr-91` now?', /code span/],
  ])('refuses a parked question with %s, naming the sentence', (_name, question, pattern) => {
    const t = setup(blockWith({ questions: [Q({ question })] }))
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(2)
    expect(t.err.join('')).toContain(question)
    expect(t.err.join('')).toMatch(pattern)
    expect(t.posted()).toEqual([])
  })

  // docketship#3262: the brief check and `issue-status` share question-limits.ts, so one question draws one message from both.
  it('refuses a parked question holding a check name with the message issue-status gives, and posts nothing', () => {
    const question = 'Is the typecheck failure real?'
    const t = setup(blockWith({ questions: [Q({ question })] }))
    expect(runBrief(['post', 'o/r', '5', '--file', t.file], t.io)).toBe(2)
    expect(t.err.join('')).toContain(questionLimitViolation(question)!)
    expect(t.posted()).toEqual([])
  })
})
