// docketship#56: a PR card and the card of the story it closes sit next to each other in the review queue.
import { describe, expect, it } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { reviewQueue } from '../../src/core/needs-matrix.js'

const row = (key: string, updatedAt: string, extra: Partial<AttentionRow> = {}, need = 'answer'): AttentionRow => ({
  key, kind: key.split(':')[0], repo: 'acme/app', title: key, url: null, updatedAt, threadUrl: null,
  presentation: { need, label: 'Waiting on owner', primary: 'settle', actions: [{ op: 'settle' }], decision: { question: `Question for ${key}`, why: 'w', options: [{ op: 'settle', label: 'Settle', outcome: 'o' }] } },
  ...extra,
} as unknown as AttentionRow)

const STORY = row('story:acme/app#25', '2026-12-01T08:00:00Z')
const OTHER = row('story:acme/app#30', '2026-12-05T08:00:00Z')
const PR = row('pr:acme/app#44', '2026-12-09T08:00:00Z', { closes: ['acme/app#25'] })
const keys = (rows: AttentionRow[]): Array<string | undefined> => reviewQueue(rows, {}).map((q) => q.row.key)

describe('the review queue puts a PR card directly after the card of the story it closes (docketship#56)', () => {
  it('moves the PR card up from behind an unrelated card', () => {
    expect(keys([PR, OTHER, STORY])).toEqual(['story:acme/app#25', 'pr:acme/app#44', 'story:acme/app#30'])
  })

  it('leaves the PR card where the sort put it when its story has no card in the queue', () => {
    expect(keys([PR, OTHER])).toEqual(['story:acme/app#30', 'pr:acme/app#44'])
  })

  it('reads a closes entry written as an object, and a story key with a different case', () => {
    const pr = row('pr:acme/app#44', '2026-12-09T08:00:00Z', { closes: [{ ref: 'Acme/App#25' }] })
    expect(keys([pr, OTHER, STORY])).toEqual(['story:acme/app#25', 'pr:acme/app#44', 'story:acme/app#30'])
  })

  it('keeps a fix PR at the end of the queue', () => {
    const fix = row('pr:acme/app#45', '2026-12-09T08:00:00Z', { closes: ['acme/app#25'] }, 'fix')
    expect(keys([fix, OTHER, STORY])).toEqual(['story:acme/app#25', 'story:acme/app#30', 'pr:acme/app#45'])
  })

  it('lists two PRs of one story in their own order right after the story', () => {
    const later = row('pr:acme/app#46', '2026-12-10T08:00:00Z', { closes: ['acme/app#25'] })
    expect(keys([later, PR, OTHER, STORY])).toEqual(['story:acme/app#25', 'pr:acme/app#44', 'pr:acme/app#46', 'story:acme/app#30'])
  })
})
