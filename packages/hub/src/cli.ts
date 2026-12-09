import { z } from 'zod'
import { parseMistakes } from '../../../src/core/mistakes-import.js'
import { owedRow } from '../../../src/core/lesson.js'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { USAGE_ERROR, apiPath, parseArgs, repoPath, send, type Parsed, type Sent } from './cli-http.ts'
import { RepoTokenSchema } from './repo-token.ts'
import { serviceSchemas } from './schemas.ts'

/** Everything the `docketship hub` commands reach outside the package through; the CLI entry (cli-main.ts) supplies the real ones. */
export interface HubCliDeps {
  env: Readonly<Record<string, string | undefined>>
  fetch: typeof fetch
  out(line: string): void
  err(line: string): void
  pid: number
  tmpRoot: string
  now: () => Date
  newId: () => string
  /** Starts listening for SIGTERM and SIGINT; the promise resolves on the first one. */
  untilStopped(): Promise<void>
  /** `hub serve`: runs the live hub until it is stopped and returns the exit code. The CLI entry supplies it; absent, `hub serve` is a usage error. */
  serve?(options: HubServeCliOptions): Promise<number>
  /** `hub relay-login`: signs the hub in to the relay and saves its own session file (`sessionPath`, else the hub default). The CLI entry supplies it. */
  relayLogin?(options: { configPath: string | undefined; sessionPath: string | undefined }): Promise<number>
  /** docketship#4078: `lesson backfill` reads a MISTAKES.md through this and writes nothing. The CLI entry supplies it; absent, `lesson backfill` exits 1. Throws when the file cannot be read. */
  readFile?(path: string): string
  /** docketship#4079: `lesson compact` reads and writes closed issues through this `gh`. The CLI entry supplies it with `sleep`; absent, `lesson compact` exits 1. */
  gh?: Pick<GitHubPort, 'run'>
  sleep?(ms: number): Promise<void>
}

/** What `hub serve` passes the live hub. `relay` is an explicit `--relay` (or a `--relay-session` path); with neither flag nor `noRelay` the hub uses its default session file when one exists (docketship#2367). */
export interface HubServeCliOptions {
  port: number | undefined
  /** docketship#5177: the address the hub binds (`0.0.0.0` when setup runs without Tailscale, so the LAN reaches it). Undefined: 127.0.0.1. */
  host?: string | undefined
  relay: boolean
  noRelay: boolean
  relaySession: string | undefined
  allowCommands: boolean
  defaultMachine: string | undefined
  automationClasses: string[]
  writeSamples: boolean
  /** #2584 P2: the hub's SQLite file; undefined puts `hub.sqlite` in the state directory. */
  storePath: string | undefined
  /** #2584 P4: the rows and the runners read derived rows from the store instead of calling the full derive. */
  incrementalDerive: boolean
  /** #2634: the hub's state store URL (a `sqlite:` URL), used in place of `stateStore.url` and `DOCKETSHIP_STATE_URL`. Undefined: the config's. */
  stateUrl: string | undefined
}

export const GH_USAGE = 'gh get <owner/repo> issues|issue <n>|pulls|pull <n>|checks <n> [--url <url>] [--token <token>]'
export const LESSON_USAGE = 'lesson <id> [--json] [--url <url>] [--token <token>] | lesson backfill --from <MISTAKES.md> [--repo <owner/repo|*>] [--dry-run] [--url <url>] [--token <token>] | lesson compact --closed [--repo <owner/repo>] [--dry-run] [--rekey-only] [--wait] [--url <url>] [--token <token>] | lesson carried --check [--url <url>] [--token <token>] | lesson rows --check [--url <url>] [--token <token>]'

export const HUB_SERVE_USAGE = 'hub serve [--port N] [--host <address>] [--allow-commands] [--default-machine <id>] [--automation-classes <list>] [--write-samples] [--store-path <file>] [--no-incremental-derive] [--state-url <url>] [--relay] [--relay-session <path>] [--no-relay]'

export const HUB_USAGE = 'hub serve [--port N] [--host <address>] [--allow-commands] [--default-machine <id>] [--automation-classes <list>] [--write-samples] [--store-path <file>] [--no-incremental-derive] [--state-url <url>] [--relay] [--relay-session <path>] [--no-relay] | hub relay-login [--config <path>] [--relay-session <path>] | hub sandbox [--json] [--no-app-broker] | hub heap [--gc] [--url <url>] [--token <token>] | hub get <path> [--url <url>] [--token <token>] | hub call <service>[/<id>]:<verb> [json] [--url <url>] [--token <token>]'

async function sandbox(parsed: Parsed, deps: HubCliDeps): Promise<number> {
  const stopped = deps.untilStopped()
  // Loaded here, not at the top: sandbox.ts imports node:sqlite, and Node 24.11 prints an ExperimentalWarning on stderr for every command that loads it (#2324).
  const { startHubSandbox } = await import('./sandbox.ts')
  const hub = await startHubSandbox({ tmpRoot: deps.tmpRoot, token: deps.newId(), appBroker: parsed.appBroker, now: deps.now, newId: deps.newId, log: () => undefined })
  const { url, token, stateDir } = hub
  if (parsed.json) deps.out(JSON.stringify({ url, token, pid: deps.pid, stateDir }))
  else deps.out([`hub sandbox up`, `url: ${url}`, `token: ${token}`, `pid: ${deps.pid}`, `stateDir: ${stateDir}`].join('\n'))
  await stopped
  await hub.stop()
  return 0
}

/** `send`, then print the JSON body to stdout. */
async function request(method: 'GET' | 'POST', path: string, body: string | undefined, parsed: Parsed, deps: HubCliDeps, hints: Readonly<Record<number, string>> = {}): Promise<number> {
  const sent = await send(method, path, body, parsed, deps, hints)
  if (!sent.ok) return sent.code
  deps.out(sent.text === '' ? '' : formatJson(sent.text))
  return 0
}

function formatJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

const HeapLineSchema = z.object({ uptimeSeconds: z.number(), heapUsedBytes: z.number(), heapTotalBytes: z.number(), rssBytes: z.number() })
const MB = 1_000_000

/** docketship#3986: `hub heap [--gc]` prints `uptime=<s> heap=<MB> rss=<MB>` from `GET /api/hub-resource/heap`; `--gc` asks the hub to collect once first. */
async function heap(parsed: Parsed, deps: HubCliDeps): Promise<number> {
  const sent = await send('GET', `/api/hub-resource/heap${parsed.gc ? '?gc=true' : ''}`, undefined, parsed, deps)
  if (!sent.ok) return sent.code
  const reading = HeapLineSchema.safeParse(JSON.parse(sent.text))
  if (!reading.success) {
    deps.err(`the hub answered a heap reading this command cannot read: ${sent.text}`)
    return 1
  }
  const { uptimeSeconds, heapUsedBytes, rssBytes } = reading.data
  deps.out(`uptime=${Math.floor(uptimeSeconds)} heap=${Math.round(heapUsedBytes / MB)} rss=${Math.round(rssBytes / MB)}`)
  return 0
}

/** `docketship hub ...`: returns the exit code. */
export async function hubCli(argv: readonly string[], deps: HubCliDeps): Promise<number> {
  const [sub, ...rest] = argv
  const parsed = parseArgs(rest)
  if (typeof parsed === 'string') {
    deps.err(`${parsed}\nusage: ${HUB_USAGE}`)
    return USAGE_ERROR
  }
  const [first, second, ...extra] = parsed.positionals
  if (sub === 'serve' && first === undefined) {
    if (parsed.help) {
      deps.out(`usage: ${HUB_SERVE_USAGE}\nServes the hub on 127.0.0.1 (default port 8977; --host <address> binds another, such as 0.0.0.0 for the LAN) over its sqlite state store (every key under hub:), read-only (thread commands and :token answer 403 unless --allow-commands), refreshing its GitHub mirror by a backfill every 15 minutes. Needs DOCKETSHIP_HUB_TOKEN and DOCKETSHIP_STATE_URL. With no usable githubApp block in the config, every repo reads through the gh login; with one, a repo the App is installed on reads on its installation token (docketship github-app register registers the App). The hub feeds the mirror from the webhook relay when its own session file exists (default ~/.config/docketship/hub/relay-session, made by docketship hub relay-login); --relay-session <path> names another file, --relay requires one, --no-relay turns the relay off. One process holds the relay at a time (the relay:owner lease); a bridge on the same store keeps its relay client closed while the hub holds it. A SQLite file (default hub.sqlite in the state directory; --store-path <file> names another) is the only store of the mirror's issues and PRs, the agent-reported threads and the launch and automation ledger records; the state store keeps the machine state, the mirror's meta and change log, and every other record set. The hub also derives rows incrementally into that file (only the rows a change names, plus their dependents) and compares them with a full derive about every 10 minutes, logging each difference; --incremental-derive (the default) makes the rows service and the runners read those rows instead of calling the full derive, and --no-incremental-derive turns it off.`)
      return 0
    }
    if (deps.serve === undefined) {
      deps.err(`hub serve is not available here\nusage: ${HUB_USAGE}`)
      return USAGE_ERROR
    }
    if (parsed.noRelay && (parsed.relay || parsed.relaySession !== undefined)) {
      deps.err(`--no-relay cannot be combined with --relay or --relay-session\nusage: ${HUB_SERVE_USAGE}`)
      return USAGE_ERROR
    }
    return deps.serve({ port: parsed.port, ...(parsed.host === undefined ? {} : { host: parsed.host }), relay: parsed.relay || parsed.relaySession !== undefined, noRelay: parsed.noRelay, relaySession: parsed.relaySession, allowCommands: parsed.allowCommands, defaultMachine: parsed.defaultMachine, automationClasses: parsed.automationClasses, writeSamples: parsed.writeSamples, storePath: parsed.storePath, incrementalDerive: parsed.incrementalDerive, stateUrl: parsed.stateUrl })
  }
  if (sub === 'relay-login' && first === undefined) {
    if (deps.relayLogin === undefined) {
      deps.err(`hub relay-login is not available here\nusage: ${HUB_USAGE}`)
      return USAGE_ERROR
    }
    return deps.relayLogin({ configPath: parsed.config, sessionPath: parsed.relaySession })
  }
  if (parsed.writeSamples || parsed.host !== undefined || parsed.storePath !== undefined || parsed.cutoverFlag !== undefined || parsed.stateUrl !== undefined) {
    deps.err(`${parsed.writeSamples ? '--write-samples' : parsed.host !== undefined ? '--host' : parsed.storePath !== undefined ? '--store-path' : parsed.cutoverFlag ?? '--state-url'} belongs to hub serve\nusage: ${HUB_USAGE}`)
    return USAGE_ERROR
  }
  if (parsed.gc && sub !== 'heap') {
    deps.err(`--gc belongs to hub heap\nusage: ${HUB_USAGE}`)
    return USAGE_ERROR
  }
  if (!parsed.appBroker && sub !== 'sandbox') {
    deps.err(`--no-app-broker belongs to hub sandbox\nusage: ${HUB_USAGE}`)
    return USAGE_ERROR
  }
  if (sub === 'sandbox' && first === undefined) return sandbox(parsed, deps)
  if (sub === 'heap' && first === undefined) return heap(parsed, deps)
  if (sub === 'get' && first !== undefined && second === undefined) return request('GET', apiPath(first), undefined, parsed, deps)
  if (sub === 'call' && first !== undefined && extra.length === 0) {
    const body = second ?? '{}'
    try {
      JSON.parse(body)
    } catch {
      deps.err(`the body is not valid JSON: ${body}`)
      return USAGE_ERROR
    }
    return request('POST', apiPath(first), body, parsed, deps)
  }
  deps.err(`usage: ${HUB_USAGE}`)
  return USAGE_ERROR
}

const GH_HINTS: Readonly<Record<number, string>> = {
  404: 'the hub serves only registered repos, and the issue or PR number must exist',
  503: 'the hub could not read GitHub for this record (no App installation covers the repo)',
}
const positiveInteger = (value: string | undefined): string | undefined => (value !== undefined && /^[1-9][0-9]*$/.test(value) ? value : undefined)

/** `docketship gh get <owner/repo> issues|issue <n>|pulls|pull <n>|checks <n>`: reads the hub's GitHub mirror and prints JSON; `checks <n>` lists the check runs of PR `<n>`'s head. */
export async function ghCli(argv: readonly string[], deps: HubCliDeps): Promise<number> {
  const [sub, ...rest] = argv
  const parsed = parseArgs(rest)
  if (typeof parsed === 'string') {
    deps.err(`${parsed}\nusage: ${GH_USAGE}`)
    return USAGE_ERROR
  }
  if (!parsed.appBroker) {
    deps.err(`--no-app-broker belongs to hub sandbox\nusage: ${GH_USAGE}`)
    return USAGE_ERROR
  }
  const [repo, kind, number, ...extra] = parsed.positionals
  const base = repoPath(repo)
  const n = positiveInteger(number)
  const target =
    base === undefined || extra.length > 0 || sub !== 'get'
      ? undefined
      : kind === 'issues' && number === undefined
        ? `${base}/issues`
        : kind === 'pulls' && number === undefined
          ? `${base}/pulls`
          : kind === 'issue' && n !== undefined
            ? `${base}/issues/${n}`
            : kind === 'pull' && n !== undefined
              ? `${base}/pulls/${n}`
              : kind === 'checks' && n !== undefined
                ? `${base}/pulls/${n}/checks`
                : undefined
  if (target === undefined) {
    deps.err(`usage: ${GH_USAGE}`)
    return USAGE_ERROR
  }
  return request('GET', target, undefined, parsed, deps, GH_HINTS)
}

const LESSON_HINTS: Readonly<Record<number, string>> = {
  404: 'the hub holds no lesson with this id; a brief lists ids such as L-41',
  501: 'this hub runs without a hub store, which holds the lessons',
}

/**
 * Reads one lesson through `:fetch`, which records the use (`last_used_at` and a `fetched` event naming this T3 thread). A hub that refuses the verb with 403 (a read token, or a hub without
 * `--allow-commands`) still answers the GET, so the text prints and stderr says the use went unrecorded.
 */
async function fetchLesson(id: string, parsed: Parsed, deps: HubCliDeps): Promise<Sent> {
  const held: string[] = []
  const threadId = deps.env.T3CODE_THREAD_ID
  const body = JSON.stringify(threadId === undefined || threadId === '' ? {} : { threadId })
  const used = await send('POST', `/api/lessons/${id}:fetch`, body, parsed, { ...deps, err: (line) => void held.push(line) }, LESSON_HINTS)
  if (used.ok || used.status !== 403) {
    for (const line of held) deps.err(line)
    return used
  }
  deps.err(`use not recorded: the hub refused POST /api/lessons/${id}:fetch (403)`)
  return send('GET', `/api/lessons/${id}`, undefined, parsed, deps, LESSON_HINTS)
}

/** The most items one `GET /api/lessons` and one `GET /api/rows` answer. */
const LESSON_PAGE = 1000
const ROW_PAGE = 5000

/** Every item of a paged hub list, read with GETs alone; the exit code when a read fails or answers another shape. */
async function readAll<T>(path: string, limit: number, schema: z.ZodType<{ total: number; data: T[] }>, parsed: Parsed, deps: HubCliDeps): Promise<{ ok: true; data: T[] } | { ok: false; code: number }> {
  const all: T[] = []
  for (;;) {
    const sent = await send('GET', `${path}${path.includes('?') ? '&' : '?'}$limit=${limit}&$skip=${all.length}`, undefined, parsed, deps, LESSON_HINTS)
    if (!sent.ok) return sent
    let body: unknown
    try {
      body = JSON.parse(sent.text)
    } catch {
      body = undefined
    }
    const page = schema.safeParse(body)
    if (!page.success) {
      deps.err(`the hub answered ${path} with an unknown shape`)
      return { ok: false, code: 1 }
    }
    all.push(...page.data.data)
    if (page.data.data.length === 0 || all.length >= page.data.total) return { ok: true, data: all }
  }
}

const RowKeysSchema = z.object({ total: z.number(), data: z.array(z.object({ key: z.string() })) })

/**
 * `docketship lesson rows --check` (docketship#4075): every stored lesson that owes a row at this instant (`owedRow`, at the repo threshold the hub answers as `promoteAfter`), held against the hub's `lesson:` rows. It only reads: the rows are derived from the stored
 * lessons, so there is nothing to backfill. Exits 1 when a lesson lacks its row.
 */
async function lessonRowsCheck(parsed: Parsed, deps: HubCliDeps): Promise<number> {
  const lessons = await readAll('/api/lessons', LESSON_PAGE, serviceSchemas.lessons.find.result, parsed, deps)
  if (!lessons.ok) return lessons.code
  const rows = await readAll('/api/rows?kind=lesson', ROW_PAGE, RowKeysSchema, parsed, deps)
  if (!rows.ok) return rows.code
  const listed = new Set(rows.data.map((row) => row.key))
  const at = deps.now().getTime()
  const owing = lessons.data.filter(({ distinctStories, promotion, launch, promoteAfter, ...lesson }) => owedRow({ lesson, distinctStories, promotion, ...(launch === undefined ? {} : { launch }) }, { promoteAfter }, at) !== null)
  const missing = owing.filter((lesson) => !listed.has(`lesson:${lesson.id}`))
  deps.out(`${owing.length} lessons owe a row; ${owing.length - missing.length} have one; ${missing.length} do not`)
  if (missing.length === 0) return 0
  deps.err(`no row for: ${missing.map((lesson) => lesson.id).join(', ')}`)
  return 1
}

const CarriedRowsSchema = z.object({ total: z.number(), data: z.array(z.object({ key: z.string(), carriedLessons: z.object({ lessons: z.array(z.object({ id: z.string() })) }).optional() })) })

/**
 * `docketship lesson carried --check` (docketship#4076): every story row whose launch briefs carried a lesson, held against the stored `carried` events. A row passes when its list is one of its story's briefs
 * in full. It only reads: the row's list is read from the stored events at each compute, so there is nothing to backfill. Exits 1 when a row does not pass.
 */
async function lessonCarriedCheck(parsed: Parsed, deps: HubCliDeps): Promise<number> {
  const lessons = await readAll('/api/lessons?carried=true', LESSON_PAGE, serviceSchemas.lessons.find.result, parsed, deps)
  if (!lessons.ok) return lessons.code
  const rows = await readAll('/api/rows?kind=story', ROW_PAGE, CarriedRowsSchema, parsed, deps)
  if (!rows.ok) return rows.code
  const stories = new Map<string, Map<string, string[]>>()
  for (const { id, carriedBy } of lessons.data) {
    for (const { story, threadId } of carriedBy ?? []) {
      const briefs = stories.get(story) ?? new Map<string, string[]>()
      stories.set(story, briefs.set(threadId, [...(briefs.get(threadId) ?? []), id]))
    }
  }
  const carrying = rows.data.filter((row) => stories.has(row.key))
  const sameIds = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id) => b.includes(id))
  const short = carrying.filter((row) => {
    const listed = row.carriedLessons?.lessons.map((lesson) => lesson.id) ?? []
    return ![...(stories.get(row.key)?.values() ?? [])].some((brief) => sameIds(brief, listed))
  })
  deps.out(`${carrying.length} story rows carried lessons; ${carrying.length - short.length} list them all; ${short.length} do not`)
  if (short.length === 0) return 0
  deps.err(`not listed in full: ${short.map((row) => row.key).join(', ')}`)
  return 1
}

/** `docketship lesson <id>`: reads the lesson from the hub, records the use and prints its text; `--json` prints the row. */
export async function lessonCli(argv: readonly string[], deps: HubCliDeps): Promise<number> {
  const parsed = parseArgs(argv)
  if (typeof parsed === 'string') {
    deps.err(`${parsed}\nusage: ${LESSON_USAGE}`)
    return USAGE_ERROR
  }
  const [id, ...extra] = parsed.positionals
  if (id === 'backfill' && extra.length === 0) return lessonBackfill(parsed, deps)
  if (id === 'compact' && extra.length === 0) return lessonCompact(parsed, deps)
  if (id === 'rows' && extra.length === 0 && parsed.check) return lessonRowsCheck(parsed, deps)
  if (id === 'carried' && extra.length === 0 && parsed.check) return lessonCarriedCheck(parsed, deps)
  if (id === undefined || extra.length > 0 || !/^L-[1-9][0-9]*$/.test(id)) {
    deps.err(`usage: ${LESSON_USAGE}`)
    return USAGE_ERROR
  }
  const sent = await fetchLesson(id, parsed, deps)
  if (!sent.ok) return sent.code
  if (parsed.json) {
    deps.out(sent.text === '' ? '' : formatJson(sent.text))
    return 0
  }
  let body: unknown
  try {
    body = JSON.parse(sent.text)
  } catch {
    body = undefined
  }
  const lesson = serviceSchemas.lessons.get.result.safeParse(body)
  if (!lesson.success) {
    deps.err('the hub answered with no lesson')
    return 1
  }
  deps.out(lesson.data.text)
  return 0
}

const ServedReposSchema = z.array(z.object({ repo: z.string(), enabled: z.boolean() }))
/** A token is asked for again this long before it expires. */
const TOKEN_MARGIN_MS = 5 * 60_000
/** A page of 100 closed PRs runs to a few MB, past `gh`'s default 1 MiB buffer. */
const PAGE_BUFFER_BYTES = 64 * 1024 * 1024

/**
 * `docketship lesson compact --closed [--repo <owner/repo>] [--dry-run] [--rekey-only] [--wait]` (docketship#4079): folds the Guesses and Parked of closed stories in every repo the hub serves, or in one, after re-keying the `owner:` items accepted under an old key (docketship#4451). Each repo's `gh` runs on
 * the hub's App token for it, which spares the owner's `gh` login its rate budget; a repo the hub holds no token for runs on that login.
 */
async function lessonCompact(parsed: Parsed, deps: HubCliDeps): Promise<number> {
  if (!parsed.closed || parsed.repo === '*') {
    deps.err(`usage: ${LESSON_USAGE}`)
    return USAGE_ERROR
  }
  const { gh, sleep } = deps
  if (gh === undefined || sleep === undefined) {
    deps.err('this CLI entry cannot run gh')
    return 1
  }
  let repos = parsed.repo === undefined ? undefined : [parsed.repo]
  if (repos === undefined) {
    const sent = await send('GET', '/api/repo-settings', undefined, parsed, deps)
    if (!sent.ok) return sent.code
    const served = ServedReposSchema.safeParse(JSON.parse(sent.text))
    if (!served.success) {
      deps.err('the hub answered with no repo list')
      return 1
    }
    repos = served.data.filter((entry) => entry.enabled).map((entry) => entry.repo)
  }
  const tokens = new Map<string, { token: string; expires: number } | null>()
  const ghFor = async (repo: string): Promise<Pick<GitHubPort, 'run'>> => {
    let held = tokens.get(repo)
    if (held === undefined || (held !== null && held.expires - TOKEN_MARGIN_MS <= deps.now().getTime())) {
      const base = repoPath(repo)
      const sent = base === undefined ? undefined : await send('POST', `${base}:token`, '{}', parsed, { ...deps, err: () => undefined })
      const token = sent?.ok === true ? RepoTokenSchema.safeParse(JSON.parse(sent.text)) : undefined
      held = token?.success === true ? { token: token.data.token, expires: Date.parse(token.data.expiresAt) } : null
      if (held === null) deps.err(`no App token for ${repo}; gh runs on its own login`)
      tokens.set(repo, held)
    }
    const env = held === null ? undefined : { ...deps.env, GH_TOKEN: held.token }
    return { run: (args, opts) => gh.run(args, { ...opts, maxBuffer: PAGE_BUFFER_BYTES, ...(env === undefined ? {} : { env }) }) }
  }
  const { compactClosedStories } = await import('./outcome-backfill.ts')
  return compactClosedStories({ repos, dryRun: parsed.dryRun, rekeyOnly: parsed.rekeyOnly === true, waitOnRateLimit: parsed.wait, ghFor, sleep, out: (line) => deps.out(line), err: (line) => deps.err(line) })
}

const ExistingLessonsSchema = z.object({
  total: z.number().int(),
  data: z.array(z.object({ text: z.string(), source: z.unknown() })),
})
const SourceHashSchema = z.object({ hash: z.string() })

/** Every stored lesson of `repo`: its text and its source hash, paged through the hub's `find`. */
async function storedLessons(repo: string, parsed: Parsed, deps: HubCliDeps): Promise<{ texts: Set<string>; hashes: Set<string> } | number> {
  const texts = new Set<string>()
  const hashes = new Set<string>()
  const page = 500
  for (let skip = 0; ; skip += page) {
    const sent = await send('GET', `/api/lessons?repo=${encodeURIComponent(repo)}&$limit=${page}&$skip=${skip}`, undefined, parsed, deps, LESSON_HINTS)
    if (!sent.ok) return sent.code
    let body: unknown
    try {
      body = JSON.parse(sent.text)
    } catch {
      body = undefined
    }
    const found = ExistingLessonsSchema.safeParse(body)
    if (!found.success) {
      deps.err('the hub answered with no lesson list')
      return 1
    }
    for (const row of found.data.data) {
      texts.add(row.text)
      const source = SourceHashSchema.safeParse(row.source)
      if (source.success) hashes.add(source.data.hash)
    }
    if (found.data.data.length === 0 || skip + found.data.data.length >= found.data.total) return { texts, hashes }
  }
}

/**
 * `docketship lesson backfill --from <MISTAKES.md> --repo <repo> [--dry-run]` (docketship#4078): each dated entry with a Prevention line becomes an `active` lesson whose source is
 * `{file, heading, hash}`. A lesson whose source hash or text the repo already holds is skipped, so a second run inserts no row and bumps no `seen`. The file is read, never written.
 */
async function lessonBackfill(parsed: Parsed, deps: HubCliDeps): Promise<number> {
  if (parsed.from === undefined || (!parsed.dryRun && parsed.repo === undefined)) {
    deps.err(`${parsed.from === undefined ? '--from needs a MISTAKES.md path' : '--repo is required unless --dry-run'}\nusage: ${LESSON_USAGE}`)
    return USAGE_ERROR
  }
  if (deps.readFile === undefined) {
    deps.err('this CLI entry cannot read files')
    return 1
  }
  let markdown: string
  try {
    markdown = deps.readFile(parsed.from)
  } catch (error) {
    deps.err(`could not read ${parsed.from}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const { entries, lessons, skipped } = parseMistakes(markdown)
  const skippedLines = skipped.map((s) => `  skipped ${s.heading} (${s.reason})`)
  if (parsed.dryRun || parsed.repo === undefined) {
    for (const line of skippedLines) deps.out(line)
    deps.out(`${entries} entries, ${skipped.length} skipped, ${lessons.length} to import`)
    return 0
  }
  const repo = parsed.repo
  const stored = await storedLessons(repo, parsed, deps)
  if (typeof stored === 'number') return stored
  let imported = 0
  let present = 0
  for (const lesson of lessons) {
    if (stored.hashes.has(lesson.hash) || stored.texts.has(lesson.text)) {
      present += 1
      continue
    }
    const body = JSON.stringify({ text: lesson.text, title: lesson.title, repo, paths: [], state: 'active', source: { file: parsed.from, heading: lesson.heading, hash: lesson.hash } })
    const sent = await send('POST', '/api/lessons', body, parsed, deps, LESSON_HINTS)
    if (!sent.ok) return sent.code
    stored.texts.add(lesson.text)
    imported += 1
  }
  for (const line of skippedLines) deps.out(line)
  deps.out(`${entries} entries, ${skipped.length} skipped, ${imported} imported, ${present} already present`)
  return 0
}
