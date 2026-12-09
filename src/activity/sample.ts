// The activity sampler's pure parts and the stream's reader, shared by the bridge (`activity.ts`, `wire-launch.ts`), the agent (#2364) and the hub (#2364).
import { LOG_FROM_START, type StateStore } from '../state/state-store.js'

/** The log that every machine's bridge appends its once-a-minute sample to. */
export const ACTIVITY_LOG = 'activity'
/** 24 hours of one-minute samples for each of up to 3 machines. */
export const ACTIVITY_MAX_LEN = 24 * 60 * 3

export interface ThreadSeen {
  threadId: string
  running: boolean
}

export interface ActivityEntry {
  host: string
  t: number
  running: number
  opened: number
  closed: number
  paused: number
}

/** The thread ids a machine saw at its last sample, and which of them were running. */
export type ActivityMemory = Map<string, boolean>

/** One sample: the running count, plus opened (new thread), closed (thread gone), and paused (running to idle) against `previous`. The first sample has no `previous` and reports no events. */
export function sampleActivity(host: string, t: number, previous: ActivityMemory | undefined, threads: ThreadSeen[]): { entry: ActivityEntry; next: ActivityMemory } {
  const next: ActivityMemory = new Map(threads.map((thread) => [thread.threadId, thread.running]))
  let opened = 0
  let closed = 0
  let paused = 0
  if (previous !== undefined) {
    for (const [id, running] of next) {
      const before = previous.get(id)
      if (before === undefined) opened++
      else if (before && !running) paused++
    }
    for (const id of previous.keys()) if (!next.has(id)) closed++
  }
  return { entry: { host, t, running: threads.filter((thread) => thread.running).length, opened, closed, paused }, next }
}

export interface MachineActivity {
  host: string
  points: Array<{ t: number; running: number }>
  events: Array<{ t: number; kind: 'opened' | 'closed' | 'paused' }>
}

const EVENT_KINDS = ['opened', 'closed', 'paused'] as const

const isEntry = (value: unknown): value is ActivityEntry => {
  const e = value as Partial<ActivityEntry> | null
  return typeof e === 'object' && e !== null && typeof e.host === 'string' && typeof e.t === 'number' && typeof e.running === 'number'
}

/** Groups the stream by machine, in the order each machine first appears. One `event` per kind with a nonzero count. */
export async function readActivity(store: StateStore): Promise<MachineActivity[]> {
  const byHost = new Map<string, MachineActivity>()
  for (const { entry } of await store.readAfter(ACTIVITY_LOG, LOG_FROM_START)) {
    if (!isEntry(entry)) continue
    let machine = byHost.get(entry.host)
    if (machine === undefined) {
      machine = { host: entry.host, points: [], events: [] }
      byHost.set(entry.host, machine)
    }
    machine.points.push({ t: entry.t, running: entry.running })
    for (const kind of EVENT_KINDS) if ((entry[kind] ?? 0) > 0) machine.events.push({ t: entry.t, kind })
  }
  return [...byHost.values()]
}

