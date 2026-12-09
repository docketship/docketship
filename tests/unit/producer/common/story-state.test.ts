import { describe, expect, it } from 'vitest'

import { storyState, type StoryStateInput } from '../../../../src/producer/common/story-state.js'

const NOW = new Date('2026-10-07T12:00:00Z')
const base: StoryStateInput = { now: NOW }

describe('storyState: today statuses map to the new states', () => {
  it('maps a ladder proposed story in a story_default proposed repo to needs-input "approve?"', () => {
    expect(storyState({ ...base, token: 'proposed', unapproved: true })).toEqual({ state: 'needs-input', reason: 'approve?' })
  })

  it('maps a draft story to needs-input with the lint line', () => {
    expect(storyState({ ...base, draft: true, lint: ['no ## Done when section'] })).toEqual({
      state: 'needs-input',
      reason: 'no ## Done when section',
    })
    expect(storyState({ ...base, lint: ['title too long', 'second'] })).toEqual({ state: 'needs-input', reason: 'title too long' })
  })

  it('maps open questions to needs-input with the first question', () => {
    expect(storyState({ ...base, questions: ['Which DB?', 'Which host?'] })).toEqual({ state: 'needs-input', reason: 'Which DB?' })
  })

  it('maps a needs-review marker to needs-input with its reason', () => {
    expect(storyState({ ...base, marker: { status: 'needs-input', reason: 'check the copy', until: null } })).toEqual({
      state: 'needs-input',
      reason: 'check the copy',
    })
  })

  it('maps open blockers to blocked "after #N"', () => {
    expect(storyState({ ...base, openBlockers: ['#4'] })).toEqual({ state: 'blocked', reason: 'after #4' })
    expect(storyState({ ...base, openBlockers: ['#4', '#9'] })).toEqual({ state: 'blocked', reason: 'after #4, #9' })
  })

  it('reads ready with no signals, active with a live thread, done when closed, dropped for a dropped token', () => {
    expect(storyState(base)).toEqual({ state: 'ready', reason: null })
    expect(storyState({ ...base, active: true }).state).toBe('active')
    expect(storyState({ ...base, closed: true, openBlockers: ['#1'] }).state).toBe('done')
    expect(storyState({ ...base, token: 'dropped' }).state).toBe('dropped')
  })

  it('reads a blocker-free story with only closed blockers as ready', () => {
    expect(storyState({ ...base, openBlockers: [] }).state).toBe('ready')
  })
})

describe('storyState: deferred', () => {
  const marker = { status: 'deferred' as const, reason: null, until: '2026-11-01' }

  it('reads deferred before the until date', () => {
    expect(storyState({ ...base, marker })).toEqual({ state: 'deferred', reason: 'until 2026-11-01', expiresAt: new Date(2026, 10, 2).getTime() })
  })

  it('stays deferred through the whole until day in local time and reads ready from the next local midnight', () => {
    expect(storyState({ ...base, marker, now: new Date(2026, 10, 1, 20) }).state).toBe('deferred')
    expect(storyState({ ...base, marker, now: new Date(2026, 10, 2, 0, 1) }).state).toBe('ready')
  })

  it('falls through to ready after the until date', () => {
    expect(storyState({ ...base, marker, now: new Date(2026, 10, 2, 0, 1) })).toEqual({ state: 'ready', reason: null })
  })

  it('falls through to blocked after the until date when a blocker is open', () => {
    expect(storyState({ ...base, marker, openBlockers: ['#3'], now: new Date(2026, 10, 2, 0, 1) }).state).toBe('blocked')
  })
})

describe('storyState: stale (INBOX-5)', () => {
  const DAY = 24 * 60 * 60 * 1000
  const confirmedDaysAgo = (days: number) => ({ status: 'ready' as const, reason: null, until: null, confirmedAt: new Date(NOW.getTime() - days * DAY).toISOString() })

  it('reads stale when a ready story was confirmed 4 days ago and stale_after is 3d', () => {
    expect(storyState({ ...base, marker: confirmedDaysAgo(4), staleAfterMs: 3 * DAY })).toMatchObject({ state: 'stale', reason: null, staleFrom: 'ready' })
  })

  it('reads ready for the same story when stale_after is 14d', () => {
    expect(storyState({ ...base, marker: confirmedDaysAgo(4), staleAfterMs: 14 * DAY })).toEqual({ state: 'ready', reason: null, expiresAt: NOW.getTime() + 10 * DAY + 1 })
  })

  it('falls back to the issue createdAt when there is no confirmedAt', () => {
    const createdAt = new Date(NOW.getTime() - 4 * DAY).toISOString()
    expect(storyState({ ...base, createdAt, staleAfterMs: 3 * DAY }).state).toBe('stale')
    expect(storyState({ ...base, createdAt, staleAfterMs: 14 * DAY }).state).toBe('ready')
  })

  it('prefers confirmedAt over createdAt: an old issue confirmed yesterday is not stale', () => {
    const createdAt = new Date(NOW.getTime() - 40 * DAY).toISOString()
    expect(storyState({ ...base, createdAt, marker: confirmedDaysAgo(1), staleAfterMs: 3 * DAY }).state).toBe('ready')
  })

  it('never reads stale with neither timestamp', () => {
    expect(storyState({ ...base, staleAfterMs: 3 * DAY }).state).toBe('ready')
  })

  it('reads ready at exactly stale_after and stale one millisecond later', () => {
    const at = (ageMs: number) => ({ status: 'ready' as const, reason: null, until: null, confirmedAt: new Date(NOW.getTime() - ageMs).toISOString() })
    expect(storyState({ ...base, marker: at(3 * DAY), staleAfterMs: 3 * DAY }).state).toBe('ready')
    expect(storyState({ ...base, marker: at(3 * DAY + 1), staleAfterMs: 3 * DAY }).state).toBe('stale')
  })

  it('turns a needs-input and a blocked story stale and keeps their reason', () => {
    const createdAt = new Date(NOW.getTime() - 5 * DAY).toISOString()
    expect(storyState({ ...base, createdAt, staleAfterMs: 3 * DAY, questions: ['Which DB?'] })).toMatchObject({ state: 'stale', reason: 'Which DB?', staleFrom: 'needs-input' })
    expect(storyState({ ...base, createdAt, staleAfterMs: 3 * DAY, openBlockers: ['#4'] })).toMatchObject({ state: 'stale', reason: 'after #4', staleFrom: 'blocked' })
  })

  it('leaves active, deferred, done and dropped stories alone however old', () => {
    const createdAt = new Date(NOW.getTime() - 30 * DAY).toISOString()
    const input = { ...base, createdAt, staleAfterMs: 3 * DAY }
    expect(storyState({ ...input, active: true }).state).toBe('active')
    expect(storyState({ ...input, closed: true }).state).toBe('done')
    expect(storyState({ ...input, token: 'dropped' }).state).toBe('dropped')
    expect(storyState({ ...input, marker: { status: 'deferred', reason: null, until: '2026-12-01' } }).state).toBe('deferred')
  })
})
