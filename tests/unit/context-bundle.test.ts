// INBOX-11 (reqts/thread-on-this.md): the context bundle's history part and the 2 KB first message.
import { describe, expect, it } from 'vitest'
import { neighborKeys, renderBundle, threadMessage, type HistoryThread } from '../../src/templates/context-bundle.js'
import type { ActionTarget as WorkOption } from '../../packages/hub/src/rows/action-target.js'

const story: WorkOption = {
  id: 'example-owner/docketship#30',
  project: '/tmp/docketship',
  rung: 'story',
  parentId: 'example-owner/docketship#6',
  epicUrl: 'https://github.com/example-owner/docketship/issues/6',
  title: 'Every row offers Thread on this',
  status: 'active',
  goal: null,
  blockedBy: ['example-owner/docketship#22'],
  url: 'https://github.com/example-owner/docketship/issues/30',
}

const thread = (n: number, text: string | null = `final message ${n}`): HistoryThread => ({
  threadId: `thread-${String(n).padStart(2, '0')}`,
  title: `Earlier thread ${n}`,
  finalText: text,
})

describe('history part of the context bundle', () => {
  it('gives a story with five settled threads three full entries and two listed ones', () => {
    const history = [1, 2, 3, 4, 5].map((n) => thread(n))
    const text = renderBundle(story, 'thread', history, { exit: false })
    for (const n of [1, 2, 3]) expect(text).toContain(`- thread-0${n} "Earlier thread ${n}": final message ${n}`)
    for (const n of [4, 5]) {
      expect(text).toContain(`- thread-0${n} "Earlier thread ${n}"`)
      expect(text).not.toContain(`final message ${n}`)
    }
    expect(text.split('\n').filter((l) => l.startsWith('- thread-'))).toHaveLength(5)
  })

  it('cuts each excerpt to 500 characters', () => {
    const text = renderBundle(story, 'start', [thread(1, 'x'.repeat(900))], { exit: false })
    const line = text.split('\n').find((l) => l.startsWith('- thread-01')) ?? ''
    expect(line.endsWith('…')).toBe(true)
    expect(line.split(': ')[1]?.length).toBe(500)
  })

  it('lists at most ten earlier threads beyond the three full entries', () => {
    const history = Array.from({ length: 20 }, (_, i) => thread(i + 1))
    const listed = renderBundle(story, 'start', history, { exit: false }).split('\n').filter((l) => l.startsWith('- thread-'))
    expect(listed).toHaveLength(13)
  })

  // #336: a `dk.<subject>.<uuid>` id is 3 + 52 + 1 + 36 = 92 bytes here, past the old 48-byte cap.
  const dkId = `dk.${'s'.repeat(52)}.123e4567-e89b-12d3-a456-426614174000`

  it('prints a dk. thread id whole in a full-excerpt line and in an Earlier line', () => {
    const history = [thread(1), thread(2), thread(3), thread(4)].map((t, i) => (i === 0 || i === 3 ? { ...t, threadId: dkId } : t))
    const lines = renderBundle(story, 'start', history, { exit: false }).split('\n')
    expect(lines).toContain(`- ${dkId} "Earlier thread 1": final message 1`)
    expect(lines).toContain(`- ${dkId} "Earlier thread 4"`)
  })

  it('leaves a plain UUID thread id unchanged', () => {
    const uuid = '123e4567-e89b-12d3-a456-426614174000'
    const text = renderBundle(story, 'start', [{ ...thread(1), threadId: uuid }], { exit: false })
    expect(text.split('\n')).toContain(`- ${uuid} "Earlier thread 1": final message 1`)
  })
})

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

describe('code point cuts (INBOX-11 review)', () => {
  it('leaves no lone surrogate when a title of 98 x and two emoji is cut', () => {
    const option = { ...story, title: `${'x'.repeat(98)}😀😀` }
    for (const text of [renderBundle(option, 'thread', [], { exit: false }), threadMessage(option, [])]) expect(LONE_SURROGATE.test(text)).toBe(false)
  })

  it('leaves no lone surrogate when an excerpt of 120 y and 400 emoji is cut', () => {
    const excerpt = `${'y'.repeat(120)}${'😀'.repeat(400)}`
    const text = renderBundle(story, 'start', [thread(1, excerpt)], { exit: false })
    expect(LONE_SURROGATE.test(text)).toBe(false)
    const tight = threadMessage(story, [thread(1, excerpt), thread(2, excerpt), thread(3, excerpt)])
    expect(LONE_SURROGATE.test(tight)).toBe(false)
  })
})

describe('history keys (INBOX-11 review)', () => {
  it('joins a story to its epic as an epic key, plus its blockers as story keys', () => {
    expect(neighborKeys(story)).toEqual(['story:example-owner/docketship#22', 'epic:example-owner/docketship#6'])
  })

  it('joins a PR to its closed issues and to its base env key', () => {
    const pr: WorkOption = { ...story, id: 'pr:acme/widgets#7', kind: 'pr', baseRef: 'develop', closes: [{ id: 'acme/widgets#5', title: 'five' }] }
    expect(neighborKeys(pr)).toEqual(['story:acme/widgets#5', 'env:acme/widgets@develop'])
  })
})

describe('unavailable history (INBOX-11 review)', () => {
  it('renders "History unavailable: <reason>", distinct from no settled threads', () => {
    const text = renderBundle(story, 'start', { unavailable: 'database is locked' }, { exit: false })
    expect(text).toContain('History unavailable: database is locked')
    expect(text).not.toContain('no settled threads')
  })
})

describe('open PRs around the story (#538)', () => {
  const nearby: WorkOption = {
    ...story,
    nearbyPrs: [
      { id: 'example-owner/docketship#424', title: 'Superseded work', baseRef: 'develop', headRef: 'story/E308-422-x', draft: false, conflicting: true, relation: 'sibling', closes: ['example-owner/docketship#422'] },
      { id: 'example-owner/docketship#430', title: 'Own PR', baseRef: 'develop', headRef: 'story/E308-30-y', draft: true, conflicting: false, relation: 'names-story', closes: ['example-owner/docketship#30'] },
    ],
  }

  it('lists each PR with its state, base branch, and why it is near the story', () => {
    const text = renderBundle(nearby, 'start', [], { exit: false })
    expect(text).toContain('- Open PRs:\n  - example-owner/docketship#424 "Superseded work": conflicting, base develop, head story/E308-422-x, closes example-owner/docketship#422 (epic sibling)')
    expect(text).toContain('  - example-owner/docketship#430 "Own PR": draft, base develop, head story/E308-30-y, closes example-owner/docketship#30 (names this story)')
  })

  it('says none when the snapshot holds no open PR near the story, and prints nothing when no snapshot was read', () => {
    expect(renderBundle({ ...story, nearbyPrs: [] }, 'start', [], { exit: false })).toContain('- Open PRs: none')
    expect(renderBundle(story, 'start', [], { exit: false })).not.toContain('Open PRs')
  })

})

describe('Merge line (#818)', () => {
  it('follows the Policy line with the thread\'s own PR verdict', () => {
    const text = renderBundle({ ...story, mergeVerdict: 'held (touches infra/**)' }, 'start', [], { exit: false, policy: { merge: true, risk: 'low', decide: 'guess' } })
    expect(text).toContain('\nPolicy: merge=true risk=low decide=guess\nMerge: held (touches infra/**)\n')
  })

  it('prints allowed, and prints nothing for a row with no verdict', () => {
    expect(renderBundle({ ...story, mergeVerdict: 'allowed' }, 'start', [], { exit: false })).toContain('\nMerge: allowed\n')
    expect(renderBundle(story, 'start', [], { exit: false })).not.toContain('Merge:')
  })

})
