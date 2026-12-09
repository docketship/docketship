#!/usr/bin/env node
/**
 * docketship#3340: diffs one V8 heap snapshot of the live hub against one of a replica and lists the holders that only the live process has.
 *   node --experimental-strip-types scripts/heap-snapshot-diff.ts <live.heapsnapshot> <replica.heapsnapshot> [--min-bytes 200000] [--top 40] [--json]
 * Three views, each a live-minus-replica delta in bytes:
 *  - holders: each node is named by its first-path holder step (`holder:Constructor > edge:Constructor`, breadth-first from the root, weak and shortcut edges skipped) and carries its retained size
 *    (the self size of every node it dominates); a key's bytes count once, so a node nested under the same key adds nothing. A key is listed when its delta passes --min-bytes;
 *  - constructors: self size and count per node type and constructor name;
 *  - string retainers: self size of strings per first-path parent (`Constructor.edge`).
 * Exit 0 when both files parse, 2 on bad usage or an unreadable file. Node strips the types itself, so this file sticks to erasable TS syntax and node: builtins.
 */
import { readFileSync } from 'node:fs'

interface RawSnapshot {
  snapshot: { meta: { node_fields: string[]; node_types: (string[] | string)[]; edge_fields: string[]; edge_types: (string[] | string)[] } }
  nodes: number[]
  edges: number[]
  strings: string[]
}

export interface Holder {
  path: string
  liveBytes: number
  replicaBytes: number
  deltaBytes: number
  liveOnly: boolean
}

export interface GroupDelta {
  key: string
  liveBytes: number
  replicaBytes: number
  deltaBytes: number
  liveCount: number
  replicaCount: number
}

export interface Summary {
  nodes: number
  selfBytes: number
  holders: Map<string, { bytes: number; count: number }>
  constructors: Map<string, { bytes: number; count: number }>
  stringRetainers: Map<string, { bytes: number; count: number }>
}

export interface Diff {
  live: { nodes: number; selfBytes: number }
  replica: { nodes: number; selfBytes: number }
  holders: Holder[]
  constructors: GroupDelta[]
  stringRetainers: GroupDelta[]
}

export interface DiffOptions {
  minBytes: number
  top: number
}

const SEP = ' > '
const STRING_TYPES = new Set(['string', 'concatenated string', 'sliced string'])

/** Text for a node in a path step: a constructor or function name, never the content of a string. */
function nodeLabel(type: string, name: string): string {
  if (STRING_TYPES.has(type)) return '(string)'
  if (type === 'number') return '(number)'
  return name.length > 60 ? `${name.slice(0, 60)}…` : name
}

/** Edge name for a path step: numeric property names and element indexes collapse, so a map keyed by issue number is one step. */
function edgeLabel(edgeType: string, nameOrIndex: number, strings: string[]): string {
  if (edgeType === 'element' || edgeType === 'hidden') return '[]'
  const name = strings[nameOrIndex] ?? ''
  if (/^\d+$/.test(name)) return '#'
  if (name.length > 48) return `${name.slice(0, 48)}…`
  return name
}

export function parseSnapshot(text: string): RawSnapshot {
  const raw = JSON.parse(text) as RawSnapshot
  if (!raw.snapshot?.meta || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges) || !Array.isArray(raw.strings)) throw new Error('not a V8 heap snapshot')
  return raw
}

export function summarize(raw: RawSnapshot): Summary {
  const meta = raw.snapshot.meta
  const nodeFields = meta.node_fields
  const nf = nodeFields.length
  const ef = meta.edge_fields.length
  const typeOf = nodeFields.indexOf('type')
  const nameOf = nodeFields.indexOf('name')
  const sizeOf = nodeFields.indexOf('self_size')
  const edgeCountOf = nodeFields.indexOf('edge_count')
  const eType = meta.edge_fields.indexOf('type')
  const eName = meta.edge_fields.indexOf('name_or_index')
  const eTo = meta.edge_fields.indexOf('to_node')
  const nodeTypes = meta.node_types[typeOf] as string[]
  const edgeTypes = meta.edge_types[eType] as string[]
  const { nodes, edges, strings } = raw
  const count = nodes.length / nf

  const firstEdge = new Int32Array(count + 1)
  for (let n = 0, e = 0; n < count; n++) {
    firstEdge[n] = e
    e += nodes[n * nf + edgeCountOf]!
  }
  firstEdge[count] = edges.length / ef
  const essential = (e: number): boolean => {
    const type = edgeTypes[edges[e * ef + eType]!]
    return type !== 'weak' && type !== 'shortcut'
  }

  // Breadth-first walk from node 0: each node's first parent edge names its holder in a path step.
  const parent = new Int32Array(count).fill(-1)
  const parentEdge = new Int32Array(count).fill(-1)
  const order = new Int32Array(count)
  const seen = new Uint8Array(count)
  let head = 0
  let tail = 0
  order[tail++] = 0
  seen[0] = 1
  while (head < tail) {
    const n = order[head++]!
    for (let e = firstEdge[n]!; e < firstEdge[n + 1]!; e++) {
      if (!essential(e)) continue
      const to = edges[e * ef + eTo]! / nf
      if (seen[to]) continue
      seen[to] = 1
      parent[to] = n
      parentEdge[to] = e
      order[tail++] = to
    }
  }

  // Dominators (Cooper, Harvey and Kennedy): the retained size of a node is the self size of everything it dominates.
  const postorder = new Int32Array(count).fill(-1)
  const nodeAtPost = new Int32Array(tail)
  {
    const stack = new Int32Array(tail)
    const cursor = new Int32Array(count)
    const visited = new Uint8Array(count)
    let sp = 0
    let next = 0
    stack[sp++] = 0
    visited[0] = 1
    for (let n = 0; n < count; n++) cursor[n] = firstEdge[n]!
    while (sp > 0) {
      const n = stack[sp - 1]!
      let pushed = false
      while (cursor[n]! < firstEdge[n + 1]!) {
        const e = cursor[n]!++
        if (!essential(e)) continue
        const to = edges[e * ef + eTo]! / nf
        if (visited[to]) continue
        visited[to] = 1
        stack[sp++] = to
        pushed = true
        break
      }
      if (!pushed) {
        sp--
        postorder[n] = next
        nodeAtPost[next++] = n
      }
    }
  }
  const predStart = new Int32Array(count + 1)
  for (let n = 0; n < count; n++) {
    if (postorder[n]! < 0) continue
    for (let e = firstEdge[n]!; e < firstEdge[n + 1]!; e++) if (essential(e)) predStart[edges[e * ef + eTo]! / nf + 1]!++
  }
  for (let n = 0; n < count; n++) predStart[n + 1]! += predStart[n]!
  const preds = new Int32Array(predStart[count]!)
  const fill = predStart.slice(0, count)
  for (let n = 0; n < count; n++) {
    if (postorder[n]! < 0) continue
    for (let e = firstEdge[n]!; e < firstEdge[n + 1]!; e++) if (essential(e)) preds[fill[edges[e * ef + eTo]! / nf]!++] = n
  }
  const idom = new Int32Array(count).fill(-1)
  idom[0] = 0
  for (let changed = true; changed; ) {
    changed = false
    for (let i = tail - 2; i >= 0; i--) {
      const n = nodeAtPost[i]!
      let candidate = -1
      for (let k = predStart[n]!; k < predStart[n + 1]!; k++) {
        const p = preds[k]!
        if (idom[p]! < 0) continue
        if (candidate < 0) { candidate = p; continue }
        let a = p
        let b = candidate
        while (a !== b) {
          while (postorder[a]! < postorder[b]!) a = idom[a]!
          while (postorder[b]! < postorder[a]!) b = idom[b]!
        }
        candidate = a
      }
      if (candidate !== idom[n]) { idom[n] = candidate; changed = true }
    }
  }
  const retained = new Float64Array(count)
  let selfBytes = 0
  for (let n = 0; n < count; n++) if (postorder[n]! >= 0) { retained[n] = nodes[n * nf + sizeOf]!; selfBytes += retained[n]! }
  for (let i = 0; i < tail - 1; i++) {
    const n = nodeAtPost[i]!
    retained[idom[n]!]! += retained[n]!
  }

  const stepCache = new Map<number, string>()
  const stepOf = (n: number): string => {
    const cached = stepCache.get(n)
    if (cached !== undefined) return cached
    const e = parentEdge[n]!
    const step = e < 0 ? nodeLabel(nodeTypes[nodes[n * nf + typeOf]!]!, strings[nodes[n * nf + nameOf]!] ?? '')
      : `${edgeLabel(edgeTypes[edges[e * ef + eType]!]!, edges[e * ef + eName]!, strings)}:${nodeLabel(nodeTypes[nodes[n * nf + typeOf]!]!, strings[nodes[n * nf + nameOf]!] ?? '')}`
    stepCache.set(n, step)
    return step
  }
  const keyOf = (n: number): string => (parent[n]! < 0 ? stepOf(n) : `${stepOf(parent[n]!)}${SEP}${stepOf(n)}`)

  const holders = new Map<string, { bytes: number; count: number }>()
  const constructors = new Map<string, { bytes: number; count: number }>()
  const stringRetainers = new Map<string, { bytes: number; count: number }>()
  const keys: string[] = new Array(count)
  // Reverse postorder: a dominator comes before the nodes it dominates, so a key already open above a node is known.
  for (let i = tail - 1; i >= 0; i--) {
    const n = nodeAtPost[i]!
    const type = nodeTypes[nodes[n * nf + typeOf]!]!
    const size = nodes[n * nf + sizeOf]!
    const cKey = `${type}:${STRING_TYPES.has(type) ? '' : nodeLabel(type, strings[nodes[n * nf + nameOf]!] ?? '')}`
    const c = constructors.get(cKey)
    if (c) { c.bytes += size; c.count++ } else constructors.set(cKey, { bytes: size, count: 1 })
    const p = parent[n]!
    if (p < 0) continue
    const key = keyOf(n)
    keys[n] = key
    if (STRING_TYPES.has(type)) {
      const pe = parentEdge[n]!
      const rKey = `${nodeLabel(nodeTypes[nodes[p * nf + typeOf]!]!, strings[nodes[p * nf + nameOf]!] ?? '')}.${edgeLabel(edgeTypes[edges[pe * ef + eType]!]!, edges[pe * ef + eName]!, strings)}`
      const r = stringRetainers.get(rKey)
      if (r) { r.bytes += size; r.count++ } else stringRetainers.set(rKey, { bytes: size, count: 1 })
    }
    // Retained bytes count once per key: skip a node when one of its eight nearest dominators already carries the same key.
    let nested = false
    for (let d = idom[n]!, hops = 0; hops < 8 && d > 0; d = idom[d]!, hops++) if (keys[d] === key) { nested = true; break }
    if (nested) continue
    const h = holders.get(key)
    if (h) { h.bytes += retained[n]!; h.count++ } else holders.set(key, { bytes: retained[n]!, count: 1 })
  }
  return { nodes: tail, selfBytes, holders, constructors, stringRetainers }
}

function deltas(live: Map<string, { bytes: number; count: number }>, replica: Map<string, { bytes: number; count: number }>, top: number): GroupDelta[] {
  const out: GroupDelta[] = []
  for (const key of new Set([...live.keys(), ...replica.keys()])) {
    const l = live.get(key) ?? { bytes: 0, count: 0 }
    const r = replica.get(key) ?? { bytes: 0, count: 0 }
    out.push({ key, liveBytes: l.bytes, replicaBytes: r.bytes, deltaBytes: l.bytes - r.bytes, liveCount: l.count, replicaCount: r.count })
  }
  return out.sort((a, b) => b.deltaBytes - a.deltaBytes).slice(0, top)
}

export function diffSummaries(live: Summary, replica: Summary, options: DiffOptions): Diff {
  const holders: Holder[] = deltas(live.holders, replica.holders, Number.POSITIVE_INFINITY)
    .filter((g) => g.deltaBytes >= options.minBytes)
    .map((g) => ({ path: g.key, liveBytes: g.liveBytes, replicaBytes: g.replicaBytes, deltaBytes: g.deltaBytes, liveOnly: g.replicaBytes === 0 }))
  return {
    live: { nodes: live.nodes, selfBytes: live.selfBytes },
    replica: { nodes: replica.nodes, selfBytes: replica.selfBytes },
    holders: holders.slice(0, options.top),
    constructors: deltas(live.constructors, replica.constructors, options.top),
    stringRetainers: deltas(live.stringRetainers, replica.stringRetainers, options.top),
  }
}

export function diffHeapSnapshotFiles(livePath: string, replicaPath: string, options: DiffOptions): Diff {
  const live = summarize(parseSnapshot(readFileSync(livePath, 'utf8')))
  const replica = summarize(parseSnapshot(readFileSync(replicaPath, 'utf8')))
  return diffSummaries(live, replica, options)
}

const mb = (n: number): string => `${n >= 0 ? '+' : '-'}${(Math.abs(n) / 1e6).toFixed(2)} MB`

export function formatDiff(diff: Diff): string {
  const lines: string[] = []
  lines.push(`live: ${diff.live.nodes} nodes, ${(diff.live.selfBytes / 1e6).toFixed(1)} MB self size; replica: ${diff.replica.nodes} nodes, ${(diff.replica.selfBytes / 1e6).toFixed(1)} MB self size; delta ${mb(diff.live.selfBytes - diff.replica.selfBytes)}`)
  lines.push('', 'holders (retained bytes per first-path holder step, live minus replica):')
  for (const h of diff.holders) lines.push(`  ${mb(h.deltaBytes)}  live ${h.liveBytes} B  replica ${h.replicaBytes} B  ${h.liveOnly ? 'live-only' : 'both'}  ${h.path}`)
  lines.push('', 'by constructor (self bytes and count, live minus replica):')
  for (const g of diff.constructors) lines.push(`  ${mb(g.deltaBytes)}  count ${g.liveCount} vs ${g.replicaCount}  ${g.key}`)
  lines.push('', 'string retainers (self bytes of strings per first-path parent, live minus replica):')
  for (const g of diff.stringRetainers) lines.push(`  ${mb(g.deltaBytes)}  count ${g.liveCount} vs ${g.replicaCount}  ${g.key}`)
  return lines.join('\n')
}

function main(): void {
  const args = process.argv.slice(2)
  const flag = (name: string, fallback: number): number => {
    const i = args.indexOf(name)
    return i === -1 ? fallback : Number(args[i + 1])
  }
  const files = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1]!.startsWith('--') && args[i - 1] !== '--json'))
  if (files.length !== 2) {
    console.error('usage: heap-snapshot-diff.ts <live.heapsnapshot> <replica.heapsnapshot> [--min-bytes 200000] [--top 40] [--json]')
    process.exit(2)
  }
  const options: DiffOptions = { minBytes: flag('--min-bytes', 200_000), top: flag('--top', 40) }
  try {
    const diff = diffHeapSnapshotFiles(files[0]!, files[1]!, options)
    console.log(args.includes('--json') ? JSON.stringify(diff) : formatDiff(diff))
  } catch (error) {
    console.error(`heap-snapshot-diff: ${files.join(' and ')}: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main()
