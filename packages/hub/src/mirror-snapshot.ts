// The hub's read of its GitHub mirror as the bridge's `GithubSnapshot` (issue facts with lint and the feature map, PR snapshots with the reviewed sha, and the
// environment branches). The `rows` service derives rows from it and the `system/health` service reads its `envs` and `problem`.
import type { GithubSnapshot } from '../../../src/core/model.ts'
import { graphFromMirror, graphWithIssues, workFromMirror, workWithPrs } from '../../../src/github-mirror/adapters/picker.ts'
import type { MirrorMeta } from '../../../src/github-mirror/types.ts'
import { createGithubSource, type GithubSource } from './github-read/github-source.ts'
import type { HubGithub } from './github.ts'
import type { RowsOptions } from './rows-service.ts'

type Graphs = Array<{ repo: string; graph: ReturnType<typeof graphFromMirror> }>
type Works = Array<ReturnType<typeof workFromMirror>['work']>

/** The graphs and PR work of one read of the mirror. */
interface Held {
  key: string
  graphs: Graphs
  works: Works
}

/**
 * The issue facts source over the newest build, for one lint and the hub's feature maps. It keeps derived facts per graph object (until the next deferral ends) and PR snapshots per work list, so a build that
 * keeps a repo's graph and work (docketship#3327) reuses that repo's facts.
 */
interface Reader {
  lint: RowsOptions['lint']
  /** The build and options of the call now reading; `snapshot()` runs synchronously, so one slot per source is safe. */
  current: { at: Date; reviewedSha: RowsOptions['reviewedSha']; graphs: Graphs; works: Works }
  source: GithubSource
}

/** The shared state of one hub's mirror: its own log cursor, the last build, the build in flight, and the reader (docketship: one mirror change builds one snapshot for every consumer). */
interface Shared {
  cursor: string | null
  seen: number
  stamping: Promise<void> | undefined
  held: Held | undefined
  building: { key: string; promise: Promise<Held> } | undefined
  reader: Reader | undefined
}

const shared = new WeakMap<HubGithub, Shared>()

/** Advances the shared log cursor; concurrent callers share one read of the log so no entry counts twice. */
const stamp = (hub: HubGithub, state: Shared): Promise<void> => {
  state.stamping ??= (async () => {
    // docketship#2867: a change log the store cannot answer holds no news for this hub. The cursor stays, the held snapshot serves, and `rows-service.ts` logs the outage once.
    const entries = await hub.mirror.readAfter(state.cursor).catch(() => [])
    const last = entries.at(-1)
    if (last !== undefined) {
      state.cursor = last.cursor
      state.seen += entries.length
    }
  })().finally(() => { state.stamping = undefined })
  return state.stamping
}

/**
 * Every consumer reads the snapshot through here. The mirror's records move only with the hub's own writes (`version()`) and the entries other writers log, so under the same
 * key the held graphs and issue facts serve every caller; callers that arrive while a build runs wait for it. The issue facts read the clock only to end a deferral, which the
 * held source checks per graph. A caller with another lint gets its own source over the same graphs.
 */
export const readGithubSnapshot = async (hub: HubGithub, options: Pick<RowsOptions, 'disabledRepos' | 'lint' | 'reviewedSha'>, at: Date): Promise<{ github: GithubSnapshot; graphs: Array<{ repo: string; graph: ReturnType<typeof graphFromMirror> }> }> => {
  let state = shared.get(hub)
  if (state === undefined) {
    state = { cursor: null, seen: 0, stamping: undefined, held: undefined, building: undefined, reader: undefined }
    shared.set(hub, state)
  }
  const disabled = new Set(options.disabledRepos?.() ?? [])
  const repos = [...hub.repos()].filter((name) => !disabled.has(name.toLowerCase())).sort()
  await stamp(hub, state)
  const key = JSON.stringify([hub.snapshotVersion(), state.seen, repos])
  let held = state.held
  if (held === undefined || held.key !== key) {
    if (state.building === undefined || state.building.key !== key) {
      const mine = state
      const promise = readWorld(hub, repos).then(({ graphs, works }) => {
        const built: Held = { key, graphs, works }
        mine.held = built
        return built
      })
      const entry = { key, promise }
      state.building = entry
      void promise.then(() => { if (mine.building === entry) mine.building = undefined }, () => { if (mine.building === entry) mine.building = undefined })
    }
    held = await state.building.promise
  }
  let reader = state.reader
  if (reader === undefined || reader.lint !== options.lint) {
    reader = makeReader(hub, options)
    state.reader = reader
  }
  reader.current.at = at
  reader.current.reviewedSha = options.reviewedSha
  reader.current.graphs = held.graphs
  reader.current.works = held.works
  return { github: reader.source.snapshot(), graphs: held.graphs }
}

const makeReader = (hub: HubGithub, options: Pick<RowsOptions, 'lint'>): Reader => {
  const current: Reader['current'] = { at: new Date(0), reviewedSha: undefined, graphs: [], works: [] }
  const source = createGithubSource({
    graphs: () => current.graphs,
    prWork: () => current.works,
    ...(options.lint === undefined ? {} : { lint: options.lint }),
    knownFeatures: (repo) => hub.knownFeatures(repo),
    reviewedSha: (prKey) => current.reviewedSha?.(prKey) ?? null,
    now: () => current.at,
  })
  return { lint: options.lint, current, source }
}

/** docketship#2867: the last meta each repo's read returned, per hub. A meta the store cannot answer falls back to it (SQLite holds the issues and PRs, not the meta). */
const lastMetas = new WeakMap<HubGithub, Map<string, MirrorMeta>>()

/** docketship#3327: one repo's graph and PR work as the last build made them, with the meta and the store's per-table counts they were made from. */
interface RepoPart {
  meta: string
  issues: number
  prs: number
  graph: Graphs[number]['graph']
  work: Works[number]
}

/** The last build's parts per repo, per hub. Only a store-backed read (`snapshotRead.versions`) fills it. */
const repoParts = new WeakMap<HubGithub, Map<string, RepoPart>>()

/**
 * docketship#3379: the held graph with each issue a write moved since that build read alone from the store; every other issue keeps its object. Undefined when the store cannot name the moved
 * issues, or when more than half the repo moved and one list of the table costs less.
 */
const movedIssuesGraph = (hub: HubGithub, repo: string, held: RepoPart): RepoPart['graph'] | undefined => {
  const { issuesMovedSince, issue } = hub.snapshotRead
  const moved = issuesMovedSince?.(repo, held.issues)
  if (moved === undefined || issue === undefined || moved.length * 2 > held.graph.issues.length) return undefined
  return graphWithIssues(held.graph, moved.map((number) => ({ number, issue: issue(repo, number) })))
}

/**
 * docketship#4957: the held PR work with each PR a write moved since that build read alone from the store; every other PR keeps its object. Undefined when the store cannot name the moved PRs,
 * or when more than half the repo moved and one list of the table costs less.
 */
const movedPrsWork = (hub: HubGithub, repo: string, meta: MirrorMeta, held: RepoPart): RepoPart['work'] | undefined => {
  const { prsMovedSince, pr } = hub.snapshotRead
  const moved = prsMovedSince?.(repo, held.prs)
  if (moved === undefined || pr === undefined || moved.length * 2 > held.work.prs.length) return undefined
  return workWithPrs(meta, held.work, moved.map((number) => ({ number, pr: pr(repo, number) })))
}

/**
 * Reads each repo's graph and PR work. With the store-backed read, a repo whose meta and table counts are the same as the last build keeps that build's graph or work object, and its table is not
 * listed again: a write to one repo's issues or PRs reads those records alone (docketship#3379, #4957), and the held source rebuilds only the issue facts that read them.
 */
const readWorld = async (hub: HubGithub, repos: string[]): Promise<{ graphs: Graphs; works: Works }> => {
  const graphs: Graphs = []
  const works: Works = []
  const known = lastMetas.get(hub) ?? new Map<string, MirrorMeta>()
  lastMetas.set(hub, known)
  const parts = repoParts.get(hub) ?? new Map<string, RepoPart>()
  repoParts.set(hub, parts)
  for (const repo of repos) {
    const read = await hub.mirror.meta(repo).then((value) => value ?? undefined, () => known.get(repo))
    const meta: MirrorMeta = read ?? { repo, defaultBranch: null, etag: null }
    if (read !== undefined) known.set(repo, read)
    // The counts are read before the tables, so a write that lands between them moves the next build's count and that build lists the table again.
    const versions = hub.snapshotRead.versions?.(repo)
    const metaText = JSON.stringify(meta)
    const held = versions === undefined ? undefined : parts.get(repo)
    const sameMeta = held !== undefined && held.meta === metaText
    const graph = sameMeta && held.issues === versions?.issues ? held.graph : (sameMeta ? movedIssuesGraph(hub, repo, held) : undefined) ?? graphFromMirror(meta, await hub.snapshotRead.issues(repo))
    const work = sameMeta && held.prs === versions?.prs ? held.work : (sameMeta ? movedPrsWork(hub, repo, meta, held) : undefined) ?? workFromMirror(meta, await hub.snapshotRead.prs(repo)).work
    if (versions !== undefined) parts.set(repo, { meta: metaText, issues: versions.issues, prs: versions.prs, graph, work })
    graphs.push({ repo, graph })
    works.push(work)
  }
  return { graphs, works }
}
