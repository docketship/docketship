// docketship#2744: the hub's snapshot graphs come from records parsed out of the hub store, where each sub-issue node and each issue's PR entry
// carries its own copy of a body string. The graph keeps one copy of each body, so its heap is about one copy of the repo's text.
import { randomBytes } from 'node:crypto'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { graphFromMirror } from '../../../src/github-mirror/adapters/picker.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'

const REPO = 'acme/app'
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }

setFlagsFromString('--expose-gc')
const collect = async (): Promise<void> => {
  const gc = runInNewContext('gc') as () => void
  for (let i = 0; i < 3; i += 1) {
    gc()
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** 200 stories of one epic, each with a 20 KB body and the same merged PR; the epic lists every story with its body, as GitHub's sub-issue list does. */
function storedIssues(): MirrorIssue[] {
  const text = (): string => randomBytes(10_000).toString('hex')
  const prBody = text()
  const stories = Array.from({ length: 200 }, (_, i): MirrorIssue => ({
    number: i + 2, title: `Story ${i + 2}`, state: 'open', stateReason: null, body: text(), url: `https://github.com/${REPO}/issues/${i + 2}`,
    updatedAt: '2026-11-10T12:00:00Z', labels: [], comments: [], parent: { number: 1, state: 'open', labels: [] },
    ext: { prs: [{ number: 900, state: 'MERGED', baseRefName: 'develop', body: prBody }], blockedBy: { total: 0, nodes: [] } },
  }))
  const epic: MirrorIssue = {
    number: 1, title: 'Epic', state: 'open', stateReason: null, body: '## Stories', url: `https://github.com/${REPO}/issues/1`, updatedAt: '2026-11-10T12:00:00Z',
    labels: [{ name: 'epic' }], comments: [], subIssues: stories.map((s) => ({ number: s.number, title: s.title, state: 'open', body: s.body, labels: [] })),
  }
  // A JSON round trip gives every body in every place its own string, as a read from SQLite does.
  return JSON.parse(JSON.stringify([epic, ...stories])) as MirrorIssue[]
}

describe('graphFromMirror string sharing (#2744)', () => {
  it('holds one copy of each story body and of the shared PR body, so 200 stories of 20 KB retain well under two copies', async () => {
    await collect()
    const before = process.memoryUsage().heapUsed
    let stored: MirrorIssue[] | undefined = storedIssues()
    const graph = graphFromMirror(META, stored)
    stored = undefined
    await collect()
    const retained = process.memoryUsage().heapUsed - before
    const epic = graph.issues.find((i) => i.number === 1)
    expect(epic?.subIssues?.nodes).toHaveLength(200)
    expect(epic?.subIssues?.nodes[0]?.body).toBe(graph.issues.find((i) => i.number === 2)?.body)
    expect(graph.issues.find((i) => i.number === 3)?.prs[0]?.body).toHaveLength(20_000)
    // One copy of the story bodies is 200 x 20 KB = 4 MB; the epic's copies and the 200 PR copies add 8 MB more when nothing is shared.
    expect(retained).toBeLessThan(6_000_000)
  })
})
