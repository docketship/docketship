// docketship#4072: the pure half of the curator (reqts/lessons.md § Curator, step 4): the reply schema, the input hash, the FTS5 query and the dedup rule.
import { describe, expect, it } from 'vitest'
import { CuratorReplySchema, DEDUP_SCORE, curatorInputHash, ftsQuery, mergeDeltas, similarity, type CuratorInput } from '../../src/core/lesson-delta.ts'

const add = (text: string, title = text) => ({ title, text, repo: 'acme/app', paths: [] as string[] })

describe('CuratorReplySchema', () => {
  it('accepts up to three adds and refuses four', () => {
    const three = { add: [add('a one'), add('b two'), add('c three')], harmed: [] }
    expect(CuratorReplySchema.safeParse(three).success).toBe(true)
    expect(CuratorReplySchema.safeParse({ ...three, add: [...three.add, add('d four')] }).success).toBe(false)
  })
  it('refuses a text of more than 240 characters, an empty text, a text with a newline, and an add with no repo', () => {
    expect(CuratorReplySchema.safeParse({ add: [add('x'.repeat(241))], harmed: [] }).success).toBe(false)
    expect(CuratorReplySchema.safeParse({ add: [add('')], harmed: [] }).success).toBe(false)
    expect(CuratorReplySchema.safeParse({ add: [add('two\nlines')], harmed: [] }).success).toBe(false)
    expect(CuratorReplySchema.safeParse({ add: [{ title: 't', text: 'Run it', paths: [] }], harmed: [] }).success).toBe(false)
  })
})

describe('curatorInputHash', () => {
  const input: CuratorInput = { repo: 'acme/app', digest: 'd', facts: { reviewComments: [], failingChecks: ['x'] }, carried: [], candidates: [] }
  it('is the same for equal inputs and differs when the digest differs', () => {
    expect(curatorInputHash(input)).toBe(curatorInputHash({ ...input }))
    expect(curatorInputHash({ ...input, digest: 'e' })).not.toBe(curatorInputHash(input))
  })
  it('leaves the shown candidates out, so a lesson stored since the first call does not stop a replay', () => {
    expect(curatorInputHash({ ...input, candidates: [{ id: 'L-1', title: 't', text: 'Run it' }] })).toBe(curatorInputHash(input))
  })
})

describe('a reply\'s supersedes', () => {
  it('is optional on an add, and a null reads as none', () => {
    const one = (extra: Record<string, unknown>) => CuratorReplySchema.parse({ add: [{ ...add('a one'), ...extra }] }).add[0]!.supersedes
    expect(one({ supersedes: 'L-4' })).toBe('L-4')
    expect(one({ supersedes: null })).toBeUndefined()
    expect(one({})).toBeUndefined()
  })
})

describe('similarity and ftsQuery', () => {
  it('scores equal texts 1 and unrelated texts 0', () => {
    expect(similarity('Run vitest with two workers', 'run vitest with two workers')).toBe(1)
    expect(similarity('Run vitest', 'Pin the node version')).toBe(0)
  })
  it('quotes each word of the text so FTS5 reads no operator out of it', () => {
    expect(ftsQuery('Run "vitest" --maxWorkers=2 NOT this')).toBe('"Run" OR "vitest" OR "maxWorkers" OR "2" OR "NOT" OR "this"')
  })
})

describe('mergeDeltas', () => {
  const stored = [{ id: 'L-1', title: 'Run vitest with two workers', text: 'Run vitest with --maxWorkers=2 on this machine' }]
  it('turns an add at or above the dedup score into a `seen` bump, and an add below it into an insert', () => {
    const near = add('Run vitest with --maxWorkers=2 on this machine, always')
    expect(similarity(near.text, stored[0]!.text)).toBeGreaterThanOrEqual(DEDUP_SCORE)
    const far = add('Pin the node version in CI')
    expect(mergeDeltas([near, far], () => stored)).toEqual([
      { kind: 'seen', id: 'L-1' },
      { kind: 'insert', add: far },
    ])
  })
  it('does not dedup an add onto the row it supersedes', () => {
    const opposite = { ...add('Never run vitest with --maxWorkers=2 on this machine'), supersedes: 'L-1' }
    expect(mergeDeltas([opposite], () => stored)).toEqual([{ kind: 'insert', add: opposite }])
  })
  it('lets one add of a reply supersede a row: a later add naming it inserts without `supersedes`', () => {
    const first = { ...add('Never run vitest with --maxWorkers=2 on this machine'), supersedes: 'L-1' }
    const second = { ...add('Pin the node version in CI'), supersedes: 'L-1' }
    expect(mergeDeltas([first, second], () => stored)).toEqual([
      { kind: 'insert', add: first },
      { kind: 'insert', add: { ...second, supersedes: undefined } },
    ])
  })
  // docketship#4366: an add that repeats a third row inserts nothing, and the row it names as `supersedes` still closes.
  it('carries `supersedes` on the `seen` bump of an add that repeats a third row', () => {
    const third = { id: 'L-2', title: 'Never run vitest with two workers', text: 'Never run vitest with --maxWorkers=2 on this machine always' }
    const repeat = { ...add('Never run vitest with --maxWorkers=2 on this machine'), title: third.title, supersedes: 'L-1' }
    expect(mergeDeltas([repeat], () => [...stored, third])).toEqual([{ kind: 'seen', id: 'L-2', supersedes: 'L-1' }])
  })
  it('lets a repeat that supersedes a row take it out of the later adds\' reach', () => {
    const third = { id: 'L-2', title: 'Never run vitest with two workers', text: 'Never run vitest with --maxWorkers=2 on this machine always' }
    const repeat = { ...add('Never run vitest with --maxWorkers=2 on this machine'), title: third.title, supersedes: 'L-1' }
    const later = { ...add('Pin the node version in CI'), supersedes: 'L-1' }
    expect(mergeDeltas([repeat, later], () => [...stored, third])).toEqual([
      { kind: 'seen', id: 'L-2', supersedes: 'L-1' },
      { kind: 'insert', add: { ...later, supersedes: undefined } },
    ])
  })
  it('drops a second add in one reply that repeats the first', () => {
    const a = add('Keep PR bodies short and informal')
    expect(mergeDeltas([a, { ...a, title: 'other' }], () => [])).toEqual([{ kind: 'insert', add: a }])
  })
})
