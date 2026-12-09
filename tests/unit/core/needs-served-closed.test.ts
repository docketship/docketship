// docketship#4067: a needs-you card leaves the section when its issue or PR is closed or merged: by the row's own facts (a closed issue whose thread ended silent), or by what the hub read
// from GitHub for it (the mirror had missed the close). Each served card carries when GitHub was last checked for it.
import { describe, expect, it } from 'vitest'
import { withServedNeeds } from '../../../src/core/needs-served.js'
import type { Presentation, Row } from '../../../src/core/model.js'

type ServedRow = Pick<Row, 'key' | 'kind' | 'repo' | 'presentation' | 'state'>
const decision = { question: 'Is this still needed?', why: 'w', options: [], pick: 'answer' } as unknown as NonNullable<Presentation['decision']>
const card = (key: string, kind: Row['kind'], facts: unknown, state: unknown = { kind: 'idle', facts, t3: 'ok' }): ServedRow =>
  ({ key, kind, repo: 'o/r', state, presentation: { section: 'needs-you', need: 'answer', label: 'x', actions: [{ op: 'open' }], decision } as unknown as Presentation }) as unknown as ServedRow
const NOW = '2026-11-24T12:00:00.000Z'
const MIN = 60_000
const sectionOf = (rows: ServedRow[]): string[] => rows.map((r) => r.presentation.section)

describe('a card whose row facts read closed', () => {
  it('leaves needs-you when its thread ended silent on a closed issue (#1730)', () => {
    const closedBusy = card('story:o/r#1730', 'story', { kind: 'closed', how: 'done', reviewItems: [] }, { kind: 'busy', work: { kind: 'ended', ending: { kind: 'silent' } }, facts: { kind: 'closed', how: 'done', reviewItems: [] } })
    const [row] = withServedNeeds([closedBusy], [closedBusy])
    expect(row!.presentation.section).toBe('done')
    expect(row!.presentation.decision).toBeUndefined()
    expect(row!.presentation.label).toMatch(/closed/i)
  })
  it('keeps a closed issue that still has review items for the owner to accept', () => {
    const items = card('story:o/r#9', 'story', { kind: 'closed', how: 'done', reviewItems: [{ text: 'a', referencePath: null }] })
    expect(sectionOf(withServedNeeds([items], [items]))).toEqual(['needs-you'])
  })
})

describe('a card GitHub reports closed', () => {
  const live = (state: 'open' | 'closed' | 'merged', agoMin = 2) => new Map([['story:o/r#2290', { state, checkedAt: new Date(Date.parse(NOW) - agoMin * MIN).toISOString() }], ['pr:o/r#7', { state, checkedAt: new Date(Date.parse(NOW) - agoMin * MIN).toISOString() }]])
  const story = card('story:o/r#2290', 'story', { kind: 'needs-owner', need: 'answer', detail: 'Owner-only: owner-done-when' })
  const pr = card('pr:o/r#7', 'pr', { kind: 'needs-review', holds: ['touches infra/**'] })

  it('drops a closed issue and a merged or closed PR from needs-you', () => {
    expect(sectionOf(withServedNeeds([story, pr], [story, pr], live('closed')))).toEqual(['done', 'done'])
    expect(sectionOf(withServedNeeds([story, pr], [story, pr], live('merged')))).toEqual(['done', 'done'])
  })
  it('keeps an open card and stamps when GitHub was checked for it', () => {
    const rows = withServedNeeds([story, pr], [story, pr], live('open', 3))
    expect(sectionOf(rows)).toEqual(['needs-you', 'needs-you'])
    expect((rows[0] as unknown as { checkedAt?: string }).checkedAt).toBe('2026-11-24T11:57:00.000Z')
  })
  it('stamps nothing for a card the hub has not checked', () => {
    expect('checkedAt' in (withServedNeeds([story], [story], new Map())[0] as object)).toBe(false)
  })
})

// docketship#4512: the card of a closed story whose post-merge run escalated is the question the story is parked with; the story is closed on GitHub and the card stays.
describe('a card of a closed story with an escalated post-merge question', () => {
  const live = new Map([['story:o/r#4512', { state: 'closed' as const, checkedAt: NOW }]])
  const ask = card('story:o/r#4512', 'story', { kind: 'needs-owner', need: 'answer', detail: 'Should a thread find why the post-merge check failed?', onClosed: true })
  const plain = card('story:o/r#4513', 'story', { kind: 'needs-owner', need: 'answer', detail: 'Is this still needed?' })

  it('stays in needs-you when GitHub reports its issue closed', () => {
    expect(sectionOf(withServedNeeds([ask], [ask], live))).toEqual(['needs-you'])
  })
  it('still lets a card with no such flag leave when GitHub reports its issue closed', () => {
    const plainLive = new Map([['story:o/r#4513', { state: 'closed' as const, checkedAt: NOW }]])
    expect(sectionOf(withServedNeeds([plain], [plain], plainLive))).toEqual(['done'])
  })
})
