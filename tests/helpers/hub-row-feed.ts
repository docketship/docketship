// docketship#2648: a test feed over plain sources. It derives the whole world on each take (test-only: the hub's runners never do) and reports the subjects whose row differs from the consumer's last take, so a runner test
// can change its sources between passes and the runner sees exactly the subjects the real incremental derive would name. `lookups` records every subject the runner asked `rowOf` about.
import { createRowCache, deriveRows } from '../../src/core/derive.ts'
import type { GithubSnapshot, LedgerSnapshot, PolicySnapshot, Row, SubjectKey, ThreadFacts } from '../../src/core/model.ts'
import type { RowBatch, RowFeed } from '../../packages/hub/src/row-feed.ts'

interface WorldSources {
  github(): Promise<GithubSnapshot> | GithubSnapshot
  threads(): Promise<readonly ThreadFacts[]> | readonly ThreadFacts[]
  ledger(): LedgerSnapshot
  policy(): PolicySnapshot
}

export interface TestRowFeed extends RowFeed {
  /** Every subject `rowOf` was asked about, in order. */
  lookups: SubjectKey[]
  /** The batches `take` returned, in order. */
  taken: RowBatch[]
}

export function testRowFeed(sources: WorldSources, now: () => Date): TestRowFeed {
  const cache = createRowCache()
  let rows = new Map<SubjectKey, Row>()
  const seen = new Map<string, Map<SubjectKey, string>>()
  const derive = async (): Promise<void> => {
    const github = await sources.github()
    const threads = [...(await sources.threads())]
    rows = new Map(deriveRows({ github, t3: { threads, problem: null }, ledger: sources.ledger(), policy: sources.policy() }, now(), cache).rows.map((row) => [row.key, row]))
  }
  const feed: TestRowFeed = {
    lookups: [],
    taken: [],
    async settle() {
      await derive()
    },
    async take(consumer) {
      await derive()
      const before = seen.get(consumer)
      const after = new Map([...rows].map(([key, row]) => [key, JSON.stringify(row)]))
      seen.set(consumer, after)
      const subjects = new Set<SubjectKey>()
      for (const [key, json] of after) if (before === undefined || before.get(key) !== json) subjects.add(key)
      if (before !== undefined) for (const key of before.keys()) if (!after.has(key)) subjects.add(key)
      const batch = { seed: before === undefined, subjects }
      feed.taken.push(batch)
      return batch
    },
    rowOf(key) {
      feed.lookups.push(key)
      return rows.get(key)
    },
  }
  return feed
}

/** `sources` with a test feed over them, for a runner that takes its rows from a feed. */
export const withRowFeed = <S extends WorldSources>(sources: S, now: () => Date): S & { rowFeed: TestRowFeed } => ({ ...sources, rowFeed: testRowFeed(sources, now) })
