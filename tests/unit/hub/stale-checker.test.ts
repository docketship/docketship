// docketship#4067: the hub finds the red PRs whose failing check ran before a workflow changed on the base branch. One read per repo, base branch and check time; a failed read says nothing.
import { describe, expect, it } from 'vitest'
import { createStaleChecker, staleCandidates } from '../../../packages/hub/src/stale-checker.ts'
import type { PrSnapshot, Row } from '../../../src/core/model.ts'

const redRow = (key: string, repo = 'o/r'): Row => ({ key, kind: 'pr', repo, state: { kind: 'idle', facts: { kind: 'red', why: ['checks'], failing: [{ name: 'hygiene' }] } }, presentation: { section: 'needs-you', actions: [{ op: 'rerun-checks' }] } }) as unknown as Row
const snap = (number: number, over: Partial<PrSnapshot> = {}): PrSnapshot => ({ key: `pr:o/r#${number}`, repo: 'o/r', number, baseRef: 'develop', headSha: 'a'.repeat(40), checks: 'failure', checksAt: '2026-11-10T00:00:00.000Z', ...over }) as unknown as PrSnapshot

describe('staleCandidates', () => {
  it('lists a red PR that has a failing check name, a check time and a rerun action', () => {
    expect(staleCandidates([redRow('pr:o/r#1')], [snap(1)])).toEqual([{ key: 'pr:o/r#1', repo: 'o/r', baseRef: 'develop', since: '2026-11-10T00:00:00.000Z', check: 'hygiene' }])
  })
  it('skips a PR with no check time, a non-red row and a row without the rerun action', () => {
    const noAction = { ...redRow('pr:o/r#2'), presentation: { section: 'needs-you', actions: [] } } as unknown as Row
    const green = { ...redRow('pr:o/r#3'), state: { kind: 'idle', facts: { kind: 'mergeable' } } } as unknown as Row
    expect(staleCandidates([redRow('pr:o/r#1'), noAction, green], [snap(1, { checksAt: undefined }), snap(2), snap(3)])).toEqual([])
  })
})

describe('createStaleChecker', () => {
  const run = async (answer: string | null | Error, items = [{ key: 'pr:o/r#1', repo: 'o/r', baseRef: 'develop', since: '2026-11-10T00:00:00.000Z', check: 'hygiene' }, { key: 'pr:o/r#2', repo: 'o/r', baseRef: 'develop', since: '2026-11-10T00:00:00.000Z', check: 'gate' }]) => {
    const reads: string[] = []
    const checker = createStaleChecker({ readChange: async (repo, baseRef, since) => { reads.push(`${repo}|${baseRef}|${since}`); if (answer instanceof Error) throw answer; return answer }, now: () => 0, warn: () => {} })
    checker.sync(items)
    await checker.settled()
    return { checker, reads }
  }
  it('records the change time for each PR when a workflow changed after the check, with one read for PRs that share a repo, base and check time', async () => {
    const { checker, reads } = await run('2026-11-21T09:00:00.000Z')
    expect(reads).toHaveLength(1)
    expect(checker.stale().get('pr:o/r#1')).toEqual({ check: 'hygiene', changedAt: '2026-11-21T09:00:00.000Z' })
    expect(checker.stale().get('pr:o/r#2')).toEqual({ check: 'gate', changedAt: '2026-11-21T09:00:00.000Z' })
  })
  it('records nothing when no workflow changed or the read failed', async () => {
    expect((await run(null)).checker.stale().size).toBe(0)
    expect((await run(new Error('gh down'))).checker.stale().size).toBe(0)
  })
})

// docketship#296: `onChange` forces a rows compute past the #265 rest. A held answer the rows already read must not call it, or each compute's sync forces the next one and the hub's main thread never
// idles (99% of one core on 2026-12-18). A read that finds a change the rows did not hold calls it once.
describe('createStaleChecker onChange', () => {
  const ITEM = { key: 'pr:o/r#1', repo: 'o/r', baseRef: 'develop', since: '2026-11-10T00:00:00.000Z', check: 'hygiene' }
  const checkerWith = (answer: string | null) => {
    let changes = 0
    const checker = createStaleChecker({ readChange: async () => answer, now: () => 0, onChange: () => void (changes += 1), warn: () => {} })
    return { checker, changes: () => changes }
  }

  it('calls onChange once when a read finds a workflow change the rows did not hold', async () => {
    const { checker, changes } = checkerWith('2026-11-21T09:00:00.000Z')
    checker.sync([ITEM])
    await checker.settled()
    expect(changes()).toBe(1)
  })

  it('calls onChange zero times across ten syncs that reuse the held answer', async () => {
    const { checker, changes } = checkerWith('2026-11-21T09:00:00.000Z')
    checker.sync([ITEM])
    await checker.settled()
    for (let i = 0; i < 10; i++) checker.sync([ITEM])
    await checker.settled()
    expect(changes()).toBe(1)
    expect(checker.stale().get(ITEM.key)).toEqual({ check: 'hygiene', changedAt: '2026-11-21T09:00:00.000Z' })
  })

  it('calls onChange once when a new PR joins a held answer, since the rows did not hold it', async () => {
    const { checker, changes } = checkerWith('2026-11-21T09:00:00.000Z')
    checker.sync([ITEM])
    await checker.settled()
    checker.sync([ITEM, { ...ITEM, key: 'pr:o/r#2', check: 'gate' }])
    checker.sync([ITEM, { ...ITEM, key: 'pr:o/r#2', check: 'gate' }])
    await checker.settled()
    expect(changes()).toBe(2)
  })

  it('calls onChange zero times when the read finds no change', async () => {
    const { checker, changes } = checkerWith(null)
    checker.sync([ITEM])
    await checker.settled()
    checker.sync([ITEM])
    expect(changes()).toBe(0)
  })
})
