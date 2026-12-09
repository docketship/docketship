// reqts/needs-card-dedupe.md: the owner's queue holds one card per question (the Needs page of 2026-11-18).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { dedupeNeeds } from '../../../src/core/needs-dedupe.js'
import { ownerQueue, type AttentionRow } from '../../../src/core/attention.js'

const live = JSON.parse(readFileSync(new URL('../../fixtures/needs-live-2026-11-18.json', import.meta.url), 'utf8')) as AttentionRow[]
const keys = (rows: readonly AttentionRow[]): string[] => rows.map((r) => r.key ?? '')
const byKey = (rows: readonly AttentionRow[], key: string): AttentionRow | undefined => rows.find((r) => r.key === key)

describe('dedupeNeeds on the live fixture of 2026-11-18', () => {
  const out = dedupeNeeds(live)

  it('folds #2178 and #2179 (same question) into the older one', () => {
    expect(keys(out)).not.toContain('story:acme/prediction#2178')
    expect(byKey(out, 'story:acme/prediction#2179')?.also).toEqual(['story:acme/prediction#2178'])
  })

  it('folds the done-check on PR #2164 and story #2152 into one card', () => {
    const kept = out.filter((r) => ['pr:acme/prediction#2164', 'story:acme/prediction#2152'].includes(r.key ?? ''))
    expect(kept).toHaveLength(1)
    expect(kept[0]?.also).toHaveLength(1)
  })

  it('folds the six budget cards of one repo into one card listing the other five', () => {
    const budget = out.filter((r) => (r.presentation.decision?.question ?? '').startsWith('docketship stopped spending on this story: its hour budget ran out'))
    expect(budget).toHaveLength(1)
    expect(budget[0]?.key).toBe('story:acme/prediction#1467')
    expect(budget[0]?.also).toHaveLength(5)
  })

  it('drops #666, whose question opens "(Answered ... superseded.)"', () => {
    expect(keys(out)).not.toContain('story:acme/prediction#666')
  })

  it('leaves 65 - 1 - 1 - 5 - 1 = 57 cards, and leaves fix rows alone', () => {
    expect(live).toHaveLength(65)
    expect(out).toHaveLength(57)
    expect(out.filter((r) => r.presentation.need === 'fix')).toHaveLength(live.filter((r) => r.presentation.need === 'fix').length)
  })

  it('ownerQueue applies it, so the home count agrees', () => {
    expect(ownerQueue(live)).toHaveLength(ownerQueue(out).length)
    expect(ownerQueue(live)).toHaveLength(live.filter((r) => r.presentation.need !== 'fix').length - 8)
  })
})

describe('dedupeNeeds on small cases', () => {
  const row = (key: string, question: string, updatedAt: string, repo = 'o/r'): AttentionRow => ({ key, repo, updatedAt, presentation: { need: 'answer', decision: { question, why: '', options: [] } } })

  it('folds questions that differ only by case and whitespace, and keeps the oldest', () => {
    const out = dedupeNeeds([row('story:o/r#2', 'Ship  PR #9?', '2026-11-02'), row('story:o/r#1', 'ship pr #9?', '2026-11-01')])
    expect(keys(out)).toEqual(['story:o/r#1'])
    expect(out[0]?.also).toEqual(['story:o/r#2'])
  })

  it('keeps questions that differ by an issue number', () => {
    expect(dedupeNeeds([row('story:o/r#1', 'Merge #5?', '1'), row('story:o/r#2', 'Merge #6?', '2')])).toHaveLength(2)
  })

  it('does not fold budget cards of different repos', () => {
    const q = 'docketship stopped spending on this story: its hour budget ran out (80 of 72 hours).'
    expect(dedupeNeeds([row('story:a/x#1', q, '1', 'a/x'), row('story:b/y#2', q + 'x', '2', 'b/y')])).toHaveLength(2)
  })

  it('drops a row whose first sentence says superseded, and keeps one that says it later', () => {
    expect(dedupeNeeds([row('story:o/r#1', 'This was superseded by #4. Rest.', '1')])).toHaveLength(0)
    expect(dedupeNeeds([row('story:o/r#1', 'Pick one. The old plan was superseded.', '1')])).toHaveLength(1)
  })
})

describe('a generic question shared by unrelated stories', () => {
  it('keeps each card, since the text names no issue or PR', () => {
    const generic = (key: string): AttentionRow => ({ key, kind: 'story', repo: 'acme/app', updatedAt: '2026-11-18T08:00:00Z', presentation: { need: 'answer', label: 'x', decision: { question: 'The thread stopped without saying why. Pick it up again?', why: '', options: [] } } }) as unknown as AttentionRow
    expect(dedupeNeeds([generic('story:acme/app#1'), generic('story:acme/app#2')])).toHaveLength(2)
  })
})
