// #440: the display data of a page row that the core snapshots do not carry (label colors, issue bodies, the review screenshot of a merged
// PR, the ladder id), read from the issue graphs the bridge holds. Each graph is classified once and its index kept until the reader
// replaces the graph, so a page payload of hundreds of rows classifies nothing per row.
import { classify } from '../../../../src/producer/issue-graph/classify.js'
import { epicCodes } from '../../../../src/producer/issue-graph/ladder-id.js'
import type { Graph } from '../../../../src/producer/issue-graph/schema.js'
import type { LadderIdsDeps } from './ladder-ids.js'
import type { PageRowDetails } from './page-rows.js'

interface GraphIndex {
  colors: Record<string, string>
  bodies: Map<number, string>
  ladderIds: Map<number, string | null>
  epicCodes: Map<number, string | null>
  screenshots: Map<number, string | null>
}

/** docketship#2873: each graph's index with the epic prefixes it was classified under. Shared by the page details of many computes, so a graph is classified once while it and its prefixes hold. */
export type PageDetailsCache = WeakMap<Graph, { known: ReadonlyMap<number, string> | undefined; index: GraphIndex }>

export const createPageDetailsCache = (): PageDetailsCache => new WeakMap()

/** The page details over `deps.graphs()`. A `cache` from `createPageDetailsCache` keeps each graph's index across calls; without one the index lives as long as this object. */
export function createPageDetails(deps: LadderIdsDeps, cache: PageDetailsCache = createPageDetailsCache()): PageRowDetails {
  // The prefixes are read once per repo for this object, so a cached index is checked against them without a read per row.
  const knownByRepo = new Map<string, ReadonlyMap<number, string> | undefined>()
  const knownOf = (repo: string): ReadonlyMap<number, string> | undefined => {
    if (!knownByRepo.has(repo)) knownByRepo.set(repo, deps.known(repo))
    return knownByRepo.get(repo)
  }

  const indexOf = (repo: string): GraphIndex | null => {
    const wanted = repo.toLowerCase()
    const held = deps.graphs().find((entry) => entry.repo.toLowerCase() === wanted)
    if (held === undefined) return null
    const known = knownOf(held.repo)
    const cached = cache.get(held.graph)
    if (cached !== undefined && cached.known === known) return cached.index
    const index: GraphIndex = { colors: {}, bodies: new Map(), ladderIds: new Map(), epicCodes: new Map(), screenshots: new Map() }
    for (const issue of held.graph.issues) {
      Object.assign(index.colors, issue.labelColors ?? {})
      index.bodies.set(issue.number, issue.body)
    }
    const codes = epicCodes(held.graph, known)
    for (const row of classify(held.graph, {}, undefined, { known })) {
      index.ladderIds.set(row.number, row.ladderId)
      index.epicCodes.set(row.number, row.epic === null ? null : (codes.get(row.epic) ?? null))
      index.screenshots.set(row.number, row.reviewScreenshotUrl)
    }
    cache.set(held.graph, { known, index })
    return index
  }

  return {
    labelColors: (repo) => indexOf(repo)?.colors ?? {},
    body: (repo, number) => indexOf(repo)?.bodies.get(number) ?? null,
    reviewScreenshotUrl: (repo, number) => indexOf(repo)?.screenshots.get(number) ?? null,
    ladderId: (repo, number) => indexOf(repo)?.ladderIds.get(number) ?? null,
    epicCode: (repo, number) => indexOf(repo)?.epicCodes.get(number) ?? null,
  }
}
