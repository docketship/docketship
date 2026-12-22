// docketship#3486: the home's "Why isn't it live?" card. `whyLive` walks each epic's blockedBy edges to the first item that waits on nothing and turns that item's facts into a track, a sentence and
// one button. The facts below are copied from the rows of 2026-11-13: PR #3462 red on done-when, PR #3455 with a spent merge sha, story #3311 held, and a needs-owner story.
import { describe, expect, it } from 'vitest'
import { causeOf, whyLive, type WhyEpic, type WhyItem } from '../../../src/core/why-live.js'

const R = 'docketship/docketship'
const ref = (n: number): string => `${R}#${n}`
const epic = (n: number, name: string, stories: number[]): WhyEpic => ({ ref: ref(n), name, stories: stories.map(ref) })
const item = (n: number, title: string, rest: Partial<WhyItem> & Pick<WhyItem, 'facts'>): WhyItem => ({ ref: ref(n), title, blockedBy: [], pr: null, ...rest })

describe('whyLive blocker sentences', () => {
  it('names the failing check, the first line of its output and the conflict base for PR #3462, with the chain from #3452', () => {
    const items = [
      item(3452, 'Runway card', { blockedBy: [ref(3448)], facts: { kind: 'idle' } }),
      item(3448, 'Runway accounts', { pr: ref(3462), facts: { kind: 'red', checks: [{ name: 'done-when', line: 'GET: command not found (cmd item 1 in #3448)' }], conflict: { base: 'develop' } } }),
    ]
    const [line] = whyLive([epic(3312, 'Runway', [3452])], items)
    expect(line).toMatchObject({
      epic: { ref: ref(3312), name: 'Runway' },
      ref: ref(3452),
      title: 'Runway card',
      chain: 'waits on #3448 → PR #3462',
      sentence: 'done-when red: GET: command not found (cmd item 1 in #3448). Also conflicts with develop.',
      // The owner, 2026-11-16: Fix first; the thread, a new thread and a retry follow when the row offers no Fix.
      button: { op: 'fix', label: 'Fix' },
      tone: 'stuck',
      targets: [`pr:${ref(3462)}`, `story:${ref(3448)}`],
    })
    expect(line?.track).toEqual(['done', 'done', 'done', 'bad', 'todo', 'todo'])
  })

  it('names the base of a conflict with every check green, and offers Rebase', () => {
    const [line] = whyLive([epic(1, 'Home', [3461])], [item(3461, 'options press real actions', { pr: ref(3471), facts: { kind: 'red', checks: [], conflict: { base: 'develop' } } })])
    expect(line).toMatchObject({ sentence: 'Conflicts with develop.', button: { op: 'fix', label: 'Rebase' }, tone: 'stuck' })
  })

  it('names an unnamed conflict base as "its base" and the missing sha as nothing', () => {
    const [a] = whyLive([epic(1, 'Home', [1])], [item(1, 'x', { pr: ref(2), facts: { kind: 'red', checks: [], conflict: { base: null } } })])
    expect(a?.sentence).toBe('Conflicts with its base.')
    const [b] = whyLive([epic(1, 'Home', [1])], [item(1, 'x', { pr: ref(2), facts: { kind: 'merge-refused', sha: null, tries: null, reason: 'has checks failing' } })])
    expect(b?.sentence).toBe('The hub stopped retrying the merge: has checks failing.')
  })

  it('names the refusal, the sha and the number of tries for a spent merge sha, and offers Retry merge', () => {
    const [line] = whyLive([epic(1, 'Home', [3461])], [item(3461, 'options press real actions', { pr: ref(3455), facts: { kind: 'merge-refused', sha: 'e8ab45f', tries: 3, reason: 'done-when was still red' } })])
    expect(line).toMatchObject({ sentence: 'The hub stopped retrying the merge at e8ab45f after 3 tries: done-when was still red.', button: { op: 'merge-now', label: 'Retry merge' }, tone: 'stuck' })
    expect(line?.track).toEqual(['done', 'done', 'done', 'done', 'bad', 'todo'])
  })

  it('leaves the tries out when the hub holds no count', () => {
    const [line] = whyLive([epic(1, 'Home', [3461])], [item(3461, 'x', { pr: ref(3455), facts: { kind: 'merge-refused', sha: 'e8ab45f', tries: null, reason: 'has checks failing' } })])
    expect(line?.sentence).toBe('The hub stopped retrying the merge at e8ab45f: has checks failing.')
  })

  it('names who set a hold and when, and offers Release hold, in the amber tone', () => {
    const [line] = whyLive([epic(2, 'Public', [3311])], [item(3311, 'release', { facts: { kind: 'held', by: 'alex', at: '2026-11-13T08:00:00Z', reason: 'on-hold label' } })])
    expect(line).toMatchObject({ sentence: 'On hold by alex since 13 Nov.', button: { op: 'release', label: 'Release hold' }, tone: 'you' })
    expect(line?.track).toEqual(['wait', 'todo', 'todo', 'todo', 'todo', 'todo'])
  })

  // docketship#3494: a marker hold's reason follows its stamp.
  it('keeps a marker hold\'s reason after the actor and day', () => {
    const [line] = whyLive([epic(2, 'Public', [3311])], [item(3311, 'release', { facts: { kind: 'held', by: 'alex', at: '2026-11-13T08:00:00Z', reason: 'waiting on legal' } })])
    expect(line?.sentence).toBe('On hold by alex since 13 Nov: waiting on legal.')
  })

  it('falls back to the hold reason when the hub names no actor or time', () => {
    const [line] = whyLive([epic(2, 'Public', [3311])], [item(3311, 'release', { facts: { kind: 'held', by: null, at: null, reason: 'external: waiting on the partner' } })])
    expect(line?.sentence).toBe('On hold: external: waiting on the partner.')
  })

  it('names the first sentence of an open question and offers Answer', () => {
    const [line] = whyLive([epic(3, 'Wall', [3500])], [item(3500, 'frame layout', { facts: { kind: 'question', text: 'Which repos get the new check? The second option adds a column.' } })])
    expect(line).toMatchObject({ sentence: 'Open question: Which repos get the new check?', button: { op: 'answer', label: 'Answer' }, tone: 'you' })
  })

  it('reads a moving item as blue with nothing to do, and places its step on the track', () => {
    const [line] = whyLive([epic(4, 'Wall', [3324])], [item(3324, 'frame layout', { facts: { kind: 'moving', step: 'build', text: 'Thread building, 41 min in, last push 6 min ago.' } })])
    expect(line).toMatchObject({ sentence: 'Thread building, 41 min in, last push 6 min ago.', button: null, tone: 'moving' })
    expect(line?.track).toEqual(['done', 'now', 'todo', 'todo', 'todo', 'todo'])
  })
})

describe('whyLive walk', () => {
  it('skips a finished story: the first story the items hold leads the epic', () => {
    const lines = whyLive([epic(1, 'Home', [1, 2])], [item(2, 'second', { facts: { kind: 'question', text: 'Q?' } })])
    expect(lines.map((l) => l.ref)).toEqual([ref(2)])
  })

  it('leaves out an epic with no unfinished story with a thread, a PR or a hold', () => {
    expect(whyLive([epic(1, 'Home', [1])], [item(1, 'idle', { facts: { kind: 'idle' } })])).toEqual([])
  })

  it('stops a blockedBy cycle at the first repeated item', () => {
    const items = [item(1, 'a', { blockedBy: [ref(2)], facts: { kind: 'idle' } }), item(2, 'b', { blockedBy: [ref(1)], facts: { kind: 'held', by: null, at: null, reason: 'marker' } })]
    const lines = whyLive([epic(9, 'Loop', [1])], items)
    expect(lines).toHaveLength(1)
    expect(lines[0]?.chain).toBe('waits on #2')
  })

  it('walks several hops and names each', () => {
    const items = [
      item(1, 'a', { blockedBy: [ref(2)], facts: { kind: 'idle' } }),
      item(2, 'b', { blockedBy: [ref(3)], facts: { kind: 'idle' } }),
      item(3, 'c', { facts: { kind: 'held', by: 'alex', at: null, reason: 'x' } }),
    ]
    expect(whyLive([epic(9, 'Chain', [1])], items)[0]?.chain).toBe('waits on #2 → #3')
  })

  it('orders the lines stuck, then needs you, then moving', () => {
    const items = [
      item(10, 'moving', { facts: { kind: 'moving', step: 'PR', text: 'x' } }),
      item(11, 'you', { facts: { kind: 'question', text: 'Q?' } }),
      item(12, 'stuck', { pr: ref(99), facts: { kind: 'red', checks: [{ name: 'lint', line: null }], conflict: null } }),
    ]
    const lines = whyLive([epic(1, 'A', [10]), epic(2, 'B', [11]), epic(3, 'C', [12])], items)
    expect(lines.map((l) => l.tone)).toEqual(['stuck', 'you', 'moving'])
  })
})





// docketship#5083: a stalled epic carries one cause, read from the facts of the item it waits on.
describe('the cause of a stalled line', () => {
  const red = { kind: 'red' as const, checks: [{ name: 'test-app', line: null }], conflict: null }
  it('is ci-red for a failing check, conflict for a conflict with no failing check, and ci-red for a red PR that names neither', () => {
    expect(causeOf(red, false)).toBe('ci-red')
    expect(causeOf({ kind: 'red', checks: [], conflict: { base: 'develop' } }, false)).toBe('conflict')
    expect(causeOf({ kind: 'red', checks: [{ name: 'test-app', line: null }], conflict: { base: 'develop' } }, false)).toBe('ci-red')
    expect(causeOf({ kind: 'red', checks: [], conflict: null }, false)).toBe('ci-red')
  })
  // Live, 2026-12-22: Retry CI on a PR red only on `moscow-review` pushed an empty commit, which moved the head and made the review stale again.
  it('is review for a red PR whose only failing check is moscow-review, since a rerun cannot clear a review', () => {
    expect(causeOf({ kind: 'red', checks: [{ name: 'moscow-review', line: null }], conflict: null }, false)).toBe('review')
    expect(causeOf({ kind: 'red', checks: [{ name: 'MoSCoW-Review', line: null }], conflict: null }, false)).toBe('review')
    expect(causeOf({ kind: 'red', checks: [{ name: 'moscow-review', line: null }, { name: 'test-app', line: null }], conflict: null }, false)).toBe('ci-red')
    expect(causeOf({ kind: 'red', checks: [{ name: 'moscow-review', line: null }], conflict: { base: 'develop' } }, false)).toBe('ci-red')
  })
  it('is held for a merge the hub stopped, and waiting when the first story waits on another item', () => {
    expect(causeOf({ kind: 'merge-refused', sha: 'abc1234', tries: 3, reason: 'floor' }, false)).toBe('held')
    expect(causeOf(red, true)).toBe('waiting')
  })
  it('is null for a question, a review and a moving item', () => {
    expect(causeOf({ kind: 'question', text: 'Which?' }, false)).toBeNull()
    expect(causeOf({ kind: 'review', holds: ['x'] }, false)).toBeNull()
    expect(causeOf({ kind: 'moving', step: 'CI', text: 'Checks are running.' }, false)).toBeNull()
  })
  it('sets cause on each line: stuck lines carry one, a line that needs the owner carries none', () => {
    const lines = whyLive(
      [epic(1, 'one', [10]), epic(2, 'two', [20]), epic(3, 'three', [30, 31])],
      [item(10, 'red', { pr: ref(11), facts: red }), item(20, 'ask', { facts: { kind: 'question', text: 'Which one?' } }), item(30, 'blocked', { blockedBy: [ref(31)], facts: { kind: 'idle' } }), item(31, 'blocker', { facts: red })],
    )
    expect(Object.fromEntries(lines.map((l) => [l.epic.name, l.cause]))).toEqual({ one: 'ci-red', two: null, three: 'waiting' })
  })
})
