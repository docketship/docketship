// The hub reads its GitHub snapshot through one shared cache per mirror: N consumers reading under an unchanged mirror build the issue graphs and issue facts once.
import { describe, expect, it } from 'vitest'
import { createHubGithub } from '../../../packages/hub/src/index.ts'
import { readGithubSnapshot } from '../../../packages/hub/src/mirror-snapshot.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

const REPO = 'acme/app'
const PER_REPO = 2200
const deferredBody = '## Done when\n- [ ] it works\n\n<!-- conductor: {"status":"deferred","until":"2026-11-06","reason":"later"} -->'
const issue = (number: number): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null,
  body: number === 1 ? deferredBody : `## Done when\n- [ ] it works (${number})\n`, url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }], comments: [],
})

const rig = async () => {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  const issues = Array.from({ length: PER_REPO }, (_, i) => issue(i + 1))
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const hub = createHubGithub({ store: state, repos: [REPO] })
  let reads = 0
  const read = hub.snapshotRead.issues
  hub.snapshotRead.issues = async (repo) => { reads += 1; return read(repo) }
  return { hub, mirror, reads: () => reads }
}

describe('the shared GitHub snapshot', () => {
  it('builds once for many consumers under an unchanged mirror, and once more after a mirror change', async () => {
    const { hub, reads } = await rig()
    const at = new Date('2026-11-05T12:00:00Z')
    const first = await Promise.all(Array.from({ length: 8 }, () => readGithubSnapshot(hub, {}, at)))
    const later = await readGithubSnapshot(hub, {}, at)
    expect(reads()).toBe(1)
    expect(later.github.issues[5]).toBe(first[0]!.github.issues[5])
    expect(first[3]!.graphs).toBe(first[0]!.graphs)
    const frame = { type: 'delivery', id: 'd-1', repo: REPO, event: 'issues', state: { action: 'opened', issue: { number: 9001, title: 'New', state: 'open', html_url: `https://github.com/${REPO}/issues/9001`, updated_at: '2026-11-05T09:00:00Z' } } }
    await hub.applyDelivery(frame)
    await readGithubSnapshot(hub, {}, at)
    await readGithubSnapshot(hub, {}, at)
    expect(reads()).toBe(2)
  })

  it('refreshes the clock-dependent facts when the day passes a deferral', async () => {
    const { hub, reads } = await rig()
    const before = await readGithubSnapshot(hub, {}, new Date('2026-11-05T12:00:00Z'))
    const same = await readGithubSnapshot(hub, {}, new Date('2026-11-05T13:00:00Z'))
    const after = await readGithubSnapshot(hub, {}, new Date('2026-11-08T12:00:00Z'))
    expect(reads()).toBe(1)
    expect(same.github.issues[0]).toBe(before.github.issues[0])
    expect(after.github.issues[0]).not.toBe(before.github.issues[0])
    expect(after.github.issues[0]?.marker?.status).toBe('deferred')
  })
}, 60_000)
