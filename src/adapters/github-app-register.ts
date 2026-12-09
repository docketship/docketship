/**
 * src/adapters/github-app-register.ts
 *
 * LIVE-4a (#121), docketship#3663: `docketship github-app register` registers this install's own GitHub App (named `docketship-<gh login>`, homepage the `origin` remote's repo URL or `--homepage`, #3291) through GitHub's manifest flow.
 *
 * It serves one page on 127.0.0.1 with a button that POSTs the manifest to GitHub. GitHub redirects back to
 * `/callback?code=...`; the command trades the code for the App's key and webhook secret, writes each to
 * ~/.config/docketship/ (0600), merges the `githubApp` block into config.json (docketship#3666), prints what to do next, and exits.
 * The key and secret are never printed or served.
 */
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_PORT = 8975
const PORT_ATTEMPTS = 20
const GITHUB_NEW_APP = 'https://github.com/settings/apps/new'
const CONVERSIONS = 'https://api.github.com/app-manifests'

export interface RegistrationDeps {
  fetch: typeof fetch
  /** Where `~/.config/...` lives. Tests pass a fake. */
  home: string
  log(line: string): void
  /** Echoed by GitHub on the callback, so a stray request to /callback cannot plant another App's key. */
  state: string
  /** The App homepage: the `origin` remote's repo URL (#3291). */
  homepage: string
  /** The `gh` login registering the App; it names the App, since GitHub App names are unique across GitHub. */
  owner: string
}

interface Registrant {
  homepage: string
  owner: string
}

/** An scp-style, `https://` or `ssh://` github.com remote for owner `o` and repo `r` becomes `https://github.com/o/r`; any other remote gives undefined. */
export function homepageFromRemote(remote: string): string | undefined {
  const match = /^(?:git@|(?:ssh|https?):\/\/(?:[^@/]+@)?)github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(remote.trim())
  return match === null ? undefined : `https://github.com/${match[1]}/${match[2]}`
}

/** Reads the homepage from the `origin` remote (unless `homepageOverride` names it) and the owner from `gh api user`. Throws a message naming what is missing. */
export function readRegistrant(run: (cmd: string, args: string[]) => string, homepageOverride?: string): Registrant {
  let homepage = homepageOverride
  if (homepage === undefined) {
    let remote: string
    try {
      remote = run('git', ['remote', 'get-url', 'origin'])
    } catch {
      throw new Error('no origin remote: run this from a checkout whose origin is the GitHub repo that hosts your docketship, or pass --homepage https://github.com/<owner>/<repo>')
    }
    homepage = homepageFromRemote(remote)
    if (homepage === undefined) throw new Error(`the origin remote ${remote.trim()} is not a github.com repo URL; pass --homepage https://github.com/<owner>/<repo>`)
  }
  let owner: string
  try {
    owner = run('gh', ['api', 'user', '--jq', '.login']).trim()
  } catch {
    throw new Error('gh api user failed: run gh auth login')
  }
  if (owner === '') throw new Error('gh api user returned no login: run gh auth login')
  return { homepage, owner }
}

interface CallbackResult {
  status: number
  /** HTML for the browser. Carries neither the key nor the webhook secret. */
  body: string
  exitCode: number
}

export function buildManifest(port: number, registrant: Registrant) {
  const read = 'read'
  return {
    name: `docketship-${registrant.owner}`.slice(0, 34),
    url: registrant.homepage,
    public: false,
    hook_attributes: { url: 'https://example.com/docketship-relay', active: false },
    redirect_url: `http://127.0.0.1:${port}/callback`,
    default_permissions: { metadata: read, contents: read, issues: read, pull_requests: read, checks: read, statuses: read },
    default_events: ['issues', 'issue_comment', 'sub_issues', 'issue_dependencies', 'pull_request', 'pull_request_review', 'check_suite', 'status', 'push'],
  }
}

/** The bridge's default config file, resolved as `src/cli.ts` does (`DEFAULT_CONFIG_DIR/config.json`). */
export function configPathFor(home: string): string {
  return join(home, '.config', 'docketship', 'config.json')
}

const GITHUB_APP_KEY_PATH = '~/.config/docketship/github-app.pem'

type ConfigWrite = { kind: 'wrote' } | { kind: 'present' } | { kind: 'unreadable'; reason: string }

/**
 * Merges `githubApp` into the bridge's config.json (a missing file starts as `{}`), keeping every other key. A file that
 * already holds a `githubApp` block is not rewritten. A file that is not a JSON object is not rewritten either: the key
 * is already on disk and GitHub honours the code once, so the caller reports the failure instead of throwing.
 */
function mergeGithubApp(configPath: string, appId: number): ConfigWrite {
  let config: Record<string, unknown> = {}
  let existed = true
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { kind: 'unreadable', reason: 'it is not a JSON object' }
    config = parsed as Record<string, unknown>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { kind: 'unreadable', reason: error instanceof SyntaxError ? 'it is not valid JSON' : 'it cannot be read' }
    existed = false
  }
  if ('githubApp' in config) return { kind: 'present' }
  config.githubApp = { appId, privateKeyPath: GITHUB_APP_KEY_PATH }
  try {
    // A new file gets 0600 because a hub config can hold the state store URL with its password; an existing file keeps its mode.
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, existed ? undefined : { mode: 0o600 })
  } catch {
    return { kind: 'unreadable', reason: 'it cannot be written' }
  }
  return { kind: 'wrote' }
}

const page = (title: string, text: string): string => `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><p>${escapeHtml(text)}</p>`

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function registerPage(port: number, state: string, registrant: Registrant): string {
  const manifest = escapeHtml(JSON.stringify(buildManifest(port, registrant)))
  return `<!doctype html><meta charset="utf-8"><title>Register docketship</title>
<form method="post" action="${GITHUB_NEW_APP}?state=${encodeURIComponent(state)}">
<input type="hidden" name="manifest" value="${manifest}">
<button type="submit">Register the docketship GitHub App</button>
</form>`
}

function field(body: unknown, key: string): unknown {
  return typeof body === 'object' && body !== null && key in body ? (body as Record<string, unknown>)[key] : undefined
}

/**
 * Trades the manifest `code` for the App. The files are checked before the request because GitHub honours a code
 * once: a refused write after the request would lose the key.
 */
export async function handleCallback(code: string, state: string, deps: RegistrationDeps): Promise<CallbackResult> {
  if (state !== deps.state) {
    deps.log('callback refused: its state does not match this run')
    return { status: 400, body: page('Refused', 'The callback state does not match this run. Nothing was written.'), exitCode: 1 }
  }
  if (!/^[A-Za-z0-9_-]+$/.test(code)) {
    deps.log('callback refused: no usable code')
    return { status: 400, body: page('Refused', 'The callback carried no usable code.'), exitCode: 1 }
  }
  const dir = join(deps.home, '.config', 'docketship')
  const keyPath = join(dir, 'github-app.pem')
  const secretPath = join(dir, 'webhook-secret')
  const existing = [keyPath, secretPath].filter((p) => existsSync(p))
  if (existing.length > 0) {
    deps.log(`refusing to overwrite ${existing.join(' and ')}; move it aside and run again`)
    return { status: 409, body: page('Refused', 'A key or webhook secret file already exists. Nothing was written.'), exitCode: 1 }
  }
  const res = await deps.fetch(`${CONVERSIONS}/${code}/conversions`, {
    method: 'POST',
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'docketship-register-app' },
  })
  if (!res.ok) {
    deps.log(`GitHub answered ${res.status} to the manifest conversion; nothing was written`)
    return { status: 502, body: page('Failed', `GitHub answered ${res.status}. Nothing was written.`), exitCode: 1 }
  }
  const data: unknown = await res.json()
  const id = field(data, 'id')
  const slug = field(data, 'slug')
  const htmlUrl = field(data, 'html_url')
  const pem = field(data, 'pem')
  const secret = field(data, 'webhook_secret')
  if (typeof id !== 'number' || typeof slug !== 'string' || typeof htmlUrl !== 'string' || typeof pem !== 'string' || typeof secret !== 'string') {
    deps.log('GitHub answered the conversion without id, slug, html_url, pem and webhook_secret; nothing was written')
    return { status: 502, body: page('Failed', 'GitHub answered with an unexpected shape. Nothing was written.'), exitCode: 1 }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(keyPath, pem, { mode: 0o600, flag: 'wx' })
  writeFileSync(secretPath, secret, { mode: 0o600, flag: 'wx' })
  deps.log(`registered GitHub App ${slug} (app id ${id})`)
  deps.log(`private key written to ${keyPath}; webhook secret written to ${secretPath} (both 0600)`)
  deps.log(`install it on your account: ${htmlUrl}/installations/new`)
  const configPath = configPathFor(deps.home)
  const written = mergeGithubApp(configPath, id)
  if (written.kind === 'wrote') {
    deps.log(`wrote the githubApp block to ${configPath}; restart the hub to use it`)
  } else if (written.kind === 'present') {
    deps.log(`${configPath} already has a githubApp block; left as it is (this App is app id ${id}, key ${keyPath})`)
  } else {
    deps.log(`could not update ${configPath} (${written.reason}); left as it is. Add this to it:`)
    deps.log(`  "githubApp": { "appId": ${id}, "privateKeyPath": "${GITHUB_APP_KEY_PATH}" }`)
  }
  return { status: 200, body: page('Registered', `Registered ${slug}. Return to the terminal for the next steps.`), exitCode: 0 }
}

interface RegistrationServer {
  port: number
  close(): Promise<void>
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err)
    server.once('error', onError)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError)
      resolve()
    })
  })
}

/** Serves the form and the callback from `port`, or the next free port. `onDone` gets the exit code after a callback. */
export async function startRegistrationServer(
  deps: RegistrationDeps & { port?: number; onDone?: (exitCode: number) => void },
): Promise<RegistrationServer> {
  const first = deps.port ?? DEFAULT_PORT
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const port = (server.address() as { port: number }).port
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(registerPage(port, deps.state, deps))
      return
    }
    if (req.method === 'GET' && url.pathname === '/callback') {
      handleCallback(url.searchParams.get('code') ?? '', url.searchParams.get('state') ?? '', deps)
        .catch((err: unknown) => {
          deps.log(`registration failed: ${err instanceof Error ? err.message.split('\n')[0] : 'unknown error'}`)
          return { status: 500, body: page('Failed', 'Registration failed. See the terminal.'), exitCode: 1 }
        })
        .then((result) => {
          res.writeHead(result.status, { 'content-type': 'text/html; charset=utf-8' }).end(result.body, () => deps.onDone?.(result.exitCode))
        })
      return
    }
    res.writeHead(404).end()
  })
  let bound = false
  for (let attempt = 0; attempt < PORT_ATTEMPTS && !bound; attempt += 1) {
    try {
      await listen(server, first + attempt)
      bound = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err
    }
  }
  if (!bound) throw new Error(`no free port from ${first} to ${first + PORT_ATTEMPTS - 1}`)
  const port = (server.address() as { port: number }).port
  deps.log(`open http://127.0.0.1:${port}/ and press the button`)
  return { port, close: () => new Promise((resolve) => server.close(() => resolve())) }
}

const USAGE = 'usage: docketship github-app register [--port <n>] [--homepage <https://github.com/owner/repo>]'

/** Everything `githubAppMain` reaches outside the process through. Tests pass fakes. */
export interface GithubAppDeps {
  run: (cmd: string, args: string[]) => string
  fetch: typeof fetch
  home: string
  newState(): string
  /** The first port to try; defaults to `DEFAULT_PORT`. `--port` overrides it. */
  port?: number
  out(line: string): void
  err(line: string): void
}

type RegisterArgs = { ok: true; port: number | undefined; homepage: string | undefined } | { ok: false }

function parseRegisterArgs(args: string[]): RegisterArgs {
  if (args[0] !== 'register') return { ok: false }
  let port: number | undefined
  let homepage: string | undefined
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]
    const value = args[i + 1]
    if (arg === '--port' && value !== undefined && /^\d+$/.test(value) && Number(value) <= 65535 && port === undefined) {
      port = Number(value)
      i++
    } else if (arg === '--homepage' && value !== undefined && homepage === undefined) {
      homepage = value
      i++
    } else return { ok: false }
  }
  return { ok: true, port, homepage }
}

/** Runs `github-app register`. Resolves to the exit code after GitHub's callback (0 registered, 1 refused or failed) or at once for a usage or registrant error (2). */
export async function githubAppMain(args: string[], deps: GithubAppDeps): Promise<number> {
  const parsed = parseRegisterArgs(args)
  if (!parsed.ok) {
    deps.err(USAGE)
    return 2
  }
  let homepage: string | undefined
  if (parsed.homepage !== undefined) {
    homepage = homepageFromRemote(parsed.homepage)
    if (homepage === undefined) {
      deps.err(`--homepage ${parsed.homepage} is not a github.com repo URL`)
      return 2
    }
  }
  let registrant: Registrant
  try {
    registrant = readRegistrant(deps.run, homepage)
  } catch (error) {
    deps.err(error instanceof Error ? error.message : 'could not read the origin remote and the gh login')
    return 2
  }
  let server: RegistrationServer | undefined
  return new Promise<number>((resolve, reject) => {
    startRegistrationServer({
      ...registrant,
      fetch: deps.fetch,
      home: deps.home,
      log: deps.out,
      state: deps.newState(),
      port: parsed.port ?? deps.port ?? DEFAULT_PORT,
      // The callback is the only request that ends the run: close the listener, then report the exit code.
      onDone: (exitCode) => {
        void (server?.close() ?? Promise.resolve()).then(() => resolve(exitCode))
      },
    }).then((started) => {
      server = started
    }, reject)
  })
}

/** The real effects: `git` and `gh` through `execFileSync`, the global `fetch`, a random state, and the user's home directory. */
export function realGithubAppDeps(out: (line: string) => void, err: (line: string) => void): GithubAppDeps {
  return {
    run: (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
    fetch,
    home: homedir(),
    newState: () => randomBytes(16).toString('hex'),
    out,
    err,
  }
}
