// docketship#3871: reads the heap of a hub replica that has answered the row requests an open page sends. A replica that serves no page reads about 16 MB lower than the live hub (#3340: 166,198,352 B
// with no requests, 182,420,984 B after 13 row requests, 187,157,768 B live), so a cut measured on a request-less replica misses the held page rows and the request-compiled code.
//   node --experimental-strip-types scripts/replica-heap-read.ts [--dry-run] [--state-dir <dir>] [--cli <dist/cli.js>] [--keep] [--read-at <age,age,...>] [--clients <n>] [--interval <s>] [--last-resort-every <s>] [--rss-at <seconds,...>] [--env <KEY=VALUE>]... [--last-resort-every <s>]
// The run copies `state.sqlite` and `hub.sqlite` from the state directory (default ~/.local/state/docketship) into a temporary HOME, starts `hub serve` on a free port there with the live hub's heap-shaping
// flags and no commands, automation or relay, sends the request list at age 0:40 and 3:00, and at age 10:00 prints `heap before GC N B, after GC M B` (one forced GC through `GET /api/hub-resource/heap?gc=true`).
// docketship#4017: `--read-at` takes the replica ages (m:ss or seconds, default 10:00) at which the run reads RSS (`ps -o rss=`) and `vmmap -summary` (macOS); the heap read with its forced GC happens at the earliest of them,
// after that age's RSS and vmmap reads. `--clients <n> --interval <s>` adds page-poll load: n clients each send the request list every s seconds (default 5) from age 0:40 until the last read; no `--clients` keeps the schedule above.
// `--rss-at 1500,1560,2400` adds RSS-only reads (`rss at age M:SS: N KB`) at each age (#4033); `--env KEY=VALUE` adds a variable to the replica's environment (repeatable).
// docketship#4360: `--last-resort-every <s>` asks the replica for V8's last-resort collection (`GET /api/hub-resource/heap?gc=last-resort`) after each send and every s seconds from age 0:40 until the last read, and prints `last-resort collections: N, pause mean M ms, max X ms`.
// `--dry-run` prints the request list, the schedule and the reads, and starts nothing. Exit 0 on a reading, 1 when the replica fails or a request answers non-2xx, 2 on bad usage.
// The replica never touches the live hub: its own HOME, its own port, its own token. A copy of ~/.config/docketship goes into that HOME, so the replica reads the live config; the script never prints it.
import { execFile, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** The row sections of `ROW_SECTIONS` in `packages/hub/src/schemas.ts`, copied so this script imports node builtins only and runs in a checkout with no `node_modules`; `tests/unit/replica-heap-read.test.ts` fails when the two lists differ. */
const ROW_SECTIONS = ['needs-you', 'running', 'ready', 'draft', 'waiting', 'held', 'proposed', 'epics', 'snoozed', 'tidy', 'done'] as const

/** The page's rows page size (`PAGE_SIZE` in `src/page/hub-reads.ts`): every request asks for all rows in one read. */
const LIMIT = 5000

/** Seconds of replica age at which the request list is sent (the page's first load, then a later reload). */
export const REQUEST_AGES_SECONDS = [40, 180]
/** Seconds of replica age at which the heap is read: one reading before a forced GC and one after. */
export const HEAP_AGE_SECONDS = 600

/** The row requests an open page sends: the overall read, then one read per row section. */
export function replicaRequests(): string[] {
  return [`/api/rows?$limit=${LIMIT}&$skip=0`, ...ROW_SECTIONS.map((section) => `/api/rows?section=${section}&$limit=${LIMIT}`)]
}

/** Seconds between the requests each page-poll client sends when `--interval` is not given (#4008 ran three clients every 5 s). */
export const DEFAULT_LOAD_INTERVAL_SECONDS = 5

export type TimelineEvent = { age: number; kind: 'send' } | { age: number; kind: 'read'; heap: boolean } | { age: number; kind: 'rss' }

const KIND_ORDER = { send: 0, read: 1, rss: 2 } as const

/** The run's events in age order: the request list at each `REQUEST_AGES_SECONDS` age up to the last read, then a read at each age in `readAges` (the earliest also reads the heap) and an RSS-only read at each age in `rssAges`. At one age a send sorts first, then the read, then the RSS-only read. */
export function replicaTimeline(readAges: readonly number[], rssAges: readonly number[] = []): TimelineEvent[] {
  const reads = [...readAges].sort((a, b) => a - b)
  const last = Math.max(0, ...reads, ...rssAges)
  const events: TimelineEvent[] = [
    ...REQUEST_AGES_SECONDS.filter((age) => age <= last).map((age): TimelineEvent => ({ age, kind: 'send' })),
    ...reads.map((age, index): TimelineEvent => ({ age, kind: 'read', heap: index === 0 })),
    ...rssAges.map((age): TimelineEvent => ({ age, kind: 'rss' })),
  ]
  return events.sort((a, b) => a.age - b.age || KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
}

/** `--rss-at` value: whole seconds separated by commas, strictly ascending; anything else answers undefined. */
export function parseAges(value: string): number[] | undefined {
  const ages = value.split(',').map((part) => (/^\d+$/.test(part) ? Number(part) : Number.NaN))
  if (ages.some((age) => Number.isNaN(age))) return undefined
  return ages.every((age, i) => i === 0 || age > (ages[i - 1] as number)) ? ages : undefined
}

/** An age as `m:ss` or plain seconds; undefined for anything else. */
export function parseAge(text: string): number | undefined {
  const minutes = /^(\d+):([0-5]\d)$/.exec(text)
  if (minutes !== null) return Number(minutes[1]) * 60 + Number(minutes[2])
  return /^\d+$/.test(text) ? Number(text) : undefined
}

/** The resident set size in KB from `ps -o rss= -p <pid>` output; undefined when the output is not one number. */
export function parseRssKb(output: string): number | undefined {
  const text = output.trim()
  return /^\d+$/.test(text) ? Number(text) : undefined
}

export const formatRssLine = (ageSeconds: number, kb: number): string => `rss at age ${clock(ageSeconds)}: ${kb} KB`

/** The pauses (ms) each last-resort collection reported; one line with their count, mean and longest. */
export const formatLastResortLine = (pauses: readonly number[]): string => {
  if (pauses.length === 0) return 'last-resort collections: 0'
  const mean = Math.round(pauses.reduce((sum, ms) => sum + ms, 0) / pauses.length)
  return `last-resort collections: ${pauses.length}, pause mean ${mean} ms, max ${Math.max(...pauses)} ms`
}

export const formatHeapLine = (before: number, after: number): string => `heap before GC ${before} B, after GC ${after} B`

const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`

/** The node flags and `hub serve` flags of the live hub's launchd plist that shape its heap, minus `--allow-commands`, `--automation-classes` and `--relay`. */
export function replicaArgs(input: { nodeBinary: string; cli: string; port: number; stateDir: string }): string[] {
  return [
    input.nodeBinary, '--max-old-space-size=768', '--max-semi-space-size=1', '--no-sparkplug', input.cli,
    'hub', 'serve', '--port', String(input.port), '--no-relay', '--write-samples', '--incremental-derive', '--snapshot-from-store',
    '--state-url', `sqlite:${join(input.stateDir, 'state.sqlite')}`, '--threads-from-store', '--ledger-from-store',
  ]
}

export interface ReplicaIo {
  out: (line: string) => void
  err: (line: string) => void
}

const USAGE = 'usage: node --experimental-strip-types scripts/replica-heap-read.ts [--dry-run] [--state-dir <dir>] [--cli <dist/cli.js>] [--keep] [--read-at <m:ss,m:ss,...>] [--clients <n>] [--interval <s>] [--rss-at <seconds,...>] [--env <KEY=VALUE>]...'

export interface ReplicaPlan {
  readAges: number[]
  rssAges: number[]
  env: Record<string, string>
  clients: number
  intervalSeconds: number
  /** docketship#4360: seconds between last-resort collections; undefined runs none. */
  lastResortEverySeconds?: number
}

/** The page-poll load line of the dry run and the run: client count and interval, then the span when there are clients. */
function loadLine(plan: ReplicaPlan): string {
  const head = `page-poll load: ${plan.clients} clients, interval ${plan.intervalSeconds} s`
  if (plan.clients === 0) return `${head} (none; --clients <n> sets the count and --interval <s> the interval)`
  const last = Math.max(...plan.readAges, ...plan.rssAges)
  return `${head}: each client sends the ${replicaRequests().length} requests every ${plan.intervalSeconds} s from age ${clock(REQUEST_AGES_SECONDS[0] ?? 0)} until age ${clock(last)}`
}

function dryRun(plan: ReplicaPlan, io: ReplicaIo): void {
  io.out('replica heap read: request list (sent as GET with the replica token)')
  for (const path of replicaRequests()) io.out(`GET ${path}`)
  for (const event of replicaTimeline(plan.readAges, plan.rssAges)) {
    if (event.kind === 'send') {
      io.out(`send the ${replicaRequests().length} requests at age ${clock(event.age)}`)
      continue
    }
    if (event.kind === 'rss') {
      io.out(`read RSS (ps -o rss= -p <replica pid>) at age ${clock(event.age)}`)
      continue
    }
    io.out(`read at age ${clock(event.age)}: ps -o rss= -p <replica pid>, vmmap -summary <replica pid>`)
    if (event.heap) io.out(`read the heap at age ${clock(event.age)}: GET /api/hub-resource/heap, then GET /api/hub-resource/heap?gc=true`)
  }
  for (const [key, value] of Object.entries(plan.env)) io.out(`replica environment: ${key}=${value}`)
  io.out(loadLine(plan))
  if (plan.lastResortEverySeconds !== undefined) {
    io.out(`last-resort collection: GET /api/hub-resource/heap?gc=last-resort after each send and every ${plan.lastResortEverySeconds} s from age ${clock(REQUEST_AGES_SECONDS[0] ?? 0)} until age ${clock(Math.max(...plan.readAges, ...plan.rssAges))}`)
  }
}

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise<void>((done) => server.close(() => done()))
  return port
}

/** Copies the live config files (no sub-directories, so no relay session) into `<home>/.config/docketship`, pointing `stateDir` at the replica's own directory. */
function copyConfig(home: string, stateDir: string): void {
  const from = join(homedir(), '.config', 'docketship')
  const to = join(home, '.config', 'docketship')
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from)) {
    const file = join(from, name)
    if (!statSync(file).isFile() || name === 'relay-session') continue
    if (name !== 'config.json') {
      copyFileSync(file, join(to, name))
      continue
    }
    const config = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    writeFileSync(join(to, name), JSON.stringify({ ...config, stateDir }), { mode: 0o600 })
  }
}

/** A consistent copy of a SQLite file taken while the live hub holds it open (`backup` reads through the WAL). */
async function copyDatabase(source: string, target: string): Promise<void> {
  const { DatabaseSync, backup } = await import('node:sqlite')
  const db = new DatabaseSync(source, { readOnly: true })
  try {
    await backup(db, target)
  } finally {
    db.close()
  }
}

interface Heap {
  heapUsedBytes: number
  collectMs?: number
}

async function getHeap(base: string, token: string, gc: boolean): Promise<number> {
  const res = await fetch(`${base}/api/hub-resource/heap${gc ? '?gc=true' : ''}`, { headers: { authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error(`GET /api/hub-resource/heap answered ${res.status}`)
  return ((await res.json()) as Heap).heapUsedBytes
}

/** One `gc=last-resort` read; answers the milliseconds the replica's collection took. */
async function getLastResortMs(base: string, token: string): Promise<number> {
  const res = await fetch(`${base}/api/hub-resource/heap?gc=last-resort`, { headers: { authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error(`GET /api/hub-resource/heap?gc=last-resort answered ${res.status}`)
  const { collectMs } = (await res.json()) as Heap
  if (typeof collectMs !== 'number') throw new Error('GET /api/hub-resource/heap?gc=last-resort answered no collectMs')
  return collectMs
}

async function sendRequests(base: string, token: string, io: ReplicaIo): Promise<number> {
  let failed = 0
  for (const path of replicaRequests()) {
    const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } })
    await res.arrayBuffer()
    if (!res.ok) {
      failed += 1
      io.err(`GET ${path} answered ${res.status}`)
    }
  }
  return failed
}

/** The replica's resident set size in KB (`/bin/ps -o rss=`). */
async function readRssKb(pid: number): Promise<number> {
  const { stdout } = await execFileAsync('/bin/ps', ['-o', 'rss=', '-p', String(pid)])
  const kb = parseRssKb(stdout)
  if (kb === undefined) throw new Error(`ps -o rss= -p ${pid} printed ${JSON.stringify(stdout.slice(0, 80))}`)
  return kb
}

/** `vmmap -summary <pid>` (macOS only); a platform without it, or a failed read, prints one line saying so and the run goes on. */
async function readVmmap(pid: number, age: number, io: ReplicaIo): Promise<void> {
  if (process.platform !== 'darwin') {
    io.out(`vmmap -summary at age ${clock(age)}: skipped (not macOS)`)
    return
  }
  try {
    const { stdout } = await execFileAsync('/usr/bin/vmmap', ['-summary', String(pid)], { maxBuffer: 16 * 1024 * 1024 })
    io.out(`vmmap -summary at age ${clock(age)}:`)
    for (const line of stdout.split('\n')) if (line.trim() !== '') io.out(`  ${line}`)
  } catch (error) {
    io.out(`vmmap -summary at age ${clock(age)}: failed (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`)
  }
}

/** How long the replica has to exit after SIGTERM before the script sends SIGKILL: the hub's graceful stop took about 2 minutes in a 2026-11-22 run, and the copy it holds open stayed on disk the whole time. */
const STOP_GRACE_MS = 5000

/** Stops the replica this run spawned (by its own handle, never by name) and returns once it has exited. */
async function stopReplica(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((done) => child.once('exit', () => done()))
  child.kill('SIGTERM')
  await Promise.race([exited, wait(STOP_GRACE_MS)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await exited
  }
}

interface Load {
  stop: () => Promise<{ rounds: number; failed: number }>
}

/** Starts `clients` page-poll clients: each sends the request list, then waits for its next `intervalSeconds` tick (a round longer than the interval starts the next at once). */
function startLoad(base: string, token: string, plan: ReplicaPlan, io: ReplicaIo): Load {
  let stopped = false
  let rounds = 0
  let failed = 0
  const clients = Array.from({ length: plan.clients }, async () => {
    let next = Date.now()
    while (!stopped) {
      try {
        failed += await sendRequests(base, token, io)
      } catch (error) {
        failed += 1
        io.err(`load client: ${error instanceof Error ? error.message : String(error)}`)
      }
      rounds += 1
      next += plan.intervalSeconds * 1000
      const left = next - Date.now()
      if (left > 0) await wait(left)
    }
  })
  return { stop: async () => { stopped = true; await Promise.all(clients); return { rounds, failed } } }
}

interface Collector {
  /** One collection now, its pause recorded. */
  once: () => Promise<void>
  stop: () => Promise<number[]>
}

/** Collects every `everySeconds` until stopped, and on `once()`; a failed collection ends the run through the error `stop` rethrows. */
function startCollector(base: string, token: string, everySeconds: number): Collector {
  const pauses: number[] = []
  let stopped = false
  let failure: unknown
  const once = async (): Promise<void> => { pauses.push(await getLastResortMs(base, token)) }
  const loop = (async () => {
    while (!stopped) {
      await wait(everySeconds * 1000)
      if (stopped) break
      try { await once() } catch (error) { failure = error; break }
    }
  })()
  return { once, stop: async () => { stopped = true; await loop; if (failure !== undefined) throw failure; return pauses } }
}

async function replicaRun(args: { stateDir: string; cli: string; keep: boolean; plan: ReplicaPlan }, io: ReplicaIo): Promise<number> {
  const home = mkdtempSync(join(tmpdir(), 'replica-heap-'))
  const stateDir = join(home, '.local', 'state', 'docketship')
  mkdirSync(stateDir, { recursive: true })
  let child: ReturnType<typeof spawn> | undefined
  let load: Load | undefined
  let collector: Collector | undefined
  try {
    copyConfig(home, stateDir)
    for (const name of ['state.sqlite', 'hub.sqlite']) {
      if (existsSync(join(args.stateDir, name))) await copyDatabase(join(args.stateDir, name), join(stateDir, name))
    }
    const port = await freePort()
    const token = randomUUID()
    const [node, ...nodeArgs] = replicaArgs({ nodeBinary: process.execPath, cli: args.cli, port, stateDir })
    child = spawn(node as string, nodeArgs, { env: { ...process.env, ...args.plan.env, HOME: home, DOCKETSHIP_HUB_TOKEN: token }, stdio: ['ignore', 'ignore', 'pipe'] })
    const startedAt = Date.now()
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000) })
    let exited: number | null | undefined
    child.on('exit', (code) => { exited = code })
    io.out(`replica pid ${child.pid} on 127.0.0.1:${port}, state copy in ${stateDir}`)
    const base = `http://127.0.0.1:${port}`
    const at = async (seconds: number): Promise<void> => {
      const left = seconds * 1000 - (Date.now() - startedAt)
      if (left > 0) await wait(left)
      if (exited !== undefined) throw new Error(`the replica exited with ${String(exited)} before age ${clock(seconds)}: ${stderr.trim()}`)
    }
    let failed = 0
    const pid = child.pid
    if (pid === undefined) throw new Error('the replica did not start')
    const lastRead = Math.max(...args.plan.readAges, ...args.plan.rssAges)
    for (const event of replicaTimeline(args.plan.readAges, args.plan.rssAges)) {
      if (load === undefined && args.plan.clients > 0 && event.age >= (REQUEST_AGES_SECONDS[0] ?? 0) && event.age <= lastRead) {
        await at(REQUEST_AGES_SECONDS[0] ?? 0)
        load = startLoad(base, token, args.plan, io)
        io.out(`page-poll load started at age ${clock(REQUEST_AGES_SECONDS[0] ?? 0)}: ${args.plan.clients} clients, every ${args.plan.intervalSeconds} s`)
      }
      await at(event.age)
      if (collector === undefined && args.plan.lastResortEverySeconds !== undefined && event.age >= (REQUEST_AGES_SECONDS[0] ?? 0)) collector = startCollector(base, token, args.plan.lastResortEverySeconds)
      if (event.kind === 'send') {
        failed += await sendRequests(base, token, io)
        if (collector !== undefined) await collector.once()
        io.out(`sent ${replicaRequests().length} requests at age ${clock(event.age)}`)
        continue
      }
      io.out(formatRssLine(event.age, await readRssKb(pid)))
      if (event.kind === 'rss') continue
      await readVmmap(pid, event.age, io)
      if (event.heap) {
        const before = await getHeap(base, token, false)
        const after = await getHeap(base, token, true)
        io.out(formatHeapLine(before, after))
      }
    }
    if (collector !== undefined) {
      const pauses = await collector.stop()
      collector = undefined
      io.out(formatLastResortLine(pauses))
    }
    if (load !== undefined) {
      const result = await load.stop()
      failed += result.failed
      io.out(`page-poll load: ${result.rounds} rounds of ${replicaRequests().length} requests, ${result.failed} failed`)
    }
    return failed === 0 ? 0 : 1
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error))
    return 1
  } finally {
    await load?.stop()
    await collector?.stop().catch(() => [])
    if (child !== undefined) await stopReplica(child)
    if (!args.keep) rmSync(home, { recursive: true, force: true })
  }
}

const usage = (io: ReplicaIo, problem: string): number => {
  io.err(`${problem === '' ? '' : `${problem}\n`}${USAGE}`)
  return 2
}

/** The command: returns the exit code. */
export async function run(argv: readonly string[], io: ReplicaIo): Promise<number> {
  let dry = false
  let keep = false
  let stateDir = join(homedir(), '.local', 'state', 'docketship')
  let cli = resolve('dist/cli.js')
  const plan: ReplicaPlan = { readAges: [HEAP_AGE_SECONDS], rssAges: [], env: {}, clients: 0, intervalSeconds: DEFAULT_LOAD_INTERVAL_SECONDS }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const value = argv[i + 1]
    if (arg === '--dry-run') dry = true
    else if (arg === '--keep') keep = true
    else if (arg === '--state-dir' || arg === '--cli' || arg === '--read-at' || arg === '--rss-at' || arg === '--clients' || arg === '--interval' || arg === '--last-resort-every') {
      if (value === undefined) return usage(io, `${arg} needs a value`)
      i += 1
      if (arg === '--state-dir') stateDir = resolve(value)
      else if (arg === '--cli') cli = resolve(value)
      else if (arg === '--read-at') {
        const ages = value.split(',').map(parseAge)
        if (ages.some((age) => age === undefined)) return usage(io, `--read-at takes ages as m:ss or seconds, separated by commas; got ${JSON.stringify(value)}`)
        plan.readAges = ages as number[]
      } else if (arg === '--rss-at') {
        const ages = parseAges(value)
        if (ages === undefined) return usage(io, `--rss-at takes whole seconds separated by commas, ascending; got ${JSON.stringify(value)}`)
        plan.rssAges = ages
      } else {
        const number = /^\d+$/.test(value) ? Number(value) : undefined
        if (number === undefined || ((arg === '--interval' || arg === '--last-resort-every') && number === 0)) return usage(io, `${arg} takes a ${arg === '--interval' || arg === '--last-resort-every' ? 'positive' : 'whole'} number; got ${JSON.stringify(value)}`)
        if (arg === '--clients') plan.clients = number
        else if (arg === '--last-resort-every') plan.lastResortEverySeconds = number
        else plan.intervalSeconds = number
      }
    } else if (arg === '--env') {
      const eq = value?.indexOf('=') ?? -1
      if (value === undefined || eq < 1) return usage(io, `--env takes KEY=VALUE; got ${JSON.stringify(value)}`)
      plan.env[value.slice(0, eq)] = value.slice(eq + 1)
      i += 1
    } else return usage(io, arg === undefined ? '' : `unknown argument ${arg}`)
  }
  if (dry) {
    dryRun(plan, io)
    return 0
  }
  return replicaRun({ stateDir, cli, keep, plan }, io)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void run(process.argv.slice(2), { out: (line) => process.stdout.write(`${line}\n`), err: (line) => process.stderr.write(`${line}\n`) }).then((code) => process.exit(code))
}
