// docketship#2952 (reqts/picker-home-redesign.md, piece 4): the owner's priority order of a repo's epics and stories, and the blocker rule on it.
// Pure: no I/O. The hub stores one `RepoOrder` per repo; autostart reads a story's rank from it; the page draws and edits it.
import { z } from 'zod'

// A story id is its lowercase ref (`owner/repo#N`), the same string `blockedBy` carries; the tests use short names.

/** One repo's order: epics in order, and stories in order within each epic. A story's rank is its 1-based position in the flattened list. */
export interface RepoOrder {
  repo: string
  /** Bumped by every accepted write; a write carrying an older one is refused (409). */
  version: number
  epics: Array<{ epic: string; stories: string[] }>
}

const RepoOrderSchema = z.object({
  repo: z.string(),
  version: z.number().int().nonnegative(),
  epics: z.array(z.object({ epic: z.string(), stories: z.array(z.string()) })),
})

/** The order a pref value holds, or null for a missing or malformed value. */
export function parseRepoOrder(text: string | undefined): RepoOrder | null {
  if (text === undefined) return null
  try {
    const parsed = RepoOrderSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** The open `blockedBy` refs of each story. */
export type BlockerMap = ReadonlyMap<string, readonly string[]>

/** One story ranked at or above a story that blocks it. */
export interface BlockerViolation {
  story: string
  blocker: string
}

/** The stories of the order, top to bottom. */
export function flatten(order: RepoOrder): string[] {
  return order.epics.flatMap((e) => e.stories)
}

/** The stories in a blocker cycle (two or more stories that block each other, directly or through others), each cycle sorted, cycles sorted by first member. */
export function cycles(blockedBy: BlockerMap): string[][] {
  const reach = (from: string): Set<string> => {
    const seen = new Set<string>()
    const stack = [...(blockedBy.get(from) ?? [])]
    while (stack.length > 0) {
      const next = stack.pop() as string
      if (seen.has(next)) continue
      seen.add(next)
      stack.push(...(blockedBy.get(next) ?? []))
    }
    return seen
  }
  const nodes = [...new Set([...blockedBy.keys(), ...[...blockedBy.values()].flat()])]
  const reachOf = new Map(nodes.map((n) => [n, reach(n)]))
  const placed = new Set<string>()
  const out: string[][] = []
  for (const node of nodes) {
    if (placed.has(node) || !(reachOf.get(node) as Set<string>).has(node)) continue
    const members = nodes.filter((other) => (reachOf.get(node) as Set<string>).has(other) && (reachOf.get(other) as Set<string>).has(node))
    for (const m of members) placed.add(m)
    if (members.length > 1) out.push(members.sort())
  }
  return out.sort((a, b) => (a[0] as string).localeCompare(b[0] as string))
}

const cycleMembers = (blockedBy: BlockerMap): Set<string> => new Set(cycles(blockedBy).flat())

/**
 * The highest slot (lowest rank number) `story` may take: one below its lowest-ranked open blocker, counted in the order without the story itself.
 * A blocker the order does not hold (closed, in another repo, unranked) places no limit, so a story with none gets 1. A story in a blocker cycle gets 0: the cycle places no limit.
 */
export function highestAllowed(order: RepoOrder, story: string, blockedBy: BlockerMap): number {
  if (cycleMembers(blockedBy).has(story)) return 0
  const others = flatten(order).filter((s) => s !== story)
  let limit = 1
  for (const blocker of blockedBy.get(story) ?? []) {
    const at = others.indexOf(blocker)
    if (at !== -1) limit = Math.max(limit, at + 2)
  }
  return limit
}

/** Every story ranked at or above a blocker the order holds; a story in a cycle is never named. */
export function violations(order: RepoOrder, blockedBy: BlockerMap): BlockerViolation[] {
  const flat = flatten(order)
  const inCycle = cycleMembers(blockedBy)
  const out: BlockerViolation[] = []
  for (const [story, blockers] of blockedBy) {
    const at = flat.indexOf(story)
    if (at === -1 || inCycle.has(story)) continue
    for (const blocker of blockers) {
      const blockerAt = flat.indexOf(blocker)
      if (blockerAt !== -1 && blockerAt >= at) out.push({ story, blocker })
    }
  }
  return out
}

/**
 * The stored order brought in line with the repo's current epics: a story that closed or left its epic drops out, a new story or epic goes last, and the rest keep their order.
 * `current` lists each epic with its open stories. With no stored order the result is `current` as given (version 0).
 */
export function reconcile(stored: RepoOrder | null, current: ReadonlyArray<{ epic: string; stories: readonly string[] }>, repo = stored?.repo ?? ''): RepoOrder {
  const byEpic = new Map(current.map((e) => [e.epic, e.stories]))
  const known = stored?.epics ?? []
  const epics: RepoOrder['epics'] = []
  for (const e of known) {
    const now = byEpic.get(e.epic)
    if (now === undefined) continue
    const kept = e.stories.filter((s) => now.includes(s))
    epics.push({ epic: e.epic, stories: [...kept, ...now.filter((s) => !kept.includes(s))] })
  }
  for (const e of current) if (!known.some((k) => k.epic === e.epic)) epics.push({ epic: e.epic, stories: [...e.stories] })
  return { repo, version: stored?.version ?? 0, epics }
}

/**
 * Moves `stories` (a selection) to `index` among the stories of `to.epic`, counted without the moved ones. The selection keeps the order it has in the list.
 * A story that is not in that epic is ignored: GitHub's parent link decides a story's epic, and a drag only orders within it.
 */
export function moveStories(order: RepoOrder, stories: readonly string[], to: { epic: string; index: number }): RepoOrder {
  const epics = order.epics.map((e) => {
    if (e.epic !== to.epic) return e
    const moving = e.stories.filter((s) => stories.includes(s))
    const rest = e.stories.filter((s) => !stories.includes(s))
    const at = Math.max(0, Math.min(to.index, rest.length))
    return { epic: e.epic, stories: [...rest.slice(0, at), ...moving, ...rest.slice(at)] }
  })
  return { ...order, epics }
}

/** Moves an epic, with its stories, to `index` among the epics. */
export function moveEpic(order: RepoOrder, epic: string, index: number): RepoOrder {
  const moving = order.epics.find((e) => e.epic === epic)
  if (moving === undefined) return order
  const rest = order.epics.filter((e) => e.epic !== epic)
  const at = Math.max(0, Math.min(index, rest.length))
  return { ...order, epics: [...rest.slice(0, at), moving, ...rest.slice(at)] }
}

/** Moves each of `stories` one slot up (`-1`) or down (`1`) within its epic. A selected story already at the edge, or against another selected one, stays. */
export function nudge(order: RepoOrder, stories: readonly string[], direction: -1 | 1): RepoOrder {
  const epics = order.epics.map((e) => {
    const list = [...e.stories]
    const indexes = list.map((_, i) => i).filter((i) => stories.includes(list[i] as string))
    for (const i of direction === -1 ? indexes : indexes.reverse()) {
      const j = i + direction
      if (j < 0 || j >= list.length || stories.includes(list[j] as string)) continue
      ;[list[i], list[j]] = [list[j] as string, list[i] as string]
    }
    return { epic: e.epic, stories: list }
  })
  return { ...order, epics }
}
