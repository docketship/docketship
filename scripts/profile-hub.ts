// docketship#3586: records a CPU profile of a running hub without restarting it, then prints where its main thread spent the time. SIGUSR1 opens the process's inspector on 127.0.0.1:9229 (Node's
// default), the script records `Profiler` samples every 0.5 ms for the given seconds, writes the `.cpuprofile` (Chrome DevTools opens it), and closes the inspector again once no other run on that pid still records (runs register in `$TMPDIR/profile-hub-locks`). HUBLOAD stories name a burst
// with it: `--frame <regex>` prints how many separate runs a frame had and their total time. Only the main JS thread is sampled; `ps` also counts GC helper threads and child processes.
//   node --experimental-strip-types scripts/profile-hub.ts <pid> <seconds> <out.cpuprofile> [--frame <regex>]...
//   node --experimental-strip-types scripts/profile-hub.ts --summary <file.cpuprofile> [--frame <regex>]...
// A pattern matches a frame written as `<function> <file>:<line>` (`spawn` alone for a native frame). Exit 2 on bad usage.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

/** The parts of a `Profiler.stop` result the summary reads. Times are microseconds. */
export interface CpuProfile {
  startTime: number
  endTime: number
  nodes: Array<{ id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] }>
  samples: number[]
  /** Microseconds between a sample and the one before it. */
  timeDeltas: number[]
}

export interface ProfileSummary {
  seconds: number
  /** Main-thread time outside `(idle)`, in milliseconds. */
  busyMs: number
  /** Each frame's time with its callees, every frame once per sample, most first. */
  inclusive: Array<{ frame: string; ms: number }>
  /** Each frame's time in its own body, most first. */
  self: Array<{ frame: string; ms: number }>
  /** Per pattern: the runs of consecutive samples whose stack holds a matching frame, and their total time. */
  frames: Array<{ pattern: string; runs: number; ms: number }>
}

const labelOf = (frame: CpuProfile['nodes'][number]['callFrame']): string =>
  frame.url === '' ? frame.functionName || '(anonymous)' : `${frame.functionName || '(anonymous)'} ${basename(frame.url)}:${frame.lineNumber + 1}`

const ranked = (totals: Map<string, number>, top: number): Array<{ frame: string; ms: number }> =>
  [...totals]
    .map(([frame, us]) => ({ frame, ms: us / 1000 }))
    .sort((a, b) => b.ms - a.ms || a.frame.localeCompare(b.frame))
    .slice(0, top)

/** A sample lasts until the next one, so the last sample counts 0. */
export function summarizeProfile(profile: CpuProfile, patterns: readonly string[], top = 15): ProfileSummary {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]))
  const parent = new Map<number, number>()
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id)
  const stacks = new Map<number, string[]>()
  const stackOf = (id: number): string[] => {
    const known = stacks.get(id)
    if (known !== undefined) return known
    const labels: string[] = []
    for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
      const node = nodes.get(at)
      if (node !== undefined) labels.push(labelOf(node.callFrame))
    }
    stacks.set(id, labels)
    return labels
  }
  const matchers = patterns.map((pattern) => ({ pattern, re: new RegExp(pattern), runs: 0, us: 0, inRun: false }))
  const inclusive = new Map<string, number>()
  const self = new Map<string, number>()
  let busy = 0
  profile.samples.forEach((id, i) => {
    const us = profile.timeDeltas[i + 1] ?? 0
    const stack = stackOf(id)
    const idle = nodes.get(id)?.callFrame.functionName === '(idle)'
    for (const matcher of matchers) {
      const hit = !idle && stack.some((label) => matcher.re.test(label))
      if (hit && !matcher.inRun) matcher.runs += 1
      if (hit) matcher.us += us
      matcher.inRun = hit
    }
    if (idle) return
    busy += us
    const leaf = stack[0] ?? '(unknown)'
    self.set(leaf, (self.get(leaf) ?? 0) + us)
    for (const label of new Set(stack)) inclusive.set(label, (inclusive.get(label) ?? 0) + us)
  })
  return {
    seconds: (profile.endTime - profile.startTime) / 1e6,
    busyMs: busy / 1000,
    inclusive: ranked(inclusive, top),
    self: ranked(self, top),
    frames: matchers.map(({ pattern, runs, us }) => ({ pattern, runs, ms: us / 1000 })),
  }
}

function print(summary: ProfileSummary): void {
  const line = (entry: { frame: string; ms: number }) => `${entry.ms.toFixed(0).padStart(7)} ms  ${entry.frame}`
  console.log(`${summary.seconds.toFixed(1)} s profiled, main thread busy ${summary.busyMs.toFixed(0)} ms (${((summary.busyMs / 10 / summary.seconds) || 0).toFixed(2)}% of one core)`)
  console.log('inclusive:')
  for (const entry of summary.inclusive) console.log(line(entry))
  console.log('self:')
  for (const entry of summary.self) console.log(line(entry))
  for (const frame of summary.frames) console.log(`frame ${frame.pattern}: ${frame.runs} runs, ${frame.ms.toFixed(0)} ms`)
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export interface RecordOptions {
  /** The inspector's port; SIGUSR1 opens Node's default, 9229. */
  port?: number
  /** Opens the inspector of `pid`; tests pass a no-op. */
  signal?: (pid: number) => void
  /** Where runs on the same pid register, so the last one out closes the inspector (#156). */
  lockDir?: string
}

let runs = 0

/** Registers this run for `pid` in `lockDir`; the returned `release` drops it and says whether no live run on `pid` is left. */
function register(lockDir: string, pid: number): () => boolean {
  mkdirSync(lockDir, { recursive: true })
  runs += 1
  const mine = `${pid}-${process.pid}-${runs}`
  writeFileSync(join(lockDir, mine), '')
  return () => {
    rmSync(join(lockDir, mine), { force: true })
    const alive = (name: string): boolean => {
      const [, runner] = name.split('-')
      try {
        process.kill(Number(runner), 0)
        return true
      } catch {
        return false
      }
    }
    let others = false
    for (const name of readdirSync(lockDir)) {
      if (!name.startsWith(`${pid}-`)) continue
      if (alive(name)) others = true
      else rmSync(join(lockDir, name), { force: true })
    }
    return !others
  }
}

/** Opens the inspector of `pid` with SIGUSR1 and records `seconds` of samples. */
export async function record(
  pid: number,
  seconds: number,
  { port = 9229, signal = (target) => process.kill(target, 'SIGUSR1'), lockDir = join(tmpdir(), 'profile-hub-locks') }: RecordOptions = {},
): Promise<CpuProfile> {
  // Registers before the signal, so a run that ends meanwhile sees this one and leaves the inspector open.
  const release = register(lockDir, pid)
  try {
    return await recordRegistered(pid, seconds, port, signal, release)
  } finally {
    release()
  }
}

async function recordRegistered(pid: number, seconds: number, port: number, signal: (pid: number) => void, release: () => boolean): Promise<CpuProfile> {
  signal(pid)
  let url: string | undefined
  for (let tries = 0; tries < 50 && url === undefined; tries += 1) {
    await sleep(100)
    try {
      const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ webSocketDebuggerUrl?: string }>
      url = targets[0]?.webSocketDebuggerUrl
    } catch {
      // The inspector is not listening yet.
    }
  }
  if (url === undefined) throw new Error(`the inspector of pid ${pid} did not open on 127.0.0.1:${port} (another process may hold the port)`)
  const socket = new WebSocket(url)
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve()
    socket.onerror = () => reject(new Error(`could not connect to ${url}`))
  })
  let next = 1
  const replies = new Map<number, { method: string; resolve: (result: unknown) => void; reject: (error: Error) => void }>()
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown }
    if (message.id === undefined) return
    replies.get(message.id)?.resolve(message.result)
    replies.delete(message.id)
  }
  // A closed socket answers nothing: without this, a pending reply holds no handle open, the event loop empties, and Node exits 13 with no message (#156).
  let closed: string | undefined
  const fail = (why: string) => {
    closed ??= why
    for (const { method, reject } of replies.values()) reject(new Error(`the inspector of pid ${pid} closed its socket (${closed}) before it answered ${method}`))
    replies.clear()
  }
  socket.onerror = (event) => fail(`error: ${(event as ErrorEvent).message || 'unknown'}`)
  socket.onclose = (event) => fail(`close code ${event.code}${event.reason === '' ? '' : `, ${event.reason}`}`)
  const send = (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (closed !== undefined) {
        reject(new Error(`the inspector of pid ${pid} closed its socket (${closed}) before it answered ${method}`))
        return
      }
      const id = next++
      replies.set(id, { method, resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    })
  await send('Profiler.enable')
  await send('Profiler.setSamplingInterval', { interval: 500 })
  await send('Profiler.start')
  console.log(`profiling pid ${pid} from ${new Date().toISOString()} for ${seconds} s`)
  await sleep(seconds * 1000)
  const { profile } = (await send('Profiler.stop')) as { profile: CpuProfile }
  await send('Profiler.disable')
  // Closes the port SIGUSR1 opened, unless another run on this pid still records: `inspector.close()` disconnects every client of the process (#156). The reply may not arrive, since the socket closes with it.
  if (release()) {
    send('Runtime.evaluate', { expression: "require('node:inspector').close()", includeCommandLineAPI: true }).catch(() => {})
    await sleep(500)
  }
  socket.close()
  return profile
}

async function main(argv: readonly string[]): Promise<number> {
  const frames: string[] = []
  const rest: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--frame' && argv[i + 1] !== undefined) frames.push(argv[++i] ?? '')
    else rest.push(argv[i] ?? '')
  }
  if (rest[0] === '--summary' && rest[1] !== undefined) {
    print(summarizeProfile(JSON.parse(readFileSync(rest[1], 'utf8')) as CpuProfile, frames))
    return 0
  }
  const [pidText, secondsText, out] = rest
  const pid = Number(pidText)
  const seconds = Number(secondsText)
  if (!Number.isInteger(pid) || !(seconds > 0) || out === undefined) {
    console.error('usage: profile-hub.ts <pid> <seconds> <out.cpuprofile> [--frame <regex>]... | --summary <file.cpuprofile> [--frame <regex>]...')
    return 2
  }
  const profile = await record(pid, seconds)
  writeFileSync(out, JSON.stringify(profile))
  console.log(`wrote ${out}`)
  print(summarizeProfile(profile, frames))
  return 0
}

if (process.argv[1]?.endsWith('profile-hub.ts')) process.exitCode = await main(process.argv.slice(2))
