// docketship#167: after a merge, an open story whose Done-when cites a changed path, or that shares the merged PR's epic, is dry-run once and may get a "looks done" card.
import { describe, expect, it } from 'vitest'
import { doneWhenPaths, looksDonePlan, looksDoneQuestion, looksDoneVerdict, pickLooksDone, pickLooksDoneBackfill, pickLooksDoneIntents, pickLooksDoneRetractions, looksDoneBackfillKey, looksDoneKey } from '../../src/core/looks-done.js'
import { parseParkedQuestion } from '../../src/core/parked-options.js'
import type { AutomationRecord } from '../../src/core/model.js'
import { issueFacts } from '../helpers/core-row-source.js'

const REPO = 'acme/widgets'
const SHA = 'a'.repeat(40)
const HEAD_TIME = '2026-12-01T00:00:00Z'

const body = (items: string[]): string => `Intro.\n\n## Done when\n\n${items.join('\n')}\n\n## Won't\n\n- Nothing.\n`

describe('doneWhenPaths (docketship#167)', () => {
  it('reads each repo path from the backticked spans of test: and cmd: items, and ignores owner: items and spans outside Done-when', () => {
    const text = `A story that mentions \`src/outside.ts\` in prose.\n\n## Done when\n\n- \`test:\` \`tests/unit/a.test.ts\` covers \`src/core/a.ts:12\`\n- \`cmd:\` \`node dist/cli.js check --file packages/hub/src/b.ts\` exits 0\n- \`owner:\` open \`src/owner-only.ts\`\n- test: the URL \`https://example.com/x/y\` is not a path\n\n## Won't\n\n- \`src/wont.ts\`\n`
    expect(doneWhenPaths(text)).toEqual(['tests/unit/a.test.ts', 'src/core/a.ts', 'dist/cli.js', 'packages/hub/src/b.ts'])
  })

  it('returns no path for a body with no Done-when section', () => {
    expect(doneWhenPaths('Just prose about `src/core/a.ts`.')).toEqual([])
  })
})

describe('pickLooksDone (docketship#167)', () => {
  const story = (number: number, over: Parameters<typeof issueFacts>[2] = {}) => issueFacts(REPO, number, { kind: 'story', hasDoneWhen: true, doneWhenPaths: [], epic: null, ...over })
  const pick = (issues: ReturnType<typeof story>[], over: Partial<Parameters<typeof pickLooksDone>[0]> = {}) =>
    pickLooksDone({ repo: REPO, pr: 40, mergeSha: SHA, changedPaths: ['src/core/a.ts', 'README.md'], closing: [], epicsOfPr: [], issues, automation: [], ...over })

  it('picks an open story whose Done-when cites a changed path, once, naming the path', () => {
    const picks = pick([story(7, { doneWhenPaths: ['src/core/a.ts'] }), story(8, { doneWhenPaths: ['src/core/other.ts'] })])
    expect(picks).toEqual([{ story: `story:${REPO}#7`, number: 7, why: 'path', paths: ['src/core/a.ts'] }])
  })

  it('treats a cited directory as covering the files under it', () => {
    expect(pick([story(7, { doneWhenPaths: ['src/core/'] })]).map((p) => p.number)).toEqual([7])
    expect(pick([story(7, { doneWhenPaths: ['src/co'] })])).toEqual([])
  })

  it("picks an open story in the merged PR's epic that cites no changed path", () => {
    const epic = `epic:${REPO}#1`
    const picks = pick([story(7, { epic }), story(8, { epic: `epic:${REPO}#2` })], { epicsOfPr: [epic] })
    expect(picks).toEqual([{ story: `story:${REPO}#7`, number: 7, why: 'epic', paths: [] }])
  })

  it('skips a story the PR closes, a closed story, a story with an open PR, a story with no Done-when and a story in another repo', () => {
    const issues = [
      story(7, { doneWhenPaths: ['src/core/a.ts'] }),
      story(8, { doneWhenPaths: ['src/core/a.ts'], state: 'closed' }),
      story(9, { doneWhenPaths: ['src/core/a.ts'], closingPrs: [{ repo: REPO, number: 41, url: `https://github.com/${REPO}/pull/41` }] }),
      story(10, { doneWhenPaths: ['src/core/a.ts'], hasDoneWhen: false }),
      issueFacts('acme/other', 11, { kind: 'story', hasDoneWhen: true, doneWhenPaths: ['src/core/a.ts'] }),
    ]
    expect(pick(issues, { closing: [7] })).toEqual([])
  })

  it('picks a story once for one merge: a looks-done record for the PR and sha means it was dry-run', () => {
    const record: AutomationRecord = { threadId: `story:${REPO}#7`, rule: 'looks-done', key: looksDoneKey(40, SHA), value: null, at: '2026-12-13T12:00:00Z', messageId: null, status: 'sent' }
    const issues = [story(7, { doneWhenPaths: ['src/core/a.ts'] }), story(8, { doneWhenPaths: ['src/core/a.ts'] })]
    expect(pick(issues, { automation: [record] }).map((p) => p.number)).toEqual([8])
    expect(pick(issues, { automation: [{ ...record, key: looksDoneKey(41, SHA) }] }).map((p) => p.number)).toEqual([7, 8])
  })

  it('lists path matches before epic matches and stops at the limit', () => {
    const epic = `epic:${REPO}#1`
    const issues = [story(5, { epic }), story(6, { epic }), story(7, { doneWhenPaths: ['src/core/a.ts'] })]
    expect(pick(issues, { epicsOfPr: [epic], limit: 2 }).map((p) => [p.number, p.why])).toEqual([[7, 'path'], [5, 'epic']])
  })
})

describe('evidence that predates a story (docketship#183)', () => {
  const story = (number: number, over: Parameters<typeof issueFacts>[2] = {}) => issueFacts(REPO, number, { kind: 'story', hasDoneWhen: true, doneWhenPaths: ['src/core/a.ts'], epic: null, createdAt: '2026-11-20T00:00:00Z', ...over })
  const filedLate = { createdAt: '2026-12-02T00:00:00Z' }

  it('is not backfilled for a story filed after the head commit, and is for one filed before it', () => {
    expect(pickLooksDoneBackfill({ repo: REPO, headTime: HEAD_TIME, issues: [story(7, filedLate), story(8)], automation: [] }).map((p) => p.number)).toEqual([8])
  })

  it('is still picked by the merge pass with no PR of its own, since the merge came after the story', () => {
    const issues = [story(7), story(8, { createdAt: '2026-12-02T00:00:00Z' })]
    expect(pickLooksDone({ repo: REPO, pr: 40, mergeSha: SHA, changedPaths: ['src/core/a.ts'], closing: [], epicsOfPr: [], issues, automation: [] }).map((p) => p.number)).toEqual([7, 8])
  })

  it('leaves a test: item unrun unless an Evidence line names its test file', () => {
    const items = ['- `test:` `tests/unit/a.test.ts` asserts the card']
    expect(looksDonePlan(body(items)).run).toEqual([])
    expect(looksDonePlan(body(items)).notRun.map((n) => n.reason)).toEqual(['no Evidence line names the test file'])
    expect(looksDonePlan(`${body(items)}\nEvidence: \`tests/unit/a.test.ts\` passes\n`).run).toHaveLength(1)
  })

  it('retracts an open looks-done question only when the story was filed after the commit the dry run read', () => {
    const asked = (n: number) => [`Story #${n} looks done at the head of the default branch: close it? A dry run of its Done-when at commit \`${SHA}\` passed this item: x.`]
    const issues = [story(7, { parked: asked(7), ...filedLate }), story(8, { parked: asked(8) }), story(9, { parked: ['Another question'], ...filedLate }), story(10, { parked: asked(10), state: 'closed', ...filedLate })]
    const times = new Map([[`${REPO}@${SHA}`, HEAD_TIME]])
    expect(pickLooksDoneRetractions(issues, times)).toEqual([`story:${REPO}#7`])
    expect(pickLooksDoneRetractions(issues, new Map())).toEqual([])
  })
})

describe('looksDonePlan (docketship#167)', () => {
  it('runs cmd: items and test: items that cite a test file, and leaves journey:, post-deploy and path-less test: items unrun', () => {
    const plan = looksDonePlan(body([
      '- `cmd:` `node dist/cli.js health` exits 0',
      '- `test:` `tests/unit/a.test.ts` asserts the card',
      '- `test:` `tests/unit/b.test.ts` asserts the other card',
      '- `test:` a story with no test file named',
      '- `cmd:` post-deploy `curl -sf https://example.com/health`',
      '- `journey:` picker/needs-card',
      '- `owner:` open the card',
    ]).replace('## Won', '## Handoff\n\n- Evidence: `tests/unit/a.test.ts` passes at head.\n\n## Won'))
    expect(plan.run.map((i) => i.tag)).toEqual(['cmd', 'test'])
    expect(plan.run[1]).toMatchObject({ tag: 'test', testPath: 'tests/unit/a.test.ts' })
    expect(plan.notRun.map((n) => n.reason)).toEqual(['no Evidence line names the test file', 'names no test file', 'post-deploy', 'journey'])
  })
})

describe('looksDoneVerdict and looksDoneQuestion (docketship#167)', () => {
  const report = (over: Partial<Parameters<typeof looksDoneVerdict>[0]> = {}) => ({ passing: ['`cmd:` `node dist/cli.js health` exits 0'], failing: [], notRun: [], ownerOpen: [], ...over })

  it('returns close only when every item ran and passed with no unrun or open owner items, and none otherwise', () => {
    expect(looksDoneVerdict(report())).toBe('close')
    expect(looksDoneVerdict(report({ ownerOpen: ['`owner:` open the card'] }))).toBe('none')
    expect(looksDoneVerdict(report({ notRun: ['`journey:` picker/needs-card'] }))).toBe('none')
  })

  it('returns none when an item failed or no item ran', () => {
    expect(looksDoneVerdict(report({ failing: ['`cmd:` x'] }))).toBe('none')
    expect(looksDoneVerdict(report({ passing: [] }))).toBe('none')
  })

  it('asks "Story #N looks done after PR #M: close it?" and lists each passing item', () => {
    const q = looksDoneQuestion({ repo: REPO, story: 7, pr: 40, sha: SHA, report: report({ passing: ['item one', 'item two'] }) })
    expect(q.id).toBe(`looks-done ${REPO}#7 ${looksDoneKey(40, SHA)}`)
    expect(q.text).toContain('Story #7 looks done after PR #40: close it?')
    expect(q.text).toContain('item one')
    expect(q.text).toContain('item two')
    expect(q.text).toMatch(/Options: \(a\) .*; \(b\) .*Claude's default: \(a\), because/)
    expect(q.text).not.toContain('\n')
  })

  it('names an unmet owner: item and makes leaving the story open the default', () => {
    const q = looksDoneQuestion({ repo: REPO, story: 7, pr: 40, sha: SHA, report: report({ ownerOpen: ['`owner:` open the card'] }) })
    expect(q.text).toContain('`owner:` open the card')
    expect(q.text).toMatch(/Claude's default: \(b\), because/)
    expect(q.text).toMatch(/closes nothing automatically|no automatic close/i)
  })
})

describe('looksDoneQuestion read back as a card (docketship#270)', () => {
  const NOT_RUN = '`test:` `tests/unit/core/parked-readers-ast.test.ts` asserts a `Steps:` numbered list yields owner steps and no options, an `Options:` list with `(a)` and `(b)` yields options, and wrapping either in bold or a list marker yields the same result (no Evidence line names the test file)'

  it('lists the two real options when a Not-run item itself mentions an `Options:` list with (a) and (b)', () => {
    const q = looksDoneQuestion({ repo: REPO, story: 241, pr: null, sha: SHA, report: { passing: ['`cmd:` `pnpm lint` exits 0'], failing: [], notRun: [NOT_RUN], ownerOpen: [] } })
    const parsed = parseParkedQuestion(q.text)
    expect(parsed?.question).toBe('Story #241 looks done at the head of the default branch: close it?')
    expect(parsed?.options.map((o) => o.text)).toEqual(['Close the story as done by the merged PR', 'Leave the story open'])
    expect(parsed?.recommended).toBe('a')
    expect(parsed?.context).toContain('Options: list with (a) and (b) yields options')
  })
})

describe('pickLooksDoneIntents (docketship#167)', () => {
  const NOW = new Date('2026-12-13T12:00:00Z')
  const intent = (pr: number, sha: string, at: string): AutomationRecord => ({ threadId: `pr:${REPO}#${pr}`, rule: 'post-merge-intent', key: sha, value: JSON.stringify({ repo: REPO, pr, repoDir: '/work/widgets' }), at, messageId: null, status: 'sent' })
  const passed = (pr: number, sha: string): AutomationRecord => ({ threadId: `pr:${REPO}#${pr}`, rule: 'looks-done-pass', key: sha, value: 'done', at: '2026-12-13T11:30:00Z', messageId: null, status: 'sent' })

  it('picks a merge no pass has read, once, and leaves a merge older than a day', () => {
    const records = [intent(40, SHA, '2026-12-13T11:00:00Z'), intent(41, 'b'.repeat(40), '2026-12-13T10:00:00Z'), intent(39, 'c'.repeat(40), '2026-12-11T10:00:00Z'), passed(41, 'b'.repeat(40))]
    expect(pickLooksDoneIntents({ automation: records, now: NOW })).toEqual([{ subject: `pr:${REPO}#40`, repo: REPO, pr: 40, mergeSha: SHA }])
  })

  it('skips an intent whose value is not a repo and PR', () => {
    expect(pickLooksDoneIntents({ automation: [{ ...intent(40, SHA, '2026-12-13T11:00:00Z'), value: 'not json' }], now: NOW })).toEqual([])
  })
})

// docketship#175: an open story that a merge met before #167 shipped gets one dry run at the default branch head, once per story.
describe('pickLooksDoneBackfill (docketship#175)', () => {
  const story = (number: number, over: Parameters<typeof issueFacts>[2] = {}) => issueFacts(REPO, number, { kind: 'story', hasDoneWhen: true, doneWhenPaths: [], epic: null, ...over })
  const record = (n: number, key: string): AutomationRecord => ({ threadId: `story:${REPO}#${n}`, rule: 'looks-done', key, value: null, at: '2026-12-13T12:00:00Z', messageId: null, status: 'sent' })
  const pick = (issues: ReturnType<typeof story>[], over: Partial<Parameters<typeof pickLooksDoneBackfill>[0]> = {}) => pickLooksDoneBackfill({ repo: REPO, headTime: HEAD_TIME, issues, automation: [], ...over })

  it('picks each open story of the repo that has a Done-when, in issue order, at most 5', () => {
    const issues = [1, 2, 3, 4, 5, 6, 7].map((n) => story(n))
    expect(pick(issues).map((p) => p.number)).toEqual([1, 2, 3, 4, 5])
    expect(pick(issues, { limit: 2 }).map((p) => p.number)).toEqual([1, 2])
  })

  it('skips a story with an open PR, a closed story, a story with no Done-when, an epic and a story of another repo', () => {
    const issues = [
      story(7, { closingPrs: [{ repo: REPO, number: 41, url: `https://github.com/${REPO}/pull/41` }] }),
      story(8, { state: 'closed' }),
      story(9, { hasDoneWhen: false }),
      issueFacts(REPO, 10, { key: `epic:${REPO}#10`, kind: 'epic', hasDoneWhen: true }),
      issueFacts('acme/other', 11, { kind: 'story', hasDoneWhen: true }),
      story(12),
    ]
    expect(pick(issues).map((p) => p.number)).toEqual([12])
  })

  it('skips a story that has a looks-done record of any key: one the backfill already ran, and one a merge ran', () => {
    const issues = [story(7), story(8), story(9)]
    const automation = [record(7, looksDoneBackfillKey('a'.repeat(40))), record(8, looksDoneKey(40, SHA))]
    expect(pick(issues, { automation }).map((p) => p.number)).toEqual([9])
  })
})

describe('looksDoneQuestion for a backfill (docketship#175)', () => {
  it('names the default branch commit where a merge card names the PR, and keys the question by the backfill key', () => {
    const q = looksDoneQuestion({ repo: REPO, story: 7, pr: null, sha: SHA, report: { passing: ['item one'], failing: [], notRun: [], ownerOpen: [] } })
    expect(q.text).toContain('Story #7 looks done at the head of the default branch: close it?')
    expect(q.text).toContain(SHA)
    expect(q.text).not.toContain('PR #')
    expect(q.id).toBe(`looks-done ${REPO}#7 ${looksDoneBackfillKey(SHA)}`)
  })
})
