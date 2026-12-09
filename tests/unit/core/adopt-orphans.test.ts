// reqts/adopt-orphan-issues.md: the pure orphan read and the pick of the `adopt-orphan` launch rule.
import { describe, expect, it } from 'vitest'
import { ADOPT_ORPHAN_TEXT, adoptOrphanText, orphansOf, pickAdoptOrphans, type AdoptOrphanInput, type OrphanIssue } from '../../../src/core/adopt-orphans.ts'
import type { AutomationRecord, Row } from '../../../src/core/model.ts'

const REPO = 'acme/widgets'
const ref = (n: number): string => `${REPO}#${n}`
const issue = (n: number, over: Partial<OrphanIssue> = {}): OrphanIssue => ({ key: `story:${REPO}#${n}`, repo: REPO, number: n, kind: 'story', state: 'open', labels: [], children: [], ...over })
const epic = (n: number, childNumbers: number[], over: Partial<OrphanIssue> = {}): OrphanIssue =>
  issue(n, { key: `epic:${REPO}#${n}`, kind: 'epic', labels: ['epic'], children: childNumbers.map((c) => ({ ref: ref(c), state: 'open' as const })), ...over })
const numbersOf = (issues: readonly OrphanIssue[]): number[] => orphansOf(issues).map((i) => i.number)

describe('orphansOf', () => {
  it('names an open story that no open epic lists, and not the epic child', () => {
    expect(numbersOf([epic(1, [2]), issue(2), issue(3)])).toEqual([3])
  })

  it('names an on-hold orphan', () => {
    expect(numbersOf([epic(1, []), issue(3, { labels: ['on-hold'] })])).toEqual([3])
  })

  it('leaves out a bug, a standing issue, an epic and a closed issue', () => {
    const issues = [epic(1, []), issue(2, { labels: ['bug'] }), issue(3, { labels: ['Standing'] }), epic(4, []), issue(5, { state: 'closed' })]
    expect(numbersOf(issues)).toEqual([])
  })

  it('counts a task listed by a listed story as a member, and a child of a closed epic as an orphan', () => {
    const closedEpic = epic(10, [11], { state: 'closed' })
    expect(numbersOf([epic(1, [2]), issue(2, { children: [{ ref: ref(3), state: 'open' }] }), issue(3), closedEpic, issue(11)])).toEqual([11])
  })

  it('counts a child of an open epic in another repo of the listing, by its full ref', () => {
    const elsewhere = issue(7, { repo: 'acme/other', key: 'story:acme/other#7' })
    expect(numbersOf([epic(1, [7]), elsewhere])).toEqual([7])
  })
})

const rowOf = (n: number, over: Record<string, unknown> = {}): Row =>
  ({ key: `story:${REPO}#${n}`, kind: 'story', repo: REPO, state: { kind: 'idle', t3: 'ok', facts: { kind: 'ready' } }, ...over }) as unknown as Row
const record = (n: number): AutomationRecord => ({ threadId: `story:${REPO}#${n}`, rule: 'adopt-orphan', key: `story:${REPO}#${n}`, value: 'launched', at: '2026-11-18T10:00:00.000Z' }) as AutomationRecord
const pick = (over: Partial<AdoptOrphanInput> = {}) =>
  pickAdoptOrphans({ issues: [issue(3)], rows: [rowOf(3)], automation: [], queued: () => false, gated: () => true, ...over })

describe('pickAdoptOrphans', () => {
  it('picks an idle orphan row, and an on-hold one', () => {
    expect(pick()).toEqual([{ key: `story:${REPO}#3`, group: `story:${REPO}#3` }])
    const held = rowOf(4, { state: { kind: 'idle', t3: 'ok', facts: { kind: 'held', why: { code: 'on-hold-label' } } } })
    expect(pick({ issues: [issue(4, { labels: ['on-hold'] })], rows: [held] })).toEqual([{ key: `story:${REPO}#4`, group: `story:${REPO}#4` }])
  })

  it('skips a member, a busy row, a non-story row, a queued row, an ungated repo and a recorded issue', () => {
    expect(pick({ issues: [epic(1, [3]), issue(3)] })).toEqual([])
    expect(pick({ rows: [rowOf(3, { state: { kind: 'busy', t3: 'ok', work: { kind: 'working' }, facts: { kind: 'ready' } } })] })).toEqual([])
    expect(pick({ rows: [rowOf(3, { kind: 'pr' })] })).toEqual([])
    expect(pick({ queued: () => true })).toEqual([])
    expect(pick({ gated: () => false })).toEqual([])
    expect(pick({ automation: [record(3)] })).toEqual([])
  })

  it('ignores another issue\'s record and an orphan with no row', () => {
    expect(pick({ automation: [record(9)] })).toHaveLength(1)
    expect(pick({ rows: [] })).toEqual([])
  })

  it('asks the thread on an unlabelled parent to confirm it on GitHub, to link by sub-issue and to keep every parent link', () => {
    const text = adoptOrphanText({ key: `story:${REPO}#3`, group: `story:${REPO}#2`, parent: ref(2) })
    expect(text).toContain('First read this issue\'s parent on GitHub')
    expect(text).toContain('add it as a GitHub sub-issue of the open epic')
    expect(text).toContain('Never remove or replace a parent link.')
    expect(text).toContain('already has a parent, which is then a closed one, link nothing')
    expect(text).toContain('a line under an epic\'s ## Stories does not count')
    expect(text).toContain('if it is a bug or labelled `standing`')
  })

  describe('open issues under one parent that lacks the `epic` label', () => {
    const parent = (childNumbers: number[], over: Partial<OrphanIssue> = {}): OrphanIssue =>
      issue(2, { children: childNumbers.map((c) => ({ ref: ref(c), state: 'open' as const })), ...over })
    const subs = [issue(3), issue(4), issue(5)]
    const rows = [2, 3, 4, 5].map((n) => rowOf(n))
    const keyOf = (n: number): string => `story:${REPO}#${n}`
    const group = (over: Partial<AdoptOrphanInput> = {}) => pick({ issues: [...subs, parent([3, 4, 5])], rows, ...over }).map((p) => p.key)
    const busy = (n: number): Row => rowOf(n, { state: { kind: 'busy', t3: 'ok', work: { kind: 'working' }, facts: { kind: 'ready' } } })

    it('picks the lowest-numbered sub-issue alone, with its parent, and names the parent as the group', () => {
      expect(pick({ issues: [...subs, parent([3, 4, 5])], rows })).toEqual([{ key: keyOf(3), group: keyOf(2), parent: ref(2) }])
    })

    it('picks the parent when no sub-issue can launch', () => {
      expect(pick({ issues: [...subs, parent([3, 4, 5])], rows: [rowOf(2), busy(3), busy(4), busy(5)] })).toEqual([{ key: keyOf(2), group: keyOf(2) }])
    })

    it('stops a group at a closed parent, so an open parent under it heads its own group', () => {
      const middle = issue(3, { children: [{ ref: ref(4), state: 'open' }] })
      expect(pick({ issues: [middle, issue(4), parent([3], { state: 'closed' })], rows })).toEqual([{ key: keyOf(4), group: keyOf(3), parent: ref(3) }])
    })

    it('picks the lowest-numbered pickable sub-issue, past a busy one and under a parent that is no orphan', () => {
      expect(group({ issues: [issue(5), issue(4), issue(3), parent([3, 4, 5], { labels: ['bug'] })] })).toEqual([keyOf(3)])
      expect(group({ rows: [busy(2), busy(3), rowOf(4), rowOf(5)] })).toEqual([keyOf(4)])
    })

    it('picks none once any member has a record, a closed sub-issue and the parent included', () => {
      expect(group({ automation: [record(2)] })).toEqual([])
      expect(group({ automation: [record(4)] })).toEqual([])
      expect(group({ issues: [issue(3, { state: 'closed' }), issue(4), issue(5), parent([3, 4, 5])], automation: [record(3)] })).toEqual([])
    })

    it('picks none when a record names the group, after the member it launched on left the list', () => {
      expect(group({ issues: [issue(4), issue(5), parent([4, 5])], automation: [{ ...record(3), key: keyOf(2) }] })).toEqual([])
    })

    it('picks none while a member waits in the start queue', () => {
      expect(group({ queued: (key) => key === keyOf(4) })).toEqual([])
    })

    it('groups a task under a sub-issue with the topmost parent', () => {
      expect(group({ issues: [issue(3, { children: [{ ref: ref(4), state: 'open' }] }), issue(4), parent([3])] })).toEqual([keyOf(3)])
    })

    it('gives each sub-issue of a closed parent its own pick, since no message names that parent', () => {
      expect(group({ issues: [...subs, parent([3, 4, 5], { state: 'closed' })] })).toEqual([keyOf(3), keyOf(4), keyOf(5)])
    })

    it('picks none under a parent that closed after its group launched', () => {
      const closed = parent([3, 4, 5], { state: 'closed' })
      expect(group({ issues: [issue(4), issue(5), closed], automation: [{ ...record(3), key: keyOf(2) }] })).toEqual([])
      expect(group({ issues: [...subs, closed], automation: [record(2)] })).toEqual([])
    })

    it('picks none after a parent reopens over a group that launched while it was closed', () => {
      const middle = issue(3, { children: [{ ref: ref(4), state: 'open' }] })
      expect(group({ issues: [middle, issue(4), parent([3])], automation: [{ ...record(9), key: keyOf(3) }] })).toEqual([])
    })

    it('leaves an issue outside the group its own pick', () => {
      expect(group({ issues: [parent([3]), issue(3), issue(4), issue(5)] })).toEqual([keyOf(3), keyOf(4), keyOf(5)])
    })
  })

  it('carries the instruction text of the spec', () => {
    expect(ADOPT_ORPHAN_TEXT).toContain('This issue belongs to no epic.')
    expect(ADOPT_ORPHAN_TEXT).toContain('Do not change the issue\'s other labels or start building it.')
  })

  it('asks for a GitHub sub-issue link and offers no ## Stories line in its place', () => {
    expect(ADOPT_ORPHAN_TEXT).toContain('Add it as a GitHub sub-issue of the open epic in this repo whose goal it serves')
    expect(ADOPT_ORPHAN_TEXT).toContain('link the issue under it as a GitHub sub-issue')
    // The one mention of the list says it links nothing.
    expect(ADOPT_ORPHAN_TEXT.split('## Stories')).toHaveLength(2)
    expect(ADOPT_ORPHAN_TEXT).toContain('(a line under an epic\'s ## Stories does not count)')
  })
})
