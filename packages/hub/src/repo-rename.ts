// docketship#3339: moves the old repo slug to the new one in the hub store (`hub.sqlite`): issues and PRs (the repo is half their key), threads, ledger records, rows and the edges that
// name them. A moved item is removed and written under its new key in one transaction, with its deadline and its edges. A dry run counts and writes nothing, and a second apply reports an
// empty `families`. A ledger record that does not parse as a launch or automation record is left as written and named under `history`.
import { join } from 'node:path'
import { renameText, renameValue, type SlugPair } from '../../../src/core/repo-rename.ts'
import type { HubEdge, HubId, HubItem, HubKind, HubStore } from '../../../src/ports/hub-store.ts'
import { ledgerItem, LEDGER_SETS, type LedgerSet } from './hub-records.ts'

/** Where the hub keeps its store inside its state directory (`serveLive` opens the same file). */
export const hubStorePathIn = (stateDir: string): string => join(stateDir, 'hub.sqlite')

export interface HubRenameReport {
  /** `hub <kind>` and `hub edges`: how many items, or edge owners, the apply moved or rewrote. */
  families: Record<string, number>
  /** Records the rename leaves as written, with the reason. */
  history: Record<string, number>
}

const PAGE = 500

interface Live {
  key: string
  data: unknown
}

function liveItems(store: HubStore, kind: HubKind): Live[] {
  const items: Live[] = []
  let cursor = 0
  for (;;) {
    const page = store.changedSince(kind, cursor, PAGE)
    for (const item of page.items) if (!item.deleted) items.push({ key: item.key, data: item.data })
    cursor = page.cursor
    if (!page.more) return items
  }
}

const renamedEdges = (edges: readonly HubEdge[], pair: SlugPair): HubEdge[] => edges.map((edge) => ({ kind: edge.kind, to: renameText(edge.to, pair) }))

const sameEdges = (a: readonly HubEdge[], b: readonly HubEdge[]): boolean => {
  const text = (edges: readonly HubEdge[]): string => edges.map((edge) => `${edge.kind}\0${edge.to}`).sort().join('\n')
  return text(a) === text(b)
}

export function renameHubStore(store: HubStore, pair: SlugPair, opts: { apply: boolean }): HubRenameReport {
  const report: HubRenameReport = { families: {}, history: {} }
  const count = (family: string, history = false): void => {
    const into = history ? report.history : report.families
    into[family] = (into[family] ?? 0) + 1
  }
  const removals = { issues: [] as Array<HubId<'issues'>>, prs: [] as Array<HubId<'prs'>>, ledger: [] as Array<HubId<'ledger'>>, rows: [] as Array<HubId<'rows'>> }
  const issues: Array<HubItem<'issues'>> = []
  const prs: Array<HubItem<'prs'>> = []
  const threads: Array<HubItem<'threads'>> = []
  const ledger: Array<HubItem<'ledger'>> = []
  const rows: Array<HubItem<'rows'>> = []
  /** The edges of an item whose key moves, under their new targets; undefined when it names none, so the write leaves the edge table alone. */
  const movedEdges = (key: string): { edges: HubEdge[] } | Record<never, never> => {
    const edges = store.edgesFrom(key)
    return edges.length === 0 ? {} : { edges: renamedEdges(edges, pair) }
  }

  for (const kind of ['issues', 'prs'] as const) {
    for (const { key, data } of liveItems(store, kind)) {
      const hash = key.lastIndexOf('#')
      const repo = key.slice(0, hash)
      const number = Number(key.slice(hash + 1))
      const nextRepo = renameText(repo, pair)
      const next = renameValue(data, pair)
      if (nextRepo === repo && !next.changed) continue
      count(`hub ${kind}`)
      const item = { repo: nextRepo, number, data: next.value, ...(nextRepo === repo ? {} : movedEdges(key)) }
      if (kind === 'issues') issues.push(item)
      else prs.push(item)
      if (nextRepo !== repo) removals[kind].push({ repo, number })
    }
  }

  for (const { key, data } of liveItems(store, 'threads')) {
    const next = renameValue(data, pair)
    if (!next.changed) continue
    const slash = key.indexOf('/')
    count('hub threads')
    threads.push({ machine: key.slice(0, slash), threadId: key.slice(slash + 1), data: next.value })
  }

  for (const { key, data } of liveItems(store, 'ledger')) {
    const colon = key.indexOf(':')
    const set = key.slice(0, colon)
    const id = key.slice(colon + 1)
    const nextId = renameText(id, pair)
    const next = renameValue(data, pair)
    if (nextId === id && !next.changed) continue
    const item = (LEDGER_SETS as readonly string[]).includes(set) ? ledgerItem(set as LedgerSet, nextId, next.value) : undefined
    if (item === undefined) {
      count('hub ledger records that do not parse', true)
      continue
    }
    count('hub ledger')
    ledger.push(item)
    if (nextId !== id) removals.ledger.push({ id: key })
  }

  const due = new Map(store.rowsDueBy(Number.MAX_SAFE_INTEGER).map((row) => [row.key, row.deadlineAt]))
  for (const { key, data } of liveItems(store, 'rows')) {
    const nextKey = renameText(key, pair)
    const next = renameValue(data, pair)
    if (nextKey === key && !next.changed) continue
    count('hub rows')
    rows.push({ key: nextKey, deadlineAt: due.get(key) ?? null, data: next.value, ...(nextKey === key ? {} : movedEdges(key)) })
    if (nextKey !== key) removals.rows.push({ key })
  }

  // An item that stays put but names a renamed key in an edge (another repo's issue that `blocked-by` a renamed one, a ledger record's `launched` edge) gets its edges rewritten.
  const edgeWrites: Array<{ from: string; edges: HubEdge[] }> = []
  for (const owner of store.edgeOwnersMentioning(pair.from)) {
    if (renameText(owner, pair) !== owner) continue
    const held = store.edgesFrom(owner)
    const next = renamedEdges(held, pair)
    if (sameEdges(held, next)) continue
    count('hub edges')
    edgeWrites.push({ from: owner, edges: next })
  }

  // docketship#4095: the scorecard tables key on the lowercase repo. They write in their own transaction.
  const scored = store.scorecard.renameRepo(pair.from.toLowerCase(), pair.to.toLowerCase(), opts)
  if (scored > 0) report.families['hub scorecard'] = scored

  if (opts.apply) {
    store.transaction((tx) => {
      tx.remove('issues', removals.issues)
      tx.remove('prs', removals.prs)
      tx.remove('ledger', removals.ledger)
      tx.remove('rows', removals.rows)
      tx.upsert('issues', issues)
      tx.upsert('prs', prs)
      tx.upsert('threads', threads)
      tx.upsert('ledger', ledger)
      tx.upsert('rows', rows)
      for (const write of edgeWrites) tx.replaceEdges(write.from, write.edges)
    })
  }
  return report
}
