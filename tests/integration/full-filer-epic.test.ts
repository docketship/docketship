// #4597: GitHub links at most 100 sub-issues under one issue, and each hub filer picks its epic by exact title. A filer whose epic is full files under another
// epic with that title that has room, and creates one when none has.
import { describe, expect, it } from 'vitest'
import { fileFlagIssue } from '../../packages/hub/src/flag-card.ts'
import { fileFollowUpStory } from '../../src/producer/picker/review-actions.js'
import { FLAGGED_CARDS_EPIC, REVIEW_FOLLOW_UPS_EPIC, SELF_HEAL_EPIC, VERIFY_REGRESSIONS_EPIC } from '../../src/github-writes/story-epics.js'
import { ensureEpic, fileStory } from '../../src/github-writes/story-file.js'
import { FakeFilingGh } from '../helpers/fake-filing-gh.js'

const REPO = 'o/r'
const NOW = new Date('2026-11-27T12:00:00Z')
const BODY = 'A defect.\n\n## Done when\n\n- test: x\n'

/** What every `ensureEpic` filer does: find its epic, then file under it. */
async function fileUnderOwnEpic(gh: FakeFilingGh, spec: typeof SELF_HEAL_EPIC): Promise<number | null | undefined> {
  const parent = await ensureEpic(gh.port, REPO, spec)
  const { number } = await fileStory(gh.port, { repo: REPO, parent, title: 'a story', body: BODY }, NOW)
  return gh.issues.find((i) => i.number === number)?.parent
}

describe('a filer whose epic holds 100 sub-issues', () => {
  it.each([SELF_HEAL_EPIC, FLAGGED_CARDS_EPIC, REVIEW_FOLLOW_UPS_EPIC, VERIFY_REGRESSIONS_EPIC])('files under a new epic with the same title: $title', async (spec) => {
    const gh = new FakeFilingGh(REPO)
    const full = gh.seedEpic(spec.title, 10)
    gh.holdSubIssues(full.number, 100)
    const parent = await fileUnderOwnEpic(gh, spec)
    const added = gh.epics.filter((e) => e.number !== full.number)
    expect(added).toMatchObject([{ title: spec.title, labels: ['epic', 'thread-filed'] }])
    expect(parent).toBe(added[0]?.number)
  })

  it('files the next story under that second epic and creates no third', async () => {
    const gh = new FakeFilingGh(REPO)
    gh.holdSubIssues(gh.seedEpic(SELF_HEAL_EPIC.title, 10).number, 100)
    const first = await fileUnderOwnEpic(gh, SELF_HEAL_EPIC)
    expect(await fileUnderOwnEpic(gh, SELF_HEAL_EPIC)).toBe(first)
    expect(gh.epics).toHaveLength(2)
  })

  it('takes the lowest-numbered open epic with room, in whatever order the search lists them', async () => {
    const gh = new FakeFilingGh(REPO)
    gh.seedEpic(SELF_HEAL_EPIC.title, 30)
    gh.seedEpic(SELF_HEAL_EPIC.title, 20)
    gh.holdSubIssues(gh.seedEpic(SELF_HEAL_EPIC.title, 10).number, 100)
    expect(await fileUnderOwnEpic(gh, SELF_HEAL_EPIC)).toBe(20)
    expect(gh.epics).toHaveLength(3)
  })

  it('still takes an epic that holds 99', async () => {
    const gh = new FakeFilingGh(REPO)
    gh.holdSubIssues(gh.seedEpic(SELF_HEAL_EPIC.title, 10).number, 99)
    expect(await fileUnderOwnEpic(gh, SELF_HEAL_EPIC)).toBe(10)
    expect(gh.epics).toHaveLength(1)
  })

  it('the flagged-card filer files its issue', async () => {
    const gh = new FakeFilingGh(REPO)
    gh.holdSubIssues(gh.seedEpic(FLAGGED_CARDS_EPIC.title, 10).number, 100)
    const row = { key: 'o/r#1', repo: REPO, number: 1, kind: 'story', title: 'a card', state: { kind: 'idle' }, presentation: {} } as unknown as Parameters<typeof fileFlagIssue>[1]
    const { number } = await fileFlagIssue(gh.port, row, { note: 'wrong', cardText: 'a card', buildId: undefined, at: NOW.toISOString() })
    expect(gh.issues.find((i) => i.number === number)?.parent).toBe(gh.epics[1]?.number)
  })

  it('the review follow-up filer files under its own epic when the story’s epic is full', async () => {
    const gh = new FakeFilingGh(REPO)
    gh.holdSubIssues(gh.seedEpic('EPIC: the story’s own', 4).number, 100)
    const followUps = gh.seedEpic(REVIEW_FOLLOW_UPS_EPIC.title, 77)
    const option = { id: 'o/r#5', url: 'https://github.com/o/r/issues/5', parentId: 'o/r#4' }
    await fileFollowUpStory(option, 'confirms the colors by eye', 'text', gh.port)
    expect(gh.issues[0]?.parent).toBe(followUps.number)
  })
})
