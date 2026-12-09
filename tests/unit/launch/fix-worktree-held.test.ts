// A red PR whose worktree a live thread holds with uncommitted edits gets no Fix pick (docketship#3781: on 2026-11-15 a Fix thread started in an authoring thread's checkout).
// A clean or absent worktree leaves the pick as it was.
import { describe, expect, it } from 'vitest'
import type { Row, SubjectKey } from '../../../src/core/model.js'
import { fixDecisionsOf, fixSkipNotes, PICKED_NOTE, WORKTREE_HELD_NOTE, type FixInput } from '../../../src/launch/autostart.js'
import { prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const NOW = new Date('2026-11-18T12:00:00.000Z')

const row = (): Row =>
  ({
    key: KEY,
    kind: 'pr',
    repo: REPO,
    title: KEY,
    url: 'https://github.com/x',
    state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why: ['checks'] } },
    presentation: { section: 'ready', label: 'x', actions: [] },
    annotations: {},
    hidden: false,
  }) as unknown as Row

const input = (over: Partial<FixInput> = {}): FixInput => ({
  rows: [row()],
  issues: [],
  prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: 'sha-7', headRef: 'wf-risk', title: 'Add risk workflow' })],
  policyOf: () => ({ autostart: { max: 2 } }) as never,
  maxThreads: Number.POSITIVE_INFINITY,
  queued: () => false,
  automation: [],
  launches: [],
  now: NOW,
  ...over,
})
const picks = (i: FixInput): SubjectKey[] => fixDecisionsOf(i).picks.map((p) => p.key)

describe('a red PR whose worktree a live thread holds with uncommitted edits', () => {
  it('is not picked, and its row says why', () => {
    const i = input({ worktreeHeld: () => true })
    expect(picks(i)).toEqual([])
    expect(fixSkipNotes(i).get(KEY)).toBe(WORKTREE_HELD_NOTE)
  })

  it('is asked about the PR it would launch on', () => {
    const asked: Array<[string, string]> = []
    picks(input({ worktreeHeld: (pr) => (asked.push([pr.headRef, pr.headSha ?? '']), false) }))
    expect(asked).toEqual([['wf-risk', 'sha-7']])
  })

  it('does not spend the head sha: the next tick picks it once the worktree is free', () => {
    const held = input({ worktreeHeld: () => true })
    expect(picks(held)).toEqual([])
    expect(picks({ ...held, worktreeHeld: () => false })).toEqual([KEY])
  })
})

describe('a red PR whose worktree is clean or absent', () => {
  it('is still picked when the probe reports no hold', () => {
    const i = input({ worktreeHeld: () => false })
    expect(picks(i)).toEqual([KEY])
    expect(fixSkipNotes(i).get(KEY)).toBe(PICKED_NOTE)
  })

  it('is still picked when no probe is given', () => {
    expect(picks(input())).toEqual([KEY])
  })
})
