// docketship#426: a draft PR row names its author and the days since its last push; a draft a non-owner opened moves to Needs you when its last push turns 7 days old, and the row asks derive to run again then.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.ts'
import { DEFAULT_REPO_POLICY, type PrSnapshot } from '../../../src/core/model.ts'
import { setOwner, type Owner } from '../../../src/core/owner.ts'
import { iso, pr, REPO } from '../../helpers/runtime-fixtures.ts'

const DAY = 24 * 60 * 60_000
const PR_SUBJECT = `pr:${REPO}#7`
const derive = (snapshot: PrSnapshot, at: number) => {
  const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, risk: 'low' as const } } }
  const out = deriveRows({ github: { issues: [], prs: [snapshot], envs: [], problem: null }, t3: { threads: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: [] }, policy }, new Date(iso(at)))
  return { row: [...out.rows].find((r) => r.key === PR_SUBJECT), nextChangeAt: out.nextChangeAt }
}

describe('a draft PR row by a reviewer', () => {
  let previous: Owner
  beforeAll(() => { previous = setOwner({ login: 'the-owner', name: 'The Owner' }) })
  afterAll(() => { setOwner(previous) })
  const draft = pr({ isDraft: true, author: 'reviewer-a', authorIsBot: false, createdAt: iso(-40 * DAY), lastPushAt: iso(-6.5 * DAY) })

  it('waits with the author and days, and wakes derive when the push turns 7 days old', () => {
    const { row, nextChangeAt } = derive(draft, 0)
    expect(row?.presentation).toMatchObject({ section: 'waiting', label: 'Draft PR by reviewer-a, 6 days' })
    expect(nextChangeAt).toBe(iso(0.5 * DAY))
  })

  it('moves to Needs you once the push is 7 days old', () => {
    const { row } = derive(draft, 0.5 * DAY)
    expect(row?.presentation).toMatchObject({ section: 'needs-you', need: 'review', primary: 'open-pr', label: 'Draft PR by reviewer-a, 7 days' })
  })

  it('stays in Waiting when the owner or the App opened the draft, however old', () => {
    expect(derive({ ...draft, author: 'the-owner' }, 30 * DAY).row?.presentation).toMatchObject({ section: 'waiting', label: 'Draft PR by the-owner, 36 days' })
    expect(derive({ ...draft, author: 'docketship[bot]', authorIsBot: true }, 30 * DAY).row?.presentation).toMatchObject({ section: 'waiting' })
  })
})
