import { SHARED_TOKEN_DEPRECATION } from '../../../src/config/env-file.js'
import { RepoTokenSchema } from './repo-token.ts'

// The `docketship gh-token` client and the argument parser and REST call it shares with `cli.ts`. This file imports nothing that reaches `sandbox.ts`,
// `serve-live.ts` or `packages/agent`, so `src/github-app/app-write-gh.ts` can import it without closing a cycle through `src/done-check/done-check.ts`.

/** What one hub request needs; `gh-token` needs no more, so `src/github-app/app-write-gh.ts` runs it with these alone. */
export interface TokenDeps {
  env: Readonly<Record<string, string | undefined>>
  fetch: typeof fetch
  out(line: string): void
  err(line: string): void
  /** Waits between tries; absent, a real timer. */
  sleep?(ms: number): Promise<void>
}

const GH_TOKEN_USAGE = 'gh-token <owner/repo> [--json] [--url <url>] [--token <token>]'

/** The #2584 cutover flag that stays and the `Parsed` field it sets. The positive spelling is a no-op (the default is on); `--no-incremental-derive` turns it off. */
const CUTOVER_FLAGS: Readonly<Record<string, 'incrementalDerive' | undefined>> = {
  '--incremental-derive': 'incrementalDerive',
}

/** docketship#5579: the hub store is the only writer, so a hub with one always reads from it. A launch agent that still passes one of these keeps starting; there is no `--no-` spelling. */
const RETIRED_FLAGS: readonly string[] = ['--snapshot-from-store', '--threads-from-store', '--ledger-from-store']

export const USAGE_ERROR = 2

const HINTS: Readonly<Record<number, string>> = {
  401: 'pass --token or set DOCKETSHIP_API_TOKEN (a named API token from Settings)',
  404: 'list services with `docketship hub get /api/system`',
  405: 'this service declares no such verb',
}

export interface Parsed {
  positionals: string[]
  url: string | undefined
  token: string | undefined
  json: boolean
  /** docketship#3986: `hub heap --gc` collects once before the read. */
  gc: boolean
  appBroker: boolean
  hub: string | undefined
  port: number | undefined
  host: string | undefined
  allowCommands: boolean
  /** #2364: the hub appends the agents' activity and token samples to the shared store. Off until the bridges stop (#2368). */
  writeSamples: boolean
  /** #2584 P2: `hub serve --store-path`: the hub's SQLite file. */
  storePath: string | undefined
  /** #2584 P4: `hub serve --incremental-derive`. True unless `--no-incremental-derive` is given. */
  incrementalDerive: boolean
  /** The first of the four cutover flags (either spelling) on the command line, so a command other than `hub serve` can name it in its usage error. */
  cutoverFlag: string | undefined
  /** #2634: `hub serve --state-url`. */
  stateUrl: string | undefined
  /** docketship#2231: the machine a launch with no `environmentId` runs on. */
  defaultMachine: string | undefined
  /** docketship#2254: the automation classes whose owner lease the hub takes; empty by default. Names are checked where the hub starts. */
  automationClasses: string[]
  relay: boolean
  noRelay: boolean
  relaySession: string | undefined
  /** `hub relay-login --config`: the config file to read the `relay` block from. */
  config: string | undefined
  help: boolean
  /** `lesson backfill --from`: the MISTAKES.md to read. */
  from: string | undefined
  /** `lesson backfill --repo`: the repo the lessons belong to (`*` for cross-repo). */
  repo: string | undefined
  /** `lesson backfill --dry-run`: count, contact no hub. `lesson compact --dry-run`: count, write nothing. */
  dryRun: boolean
  /** `lesson compact --closed`: the closed stories, the one set `compact` covers. */
  closed: boolean
  /** `lesson compact --wait` (docketship#4515): wait out a GitHub rate limit and go on. */
  wait: boolean
  /** `lesson rows --check` (docketship#4075): compare the lessons that owe a row with the hub's rows. `lesson carried --check` (docketship#4076): compare the stored briefs with the story rows. */
  check: boolean
  /** `lesson compact --rekey-only` (docketship#4451): the re-key pass alone, with no body write. */
  rekeyOnly?: boolean
}

/** `--url`, `--token` and `--json` anywhere in argv; everything else is positional. A flag that needs a value and has none, or an unknown flag, is a usage error. */
export function parseArgs(argv: readonly string[]): Parsed | string {
  const parsed: Parsed = { positionals: [], url: undefined, token: undefined, json: false, gc: false, appBroker: true, hub: undefined, port: undefined, host: undefined, allowCommands: false, writeSamples: false, storePath: undefined, incrementalDerive: true, cutoverFlag: undefined, stateUrl: undefined, defaultMachine: undefined, automationClasses: [], relay: false, noRelay: false, relaySession: undefined, config: undefined, help: false, from: undefined, repo: undefined, dryRun: false, closed: false, wait: false, check: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    if (arg === '--json') parsed.json = true
    else if (arg === '--gc') parsed.gc = true
    else if (arg === '--no-app-broker') parsed.appBroker = false
    else if (arg === '--help') parsed.help = true
    else if (arg === '--dry-run') parsed.dryRun = true
    else if (arg === '--closed') parsed.closed = true
    else if (arg === '--wait') parsed.wait = true
    else if (arg === '--check') parsed.check = true
    else if (arg === '--rekey-only') parsed.rekeyOnly = true
    else if (arg === '--relay') parsed.relay = true
    else if (arg === '--no-relay') parsed.noRelay = true
    else if (arg === '--allow-commands') parsed.allowCommands = true
    else if (arg === '--write-samples') parsed.writeSamples = true
    else if (RETIRED_FLAGS.includes(arg)) parsed.cutoverFlag ??= arg
    else if (Object.hasOwn(CUTOVER_FLAGS, arg.replace(/^--no-/, '--'))) {
      const key = CUTOVER_FLAGS[arg.replace(/^--no-/, '--')]!
      parsed[key] = !arg.startsWith('--no-')
      parsed.cutoverFlag ??= arg
    }
    else if (arg === '--host') {
      const value = argv[i + 1]
      if (value === undefined || value === '' || value.startsWith('--')) return '--host needs an address'
      parsed.host = value
      i += 1
    }
    else if (arg === '--state-url') {
      const value = argv[i + 1]
      if (value === undefined || value === '') return '--state-url needs a state store url'
      parsed.stateUrl = value
      i += 1
    }
    else if (arg === '--store-path') {
      const value = argv[i + 1]
      if (value === undefined || value === '') return '--store-path needs a file path'
      parsed.storePath = value
      i += 1
    }
    else if (arg === '--default-machine') {
      const value = argv[i + 1]
      if (value === undefined || value === '') return '--default-machine needs a machine id'
      parsed.defaultMachine = value
      i += 1
    }
    else if (arg === '--automation-classes') {
      const value = argv[i + 1]
      if (value === undefined || value === '') return '--automation-classes needs a comma-separated class list'
      parsed.automationClasses = value.split(',').map((n) => n.trim()).filter((n) => n !== '')
      i += 1
    }
    else if (arg === '--from' || arg === '--repo') {
      const value = argv[i + 1]
      if (value === undefined || value === '') return `${arg} needs a value`
      if (arg === '--from') parsed.from = value
      else parsed.repo = value
      i += 1
    }
    else if (arg === '--config') {
      const value = argv[i + 1]
      if (value === undefined || value === '') return '--config needs a path'
      parsed.config = value
      i += 1
    }
    else if (arg === '--relay-session') {
      const value = argv[i + 1]
      if (value === undefined) return '--relay-session needs a value'
      parsed.relaySession = value
      i += 1
    }
    else if (arg === '--hub' || arg === '--port') {
      const value = argv[i + 1]
      if (value === undefined) return `${arg} needs a value`
      if (arg === '--port') {
        if (!/^[0-9]{1,5}$/.test(value) || Number(value) > 65_535) return `--port needs a number from 0 to 65535, got ${value}`
        parsed.port = Number(value)
      } else parsed.hub = value
      i += 1
    }
    else if (arg === '--url' || arg === '--token') {
      const value = argv[i + 1]
      if (value === undefined) return `${arg} needs a value`
      if (arg === '--url') parsed.url = value
      else parsed.token = value
      i += 1
    } else if (arg.startsWith('--')) return `unknown flag ${arg}`
    else parsed.positionals.push(arg)
  }
  return parsed
}

/** `/api/threads` stays as it is; `threads/abc:settle` becomes `/api/threads/abc:settle`. */
export const apiPath = (target: string): string => (target.startsWith('/') ? target : `/api/${target}`)

/**
 * The request URL: the base's origin and path prefix, then the target's path. A target that could name another host
 * (`//host/x`, a scheme, a backslash) is refused, and the joined URL must still have the base's origin.
 */
function joinUrl(base: string, path: string): string | undefined {
  if (path.startsWith('//') || path.includes('://') || path.includes('\\')) return undefined
  let parsed: URL
  try {
    parsed = new URL(base)
  } catch {
    return undefined
  }
  const joined = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}${path}`
  try {
    return new URL(joined).origin === parsed.origin ? joined : undefined
  } catch {
    return undefined
  }
}

/** What one Feathers REST call came to: the body of a 2xx, or the exit code after the error was reported to stderr, with the HTTP status when the hub answered one. */
export type Sent = { ok: true; text: string } | { ok: false; code: number; status?: number }

/** The waits before the second and third try of a call that is safe to repeat. A hub whose event loop stalls has answered again within 8 s (2026-12-24). */
const RETRY_WAITS_MS: readonly number[] = [2_000, 8_000]

/** One try: the hub's answer with its body, or the error that kept it from arriving. */
type Try = { response: Response; text: string } | { error: unknown }

/** True when no answer of the hub's own arrived: the connection failed, or a proxy in front of it answered with an empty body. The hub puts a body on every error it sends. */
const unanswered = (t: Try): boolean => 'error' in t || (!t.response.ok && t.text.trim() === '')

/** One Feathers REST call. A Feathers error prints the body and a hint to stderr; `hints` override the generic hint of a status. `retryWaits` repeats a call the hub never answered, so only a call that is safe to send twice passes it. */
export async function send(method: 'GET' | 'POST', path: string, body: string | undefined, parsed: Parsed, deps: TokenDeps, hints: Readonly<Record<number, string>> = {}, retryWaits: readonly number[] = []): Promise<Sent> {
  const base = parsed.url ?? deps.env.DOCKETSHIP_HUB_URL
  // #3300: a named API token first; the shared hub token still works for one more minor version and says so.
  const named = deps.env.DOCKETSHIP_API_TOKEN
  const shared = deps.env.DOCKETSHIP_HUB_TOKEN
  const token = parsed.token ?? (named !== undefined && named !== '' ? named : shared)
  if (parsed.token === undefined && (named === undefined || named === '') && shared !== undefined && shared !== '') deps.err(SHARED_TOKEN_DEPRECATION)
  if (base === undefined || base === '') {
    deps.err('no hub url: pass --url or set DOCKETSHIP_HUB_URL')
    return { ok: false, code: USAGE_ERROR }
  }
  if (token === undefined || token === '') {
    deps.err('no token: pass --token or set DOCKETSHIP_API_TOKEN (a named API token from Settings)')
    return { ok: false, code: USAGE_ERROR }
  }
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const url = joinUrl(base, path)
  if (url === undefined) {
    deps.err(`the target ${path} does not stay on the hub at ${base}`)
    return { ok: false, code: USAGE_ERROR }
  }
  const once = async (): Promise<Try> => {
    try {
      const response = await deps.fetch(url, { method, headers, ...(body === undefined ? {} : { body }) })
      return { response, text: await response.text() }
    } catch (error) {
      return { error }
    }
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }))
  let tried = await once()
  for (const wait of retryWaits) {
    if (!unanswered(tried)) break
    await sleep(wait)
    tried = await once()
  }
  if ('error' in tried) {
    deps.err(`could not reach ${base}: ${tried.error instanceof Error ? tried.error.message : String(tried.error)}`)
    deps.err('hint: start a hub with `docketship hub sandbox` or check --url')
    return { ok: false, code: 1 }
  }
  const { response, text } = tried
  if (response.ok) return { ok: true, text }
  deps.err(text.trim() === '' ? `the hub at ${base} answered HTTP ${response.status} with an empty body` : text)
  const hint = hints[response.status] ?? HINTS[response.status]
  if (hint !== undefined) deps.err(`hint: ${hint}`)
  return { ok: false, code: 1, status: response.status }
}

const GITHUB_NAME = /^[A-Za-z0-9_.-]+$/

const TOKEN_HINTS: Readonly<Record<number, string>> = {
  404: 'the hub serves only registered repos',
  503: 'only `No GitHub App installation covers the requested repo` means the repo has no App',
}

/** `owner/name` as the two path segments the hub routes on, or undefined when either half is not a plain GitHub name. */
export function repoPath(repo: string | undefined): string | undefined {
  const [owner, name, ...rest] = (repo ?? '').split('/')
  if (owner === undefined || name === undefined || rest.length > 0) return undefined
  const plain = (value: string): boolean => GITHUB_NAME.test(value) && value !== '.' && value !== '..'
  return plain(owner) && plain(name) ? `/api/repos/${owner}/${name}` : undefined
}


/** `docketship gh-token <owner/repo>`: prints the hub's App installation token for the repo, and nothing else, on stdout. */
export async function ghTokenCli(argv: readonly string[], deps: TokenDeps): Promise<number> {
  const parsed = parseArgs(argv)
  if (typeof parsed === 'string') {
    deps.err(`${parsed}\nusage: ${GH_TOKEN_USAGE}`)
    return USAGE_ERROR
  }
  const [repo, ...extra] = parsed.positionals
  const base = repoPath(repo)
  if (!parsed.appBroker) {
    deps.err(`--no-app-broker belongs to hub sandbox\nusage: ${GH_TOKEN_USAGE}`)
    return USAGE_ERROR
  }
  if (base === undefined || extra.length > 0) {
    deps.err(`usage: ${GH_TOKEN_USAGE}`)
    return USAGE_ERROR
  }
  const sent = await send('POST', `${base}:token`, '{}', parsed, deps, TOKEN_HINTS, RETRY_WAITS_MS)
  if (!sent.ok) return sent.code
  let body: unknown
  try {
    body = JSON.parse(sent.text)
  } catch {
    body = undefined
  }
  const token = RepoTokenSchema.safeParse(body)
  if (!token.success) {
    deps.err('the hub answered with no token')
    return 1
  }
  if (parsed.json) deps.out(JSON.stringify({ token: token.data.token, expiresAt: token.data.expiresAt }))
  else {
    deps.out(token.data.token)
    deps.err(`expires ${token.data.expiresAt}`)
  }
  return 0
}
