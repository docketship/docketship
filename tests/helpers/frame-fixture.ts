// FRAME-4 (#1470): a `frame.json` body for the dashboard page tests. `buildFrame()` (src/frame/build-frame.ts) defines the shape.
import type { Frame } from '../../src/frame/build-frame.js'

type FrameEnvironment = Frame['environments'][number]

export const FRAME_NOW = new Date(2026, 10, 2, 14, 5, 0)
const BUCKET_MS = 5 * 60_000

/** 288 five-minute buckets ending at FRAME_NOW; `values` lists the running count per bucket, null for a bucket with no sample, oldest first. */
function seriesOf(values: Array<number | null>): FrameEnvironment['series'] {
  const end = Math.floor(FRAME_NOW.getTime() / BUCKET_MS) * BUCKET_MS
  const start = end - 287 * BUCKET_MS
  return Array.from({ length: 288 }, (_, i): [number, number | null] => [start + i * BUCKET_MS, values[i] ?? null])
}

export function environment(id: string, label: string, over: Partial<Omit<FrameEnvironment, 'id' | 'label' | 'counts'>> & { counts?: Partial<FrameEnvironment['counts']> } = {}): FrameEnvironment {
  const { counts, ...rest } = over
  return {
    id,
    label,
    reachable: true,
    counts: { working: 0, waiting: 0, blocked: 0, failed: 0, stalled: 0, idle: 0, ...counts },
    series: seriesOf([]),
    threads: [],
    ...rest,
  }
}

export function frameOf(environments: FrameEnvironment[], incidents: Frame['incidents'] = []): Frame {
  return { asOf: FRAME_NOW.toISOString(), environments, incidents, health: { bridgeAsOf: FRAME_NOW.toISOString() }, pace: null, problems: [], supply: null, autostart: null, home: null, runway: null, board: null }
}

/** Beta at 3 working and Alpha at 5 working, the payload lists Alpha first (it sorts by id). */
export const twoEnvironmentFrame = (): Frame =>
  frameOf([environment('beta', 'Beta', { counts: { working: 3, waiting: 0, blocked: 1, failed: 0, stalled: 0, idle: 2 } }), environment('alpha', 'Alpha', { counts: { working: 5, waiting: 1, blocked: 2, failed: 0, stalled: 0, idle: 4 } })])

// FRAME-15 (#1729): the layout-2 blocks. `medianByHour` rises evenly, so at 14:05 (hour 14) 15/24 of a day is due: 28 of 45, 25 of 40.
export const frameProblem = (kind: Frame['problems'][number]['kind'], ref: string, ageMin: number | null = 12, envId: string | null = 'alpha', launchId?: string): Frame['problems'][number] => ({ kind, ref, envId, ageMin, ...(launchId === undefined ? {} : { launchId }) })

export const withBlocks = (frame: Frame, blocks: Partial<Pick<Frame, 'problems' | 'pace' | 'supply' | 'autostart' | 'home' | 'runway' | 'board'>>): Frame => ({ ...frame, ...blocks })
