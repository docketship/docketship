// docketship#3273: the hub's page rows carry `about` and `goal`, which `aboutOf` and `goalOf` cut out of the issue body. A cut taken with split/trim/join is a slice of the body, so a held row keeps the
// whole body alive (the 2026-11-13 live snapshot: 2,200 `about` strings whose parents are full issue bodies, 8.6 MB by BFS reach). Each field holds its own copy of the text it shows.
import { randomBytes } from 'node:crypto'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { aboutOf, goalOf } from '../../packages/hub/src/rows/issue-body-summary.js'

setFlagsFromString('--expose-gc')
const collect = async (): Promise<void> => {
  const gc = runInNewContext('gc') as () => void
  for (let i = 0; i < 3; i += 1) {
    gc()
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** A story body: an opening paragraph of about 120 characters, a `## Goal` paragraph of the same size, then 20 KB of other text. */
function body(i: number): string {
  const line = (): string => randomBytes(30).toString('hex')
  return `${line()} ${line()}\n\n## Goal\n\n${line()} ${line()}\n\n## Done when\n\n${randomBytes(10_000).toString('hex')} ${i}\n`
}

describe('aboutOf and goalOf hold their own text (#3273)', () => {
  it('release the issue body: 500 held summaries of 20 KB bodies retain far less than one copy of the bodies', async () => {
    await collect()
    const before = process.memoryUsage().heapUsed
    let bodies: string[] | undefined = Array.from({ length: 500 }, (_, i) => body(i))
    const held = bodies.map((b) => ({ about: aboutOf(b), goal: goalOf(b) }))
    bodies = undefined
    await collect()
    const retained = process.memoryUsage().heapUsed - before
    expect(held[0]?.about).toHaveLength(121)
    expect(held[0]?.goal).toHaveLength(121)
    // 500 bodies of 20 KB are 10 MB. The summaries are 500 x 2 x 121 characters, about 0.3 MB.
    expect(retained).toBeLessThan(2_000_000)
  })
})
