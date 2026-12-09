// #1138: the picker's source over a MirrorStore — a save writes only what differs, a load rebuilds the picker's
// shapes, and the two meta sides merge without erasing each other.
import { describe, expect, it } from 'vitest'
import { createMemoryMirrorStore } from '../../helpers/memory-mirror-store.js'
import { createPickerMirrorSource } from '../../../src/github-mirror/adapters/picker-source.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'

const REPO = 'acme/app'

const issue = (number: number, over: Partial<GraphIssue> = {}): GraphIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-10-29T11:00:00Z', labels: ['epic'], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...over,
})

const graph = (issues: GraphIssue[], over: Partial<Graph> = {}): Graph => ({ repo: REPO, defaultBranch: 'develop', issues, ...over })

const work = (prs: RepoWorkHeld['work']['prs'], over: Partial<RepoWorkHeld> = {}): RepoWorkHeld => ({
  work: { repo: REPO, defaultBranch: 'develop', prs, branches: [{ name: 'develop', sha: 'sha0', checks: 'success' }] },
  pullsEtag: 'etag-pulls',
  checkEtags: { sha12: { runs: 'etag-runs', statuses: null } },
  ...over,
})

const openPr = (number: number) => ({
  number, title: `PR ${number}`, url: `https://github.com/${REPO}/pull/${number}`, isDraft: false, mergeable: 'MERGEABLE' as const,
  baseRef: 'develop', headRef: `feature/${number}`, headSha: `sha${number}`, labels: [], closingIssues: [1], checks: 'pending' as const,
  createdAt: '2026-10-29T10:00:00Z', body: '', reviewDecision: null, files: ['src/a.ts'], filesTruncated: false,
})

describe('createPickerMirrorSource (#1138)', () => {
  it('a save lands in the store and the records rebuild the graph', async () => {
    const source = createPickerMirrorSource({ store: createMemoryMirrorStore() })
    expect(await source.meta(REPO)).toBeNull()

    await source.save(REPO, { etag: 'etag-1', graph: graph([issue(1, { labels: ['epic'] })], { markerRefs: { [`${REPO}#1`]: 'OPEN' } }) })

    const meta = await source.meta(REPO)
    expect(meta).toMatchObject({ repo: REPO, defaultBranch: 'develop', etag: 'etag-1' })
    expect(meta?.markerRefs).toEqual({ [`${REPO}#1`]: 'open' })
    // #3274: the named-PR reads ride the meta beside the marker refs, and the graph rebuilt from the mirror carries them back.
    await source.save(REPO, { etag: 'etag-2', graph: graph([issue(1, { labels: ['epic'] })], { runPrs: { [`${REPO}#9`]: { state: 'MERGED', baseRefName: 'develop' }, [`${REPO}#10`]: null } }) })
    expect((await source.meta(REPO))?.runPrs).toEqual({ [`${REPO}#9`]: { state: 'merged', base: 'develop' }, [`${REPO}#10`]: null })
    const issues = await source.issues(REPO)
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ number: 1, title: 'Issue 1', state: 'open', labels: [{ name: 'epic' }] })
  })

  it('an identical save writes nothing new; a changed issue writes one record and one change entry', async () => {
    const store = createMemoryMirrorStore()
    const source = createPickerMirrorSource({ store })
    await source.save(REPO, { etag: 'etag-1', graph: graph([issue(1), issue(2)]) })
    const afterFirst = (await store.readAfter(null)).length

    await source.save(REPO, { etag: 'etag-1', graph: graph([issue(1), issue(2)]) })
    expect(await store.readAfter(null)).toHaveLength(afterFirst)

    await source.save(REPO, { etag: 'etag-2', graph: graph([issue(1, { title: 'Renamed' }), issue(2)]) })
    const entries = await store.readAfter(null)
    expect(entries).toHaveLength(afterFirst + 1)
    expect(entries.at(-1)?.change).toMatchObject({ repo: REPO, kind: 'issues', numbers: [1], removed: [] })
  })

  it('a save whose issue has an older updatedAt than the stored copy keeps the stored copy and names no change (#2473)', async () => {
    const store = createMemoryMirrorStore()
    const source = createPickerMirrorSource({ store })
    await source.save(REPO, { etag: 'etag-1', graph: graph([issue(1, { labels: ['story'], updatedAt: '2026-10-29T12:00:00Z' })]) })
    const afterFirst = (await store.readAfter(null)).length

    await source.save(REPO, { etag: 'etag-2', graph: graph([issue(1, { labels: ['story', 'on-hold'], updatedAt: '2026-10-29T11:00:00Z' })]) })

    expect((await source.issues(REPO))[0]?.labels).toEqual([{ name: 'story' }])
    expect(await store.readAfter(null)).toHaveLength(afterFirst)
  })

  it('a removed issue is deleted from the store and named in the change entry', async () => {
    const store = createMemoryMirrorStore()
    const source = createPickerMirrorSource({ store })
    await source.save(REPO, { etag: null, graph: graph([issue(1), issue(2)]) })

    await source.save(REPO, { etag: null, graph: graph([issue(1)]) })

    expect(await source.issues(REPO)).toHaveLength(1)
    const entry = (await store.readAfter(null)).at(-1)?.change
    expect(entry).toMatchObject({ kind: 'issues', numbers: [], removed: [2] })
  })

  it('a work save lands beside the issues meta, and the records rebuild the work with its etags', async () => {
    const source = createPickerMirrorSource({ store: createMemoryMirrorStore() })
    // No work read has landed: the meta carries no pulls etag.
    expect((await source.meta(REPO))?.pullsEtag).toBeUndefined()

    await source.save(REPO, { etag: 'etag-1', graph: graph([issue(1)]) })
    await source.saveWork(REPO, work([openPr(12)]))

    const meta = await source.meta(REPO)
    expect(meta).toMatchObject({ etag: 'etag-1', pullsEtag: 'etag-pulls' })
    expect(meta?.checkEtags?.sha12).toEqual({ runs: 'etag-runs', statuses: null })
    expect(await source.prs(REPO)).toMatchObject([{ number: 12, headSha: 'sha12' }])
    // The issues side survived the work save's meta merge.
    expect(await source.issues(REPO)).toHaveLength(1)
  })

  it('a mirror with issues but no meta serves nothing, so the reader bootstraps', async () => {
    const store = createMemoryMirrorStore()
    const source = createPickerMirrorSource({ store })
    await store.saveIssues(REPO, [{ number: 1, title: 'x', state: 'open', stateReason: null, body: '', url: '', updatedAt: '', labels: [], comments: [] }], [1], [])

    expect(await source.meta(REPO)).toBeNull()
  })
})
