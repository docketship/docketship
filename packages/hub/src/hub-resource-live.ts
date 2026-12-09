// docketship#2610 phase H3: the real process probe behind `hub-resource` (hub-resource.ts). CPU time is `process.cpuUsage()`, heap figures are `v8.getHeapStatistics()`, a CPU profile is an in-process
// `node:inspector` Session (`Profiler.start`/`stop`, no external tool), and a heap snapshot is `v8.writeHeapSnapshot`. Files go to `<stateDir>/heal/`, at most `keep` (default 5) of them.
// docketship#3986: `createHeapReader` answers `GET /api/hub-resource/heap`, the heap after a collection that `HeapProfiler.collectGarbage` runs through the same in-process Session.
import { Session } from 'node:inspector'
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { getHeapStatistics, setFlagsFromString, writeHeapSnapshot as v8WriteHeapSnapshot } from 'node:v8'
import { runInNewContext } from 'node:vm'
import type { ResourceProbe, TopFunction } from './hub-resource.ts'

const DEFAULT_KEEP = 5
const TOP_N = 10
/** The files this probe writes; anything else in the folder is left alone. */
const OWN_FILE = /^(cpu|heap)-.*\.(cpuprofile|heapsnapshot)$/

/** The parts of a `Profiler.stop` result the top-function pass reads. */
export interface CpuProfile {
  nodes: Array<{ id: number; callFrame: { functionName: string; url: string; lineNumber: number } }>
  samples: number[]
  /** Microseconds between a sample and the one before it. */
  timeDeltas: number[]
}

type CallFrame = CpuProfile['nodes'][number]['callFrame']

/** `name (file:line)`; an anonymous function is named by its file and line. */
const frameName = (frame: CallFrame): string => `${frame.functionName === '' ? '(anonymous)' : frame.functionName}${frame.url === '' ? '' : ` (${basename(frame.url)}:${frame.lineNumber + 1})`}`

/** The `n` names with the most microseconds, as self times in milliseconds, hottest first. */
const hottest = (micros: ReadonlyMap<string, number>, n: number): TopFunction[] =>
  [...micros]
    .map(([name, total]) => ({ name, selfMs: total / 1000 }))
    .sort((a, b) => b.selfMs - a.selfMs || a.name.localeCompare(b.name))
    .slice(0, n)

/** The `n` functions with the most self time, as `name (file:line)`, hottest first. Idle time is not a function and is left out. */
export function topFunctions(profile: CpuProfile, n: number): TopFunction[] {
  const names = new Map(profile.nodes.map((node) => [node.id, node.callFrame] as const))
  const micros = new Map<string, number>()
  profile.samples.forEach((id, i) => {
    const frame = names.get(id)
    if (frame === undefined || frame.functionName === '(idle)') return
    const name = frameName(frame)
    micros.set(name, (micros.get(name) ?? 0) + (profile.timeDeltas[i] ?? 0))
  })
  return hottest(micros, n)
}

/** One unbroken run of samples outside `(idle)`: how long the event loop was held, and the `n` functions with the most self time inside it. */
export interface BusyRun {
  ms: number
  top: TopFunction[]
}

/** The longest busy run of `profile`. Garbage collection and `(program)` count as busy: both hold the loop. A profile that only idled gives `{ ms: 0, top: [] }`. */
export function longestBusyRun(profile: CpuProfile, n: number): BusyRun {
  const names = new Map(profile.nodes.map((node) => [node.id, node.callFrame] as const))
  let best = { micros: 0, self: new Map<string, number>() }
  let run = { micros: 0, self: new Map<string, number>() }
  profile.samples.forEach((id, i) => {
    const frame = names.get(id)
    if (frame === undefined || frame.functionName === '(idle)') {
      run = { micros: 0, self: new Map() }
      return
    }
    const delta = profile.timeDeltas[i] ?? 0
    const name = frameName(frame)
    run.micros += delta
    run.self.set(name, (run.self.get(name) ?? 0) + delta)
    if (run.micros > best.micros) best = run
  })
  return { ms: best.micros / 1000, top: hottest(best.self, n) }
}

export interface ProcessProbeOptions {
  /** The hub's state directory; captures go to its `heal/` folder. */
  dir: string
  /** Epoch milliseconds. Production passes `Date.now`. */
  now: () => number
  /** Resolves after `ms`. Default: a timer. A test passes a function that burns CPU. */
  wait?: (ms: number) => Promise<void>
  /** Writes a heap snapshot to `file` and returns the path. Default `v8.writeHeapSnapshot`. */
  writeHeapSnapshot?: (file: string) => string
  /** Files kept in the folder. Default 5. */
  keep?: number
}

const post = <T>(session: Session, method: string): Promise<T> =>
  new Promise((resolve, reject) => {
    session.post(method, (error, result) => (error === null ? resolve(result as T) : reject(error)))
  })

export function createProcessProbe(options: ProcessProbeOptions): ResourceProbe {
  const folder = join(options.dir, 'heal')
  const keep = options.keep ?? DEFAULT_KEEP
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms)))
  const writeSnapshot = options.writeHeapSnapshot ?? ((file: string) => v8WriteHeapSnapshot(file))

  /** A path in the folder named by kind and time (`:` is not portable in a file name). */
  const pathFor = (kind: 'cpu' | 'heap', extension: string): string => {
    mkdirSync(folder, { recursive: true })
    return join(folder, `${kind}-${new Date(options.now()).toISOString().replace(/:/g, '-')}.${extension}`)
  }

  /** Deletes the oldest of this probe's files beyond `keep`. Ties in modification time fall back to the name, which starts with the capture time. */
  const prune = (): void => {
    const files = readdirSync(folder)
      .filter((name) => OWN_FILE.test(name))
      .map((name) => ({ name, mtime: statSync(join(folder, name)).mtimeMs }))
      .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name))
    for (const old of files.slice(0, Math.max(0, files.length - keep))) unlinkSync(join(folder, old.name))
  }

  return {
    sample() {
      const cpu = process.cpuUsage()
      const heap = getHeapStatistics()
      return { at: options.now(), cpuMicros: cpu.user + cpu.system, heapUsed: heap.used_heap_size, heapLimit: heap.heap_size_limit }
    },
    async profile(ms) {
      const session = new Session()
      session.connect()
      try {
        await post(session, 'Profiler.enable')
        await post(session, 'Profiler.start')
        await wait(ms)
        const { profile } = await post<{ profile: CpuProfile }>(session, 'Profiler.stop')
        const file = pathFor('cpu', 'cpuprofile')
        writeFileSync(file, JSON.stringify(profile))
        prune()
        return { file, top: topFunctions(profile, TOP_N), longest: longestBusyRun(profile, TOP_N) }
      } finally {
        session.disconnect()
      }
    },
    async heapSnapshot() {
      const file = writeSnapshot(pathFor('heap', 'heapsnapshot'))
      prune()
      return { file }
    },
  }
}

/** The body of `GET /api/hub-resource/heap`. */
export interface HeapReading {
  uptimeSeconds: number
  heapUsedBytes: number
  heapTotalBytes: number
  rssBytes: number
  /** docketship#4360: milliseconds the last-resort collection took; present only after `gc=last-resort`. */
  collectMs?: number
}

/** What a heap read collects first: nothing, one plain full collection, or V8's `last-resort` collection (docketship#4360). */
type HeapCollect = boolean | 'last-resort'

/** docketship#3986: reads the hub's own heap; `collect` runs one garbage collection first. */
export interface HeapReader {
  read(collect: HeapCollect): Promise<HeapReading>
}

export interface HeapReaderOptions {
  /** Runs one full garbage collection. Default: `HeapProfiler.collectGarbage` through an in-process inspector Session (the hub runs without `--expose-gc`). */
  collectGarbage?: () => Promise<void>
  /** docketship#4360: runs `gc({ type: 'major', execution: 'sync', flavor: 'last-resort' })`, the collection the agent runs after a full read (#4121). Default: `lastResortCollect`. */
  collectLastResort?: () => Promise<void>
  /** Milliseconds on a monotonic clock, for `collectMs`. Default `performance.now`. */
  now?: () => number
  /** Seconds since the process started. Default `process.uptime`. */
  uptimeSeconds?: () => number
  /** Default `process.memoryUsage`. */
  memory?: () => { heapUsed: number; heapTotal: number; rss: number }
}

const inspectorCollect = async (): Promise<void> => {
  const session = new Session()
  session.connect()
  try {
    await post(session, 'HeapProfiler.collectGarbage')
  } finally {
    session.disconnect()
  }
}

type GcFunction = (options: { type: 'major'; execution: 'sync'; flavor: 'last-resort' }) => void

let lastResortGc: GcFunction | undefined

/**
 * docketship#4360: the hub runs without `--expose-gc`, so the function is taken from a fresh context after `v8.setFlagsFromString('--expose-gc')`, the way the flag would have exposed it. The flag changes no heap
 * size or semi-space setting; it only names `gc` in contexts made after it.
 */
const lastResortCollect = async (): Promise<void> => {
  if (lastResortGc === undefined) {
    setFlagsFromString('--expose-gc')
    const found: unknown = runInNewContext('gc')
    if (typeof found !== 'function') throw new Error('V8 gave no gc function after --expose-gc')
    lastResortGc = found as GcFunction
  }
  lastResortGc({ type: 'major', execution: 'sync', flavor: 'last-resort' })
}

export function createHeapReader(options: HeapReaderOptions = {}): HeapReader {
  const collectGarbage = options.collectGarbage ?? inspectorCollect
  const collectLastResort = options.collectLastResort ?? lastResortCollect
  const now = options.now ?? (() => performance.now())
  const uptimeSeconds = options.uptimeSeconds ?? (() => process.uptime())
  const memory = options.memory ?? (() => process.memoryUsage())
  return {
    async read(collect) {
      let collectMs: number | undefined
      if (collect === 'last-resort') {
        const start = now()
        await collectLastResort()
        collectMs = Math.round(now() - start)
      } else if (collect) await collectGarbage()
      const { heapUsed, heapTotal, rss } = memory()
      return { uptimeSeconds: Math.floor(uptimeSeconds()), heapUsedBytes: heapUsed, heapTotalBytes: heapTotal, rssBytes: rss, ...(collectMs === undefined ? {} : { collectMs }) }
    },
  }
}
