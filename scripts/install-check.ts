// docketship#5160: the checks `.github/workflows/clean-install.yml` runs on a fresh macOS, Linux or WSL2 machine after `docketship setup`, `join` and `uninstall`.
// Each subcommand checks the install of the user that runs it (its HOME), prints one line per problem and exits 1 on any. `scripts/install-matrix.sh` runs it as each fresh user.
// It imports node builtins only and runs under `node --experimental-strip-types` from a copy outside the checkout, where no node_modules exists.
//
//   stand-ins [<dir>] [--no-agent] [--tailscale] [--login <name>] write the fake t3, claude, gh (and tailscale) into <dir>, default ~/.local/bin
//   installed <version> [hub] [agent] [--hub-only]                 the named service files run the fixed copy and are running; the others are absent
//   hub-up [--url <u>] [--settle <s>]                               GET /api/build answers 200, and after <s> seconds the hub service has not restarted
//   pair <code-hub-url> [--url <u>]                                 prints a pairing code the hub issued (the env file's hub token authenticates)
//   api-token-digest                                               (in the joined home) the digest of the DOCKETSHIP_API_TOKEN join wrote
//   machine --digest <hex> [--url <u>] [--id <host>]               the hub lists that named API token, and the machine with a connected agent
//   health <file>                                                   the saved output of `docketship health` has a `store up: sqlite <home>/.local/state/docketship/hub-state.sqlite` line and a relay line that is not down
//   uninstalled [--no-jobs]                                         no service file, no fixed copy, no skill links; --no-jobs: launchd holds neither job either
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_URL = 'http://127.0.0.1:8977'
const SERVICES = { hub: { label: 'com.docketship.docketship-hub', unit: 'docketship-hub.service' }, agent: { label: 'com.docketship.docketship-agent', unit: 'docketship-agent.service' } } as const
type Service = keyof typeof SERVICES
const SKILLS = ['docketship', 'docketship-issue-loop', 'docketship-conductor']
const TAILNET_STATUS = '{"BackendState":"Running","Self":{"DNSName":"ci-mac.tailnet.example."}}'

// ---- pure parts (tests/unit/install-check.test.ts) ----

/** `KEY=VALUE` lines; comments, blanks and other lines skipped, one pair of surrounding quotes removed. The same rules as `src/config/env-file.ts`. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('#')) continue
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (match === null) continue
    const value = match[2] ?? ''
    out[match[1] ?? ''] = /^(["']).*\1$/.test(value) && value.length >= 2 ? value.slice(1, -1) : value
  }
  return out
}

const unxml = (value: string): string => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** The cli.js a plist or unit runs: the argument before `hub` or `agent`. */
function serviceCliPath(content: string): string | undefined {
  const plist = /<string>([^<]*)<\/string>\s*<string>(?:hub|agent)<\/string>/.exec(content)
  if (plist !== null) return unxml(plist[1] ?? '')
  const unit = /"((?:[^"\\]|\\.)*)" "(?:hub|agent)"/.exec(content)
  return unit === null ? undefined : (unit[1] ?? '').replace(/\\(.)/g, '$1').replace(/%%/g, '%')
}

/** The PATH a plist's `PATH` key or a unit's `Environment=PATH=` line sets. */
function servicePath(content: string): string | undefined {
  const plist = /<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(content)
  if (plist !== null) return unxml(plist[1] ?? '')
  const quoted = /^Environment="PATH=((?:[^"\\]|\\.)*)"$/m.exec(content)
  if (quoted !== null) return (quoted[1] ?? '').replace(/\\(.)/g, '$1').replace(/%%/g, '%')
  const bare = /^Environment=PATH=(.*)$/m.exec(content)
  return bare === null ? undefined : (bare[1] ?? '').replace(/%%/g, '%')
}

/** What a service file lacks: it runs `<home>/.local/share/docketship/<version>/node_modules/docketship/dist/cli.js` (#5178) and its PATH holds `<home>/.local/bin` (#5177).
 * `homes` lists every spelling of HOME (macOS temp dirs sit under both /var and /private/var). */
export function serviceProblems(content: string, want: { homes: readonly string[]; version: string }): string[] {
  const problems: string[] = []
  const home = want.homes[0] ?? ''
  const fixedTail = `/.local/share/docketship/${want.version}/node_modules/docketship/dist/cli.js`
  const cli = serviceCliPath(content)
  if (cli === undefined) problems.push('the service file names no docketship cli.js')
  else if (!want.homes.some((h) => cli === `${h}${fixedTail}`)) problems.push(`the service runs ${cli}, not ${home}${fixedTail}`)
  const path = servicePath(content)
  if (path === undefined) problems.push(`the service sets no PATH, so it cannot find ${home}/.local/bin`)
  else if (!want.homes.some((h) => path.split(':').includes(`${h}/.local/bin`))) problems.push(`the service PATH ${path} lacks ${home}/.local/bin`)
  return problems
}

/** `systemctl --user show <unit> -p ActiveState -p NRestarts`. */
export function systemdState(show: string): { active: boolean; restarts: number | undefined } {
  const fields = parseEnvFile(show)
  const restarts = fields.NRestarts === undefined || !/^\d+$/.test(fields.NRestarts) ? undefined : Number(fields.NRestarts)
  return { active: fields.ActiveState === 'active', restarts }
}

/** `launchctl print gui/<uid>/<label>`: whether the job runs now and how many times launchd started it. */
export function launchdState(print: string): { running: boolean; runs: number | undefined } {
  const state = /^\s*state = (.+)$/m.exec(print)?.[1]?.trim()
  const runs = /^\s*runs = (\d+)$/m.exec(print)?.[1]
  return { running: state === 'running', runs: runs === undefined ? undefined : Number(runs) }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The SHA-256 hex digest of a token: the id the hub gives a named API token in `GET /api/api-tokens`. */
export function tokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * What the hub's answers lack for a joined machine. `join` redeems a pairing code to a named `write` API token (docketship#3) and writes it as DOCKETSHIP_API_TOKEN;
 * `GET /api/api-tokens` lists it under its digest. `GET /api/machines/<id>` says whether the agent is connected (its `tokens` counts only the per-machine tokens an older hub hands out),
 * and `GET /api/setup-page` lists the machine.
 */
export function machineProblems(machine: unknown, setupPage: unknown, apiTokens: unknown, digest: string, id: string): string[] {
  const problems: string[] = []
  if (!isRecord(machine) || typeof machine.connected !== 'boolean') problems.push(`GET /api/machines/${id} answered no machine`)
  const listed = isRecord(apiTokens) ? apiTokens.tokens : undefined
  if (!Array.isArray(listed)) problems.push('GET /api/api-tokens answered no tokens list')
  else if (!listed.some((entry) => isRecord(entry) && entry.id === digest)) problems.push(`GET /api/api-tokens lists no token with the digest ${digest.slice(0, 12)} of the key join wrote for ${id}`)
  if (isRecord(machine) && typeof machine.connected === 'boolean' && machine.connected !== true) problems.push("the machine's agent is not connected")
  const machines = isRecord(setupPage) ? setupPage.machines : undefined
  if (!Array.isArray(machines)) problems.push('GET /api/setup-page answered no machines list')
  else if (!machines.some((entry) => isRecord(entry) && entry.id === id)) problems.push(`GET /api/setup-page lists no machine ${id}`)
  return problems
}

/**
 * What the output of `docketship health` (docs/self-hosting.md, "Health checks") lacks after `setup` in a fresh home: a `store up: sqlite <home>/.local/state/docketship/hub-state.sqlite, ...` line
 * and a `relay` line that is `off` (no relay configured, the fresh-home case) or `up`. `homes` lists every spelling of HOME.
 */
export function healthProblems(output: string, homes: readonly string[]): string[] {
  const problems: string[] = []
  const lines = output.split('\n').map((line) => line.trim())
  const lineOf = (name: string): string | undefined => lines.find((line) => line.startsWith(`${name} `))
  const reason = (line: string): string => {
    const at = line.indexOf(': ')
    return at === -1 ? '' : `: ${line.slice(at + 2)}`
  }
  const store = lineOf('store')
  if (store === undefined) problems.push('the health output has no store line')
  else if (store.startsWith('store down')) problems.push(`the store line reads down, not up${reason(store)}`)
  else if (!store.startsWith('store up')) problems.push(`the store line reads neither up nor down: ${store}`)
  else if (!homes.some((h) => store.startsWith(`store up: sqlite ${h}/.local/state/docketship/hub-state.sqlite`))) {
    problems.push(`the store line names no sqlite file at ${homes[0] ?? ''}/.local/state/docketship/hub-state.sqlite: ${store}`)
  }
  const relay = lineOf('relay')
  if (relay === undefined) problems.push('the health output has no relay line')
  else if (relay.startsWith('relay down')) problems.push(`the relay line reads down${reason(relay)}`)
  return problems
}

/** The fake programs a fresh machine gets in place of T3 Code, Claude Code, a signed-in gh and (macOS, where preflight requires it) a signed-in Tailscale. */
export function standIns(options: { agent: boolean; tailscale: boolean; login: string }): Record<string, string> {
  const head = '#!/bin/sh\n# docketship#5160: a stand-in written by scripts/install-check.ts for the clean-install matrix.\n'
  const files: Record<string, string> = {
    // Answers preflight's two probes; every other call goes to the real gh when one is on PATH (the hub's repo reads then fail as signed out, which the matrix does not check).
    gh: `${head}case "$*" in
  "auth status") echo "Logged in to github.com account ${options.login} (stand-in)"; exit 0 ;;
  "api user --jq .login") echo "${options.login}"; exit 0 ;;
esac
self_dir=$(cd "$(dirname "$0")" && pwd)
real=$(PATH=$(printf '%s' "$PATH" | tr ':' '\\n' | grep -vxF "$self_dir" | paste -sd: -) command -v gh || true)
[ -n "$real" ] || { echo "gh stand-in: no real gh for: $*" >&2; exit 1; }
exec "$real" "$@"
`,
  }
  if (options.agent) {
    files.t3 = `${head}[ "$1" = "--version" ] && { echo "t3 0.0.0-stand-in"; exit 0; }
case "$1 $2 $3" in
  "auth session issue") echo '{"token":"stand-in","sessionId":"s"}'; exit 0 ;;
  "auth session revoke") exit 0 ;;
esac
echo "t3 stand-in: no answer for: $*" >&2
exit 1
`
    files.claude = `${head}[ "$1" = "--version" ] && { echo "0.0.0 (Claude Code stand-in)"; exit 0; }
echo "claude stand-in: no answer for: $*" >&2
exit 1
`
  }
  if (options.tailscale) {
    files.tailscale = `${head}case "$1" in
  status) echo '${TAILNET_STATUS}'; exit 0 ;;
  serve) exit 0 ;;
esac
exit 1
`
  }
  return files
}

// ---- effects ----

interface Io {
  out(line: string): void
  problem(line: string): void
}

const home = (): string => homedir()
/** Every spelling of HOME: as set, and with symlinks resolved. */
const homes = (): string[] => [...new Set([home(), existsSync(home()) ? realpathSync(home()) : home()])]
const darwin = process.platform === 'darwin'
const serviceFile = (service: Service): string => (darwin ? join(home(), 'Library/LaunchAgents', `${SERVICES[service].label}.plist`) : join(home(), '.config/systemd/user', SERVICES[service].unit))
const run = (file: string, args: string[]): { ok: boolean; stdout: string } => {
  const result = spawnSync(file, args, { encoding: 'utf8' })
  return { ok: result.status === 0, stdout: result.stdout ?? '' }
}
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const flag = (args: string[], name: string): string | undefined => {
  const at = args.indexOf(name)
  return at === -1 ? undefined : args[at + 1]
}
/** Lists a path that exists, a dangling symlink included. */
const present = (path: string): boolean => {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/** Whether the service runs now and has not been restarted: systemd's NRestarts is 0, launchd started the job once. */
function serviceRunning(service: Service): { running: boolean; restarted: boolean; detail: string } {
  if (darwin) {
    const printed = run('launchctl', ['print', `gui/${userInfo().uid}/${SERVICES[service].label}`])
    const state = launchdState(printed.stdout)
    return { running: printed.ok && state.running, restarted: (state.runs ?? 0) > 1, detail: `launchd runs=${state.runs ?? '?'}` }
  }
  const state = systemdState(run('systemctl', ['--user', 'show', SERVICES[service].unit, '-p', 'ActiveState', '-p', 'NRestarts']).stdout)
  return { running: state.active, restarted: (state.restarts ?? 0) > 0, detail: `NRestarts=${state.restarts ?? '?'}` }
}

function hubToken(): string | undefined {
  const path = join(home(), '.config/docketship/env')
  const token = existsSync(path) ? parseEnvFile(readFileSync(path, 'utf8')).DOCKETSHIP_HUB_TOKEN : undefined
  return token === '' ? undefined : token
}

async function getJson(url: string, token: string): Promise<{ status: number; body: unknown }> {
  try {
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) })
    const text = await res.text()
    try {
      return { status: res.status, body: JSON.parse(text) as unknown }
    } catch {
      return { status: res.status, body: text }
    }
  } catch (error) {
    return { status: 0, body: error instanceof Error ? error.message : String(error) }
  }
}

function writeStandIns(args: string[], io: Io): void {
  const dir = args[0] === undefined || args[0].startsWith('--') ? join(home(), '.local/bin') : args[0]
  mkdirSync(dir, { recursive: true })
  const files = standIns({ agent: !args.includes('--no-agent'), tailscale: args.includes('--tailscale'), login: flag(args, '--login') ?? 'ci-user' })
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content)
    chmodSync(join(dir, name), 0o755)
  }
  io.out(`stand-ins in ${dir}: ${Object.keys(files).sort().join(', ')}`)
}

function checkInstalled(args: string[], io: Io): void {
  const [version, ...rest] = args
  if (version === undefined) return io.problem('installed needs the package version')
  const wanted = new Set(rest.filter((arg): arg is Service => arg === 'hub' || arg === 'agent'))
  for (const service of Object.keys(SERVICES) as Service[]) {
    const path = serviceFile(service)
    if (!wanted.has(service)) {
      if (existsSync(path)) io.problem(`${service}: ${path} exists, and this install should have no ${service} service`)
      continue
    }
    if (!existsSync(path)) {
      io.problem(`${service}: no service file at ${path}`)
      continue
    }
    for (const line of serviceProblems(readFileSync(path, 'utf8'), { homes: homes(), version })) io.problem(`${service}: ${line} (${path})`)
    const state = serviceRunning(service)
    if (!state.running) io.problem(`${service}: the service is not running (${state.detail})`)
    else io.out(`${service}: ${path} runs the fixed copy of ${version} and the service is running (${state.detail})`)
  }
  const configPath = join(home(), '.config/docketship/config.json')
  const hubOnly = existsSync(configPath) ? (JSON.parse(readFileSync(configPath, 'utf8')) as { hubOnly?: unknown }).hubOnly === true : false
  if (wanted.has('hub') && hubOnly !== rest.includes('--hub-only')) io.problem(`${configPath} has hubOnly ${hubOnly}, want ${rest.includes('--hub-only')}`)
}

async function checkHubUp(args: string[], io: Io): Promise<void> {
  const url = flag(args, '--url') ?? DEFAULT_URL
  const settle = Number(flag(args, '--settle') ?? '60')
  let status = 0
  for (let tries = 0; tries < 30 && status !== 200; tries++) {
    status = (await getJson(`${url}/api/build`, '')).status
    if (status !== 200) await sleep(2_000)
  }
  if (status !== 200) return io.problem(`GET ${url}/api/build answered ${status} for 60 s, not 200`)
  io.out(`GET ${url}/api/build answered 200; waiting ${settle} s to see the hub stay up`)
  await sleep(settle * 1_000)
  const state = serviceRunning('hub')
  if (!state.running) io.problem(`hub: the service stopped within ${settle} s (${state.detail})`)
  else if (state.restarted) io.problem(`hub: the service restarted within ${settle} s (${state.detail})`)
  else io.out(`hub: still running after ${settle} s, no restart (${state.detail})`)
}

async function issueCode(args: string[], io: Io): Promise<void> {
  const codeHubUrl = args[0]
  const url = flag(args, '--url') ?? DEFAULT_URL
  const token = hubToken()
  if (codeHubUrl === undefined) return io.problem('pair needs the hub URL the code names')
  if (token === undefined) return io.problem('the env file holds no DOCKETSHIP_HUB_TOKEN')
  try {
    const res = await fetch(`${url}/api/setup-page:pair`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ hubUrl: codeHubUrl }), signal: AbortSignal.timeout(10_000) })
    const body = (await res.json()) as { code?: unknown }
    if (res.status !== 200 && res.status !== 201) return io.problem(`POST ${url}/api/setup-page:pair answered ${res.status}`)
    if (typeof body.code !== 'string') return io.problem(`POST ${url}/api/setup-page:pair answered no code`)
    io.out(body.code)
  } catch (error) {
    io.problem(`POST ${url}/api/setup-page:pair failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** In the joined home: prints the digest of the DOCKETSHIP_API_TOKEN `join` wrote, which the hub lists as the token's id. The token itself is never printed. */
function printApiTokenDigest(io: Io): void {
  const path = join(home(), '.config/docketship/env')
  const token = existsSync(path) ? parseEnvFile(readFileSync(path, 'utf8')).DOCKETSHIP_API_TOKEN : undefined
  if (token === undefined || token === '') return io.problem(`${path} holds no DOCKETSHIP_API_TOKEN: join did not write the named token the hub minted`)
  io.out(tokenDigest(token))
}

async function checkMachine(args: string[], io: Io): Promise<void> {
  const url = flag(args, '--url') ?? DEFAULT_URL
  const id = flag(args, '--id') ?? hostname()
  const digest = flag(args, '--digest')
  const token = hubToken()
  if (token === undefined) return io.problem('the env file holds no DOCKETSHIP_HUB_TOKEN')
  if (digest === undefined || !/^[0-9a-f]{64}$/.test(digest)) return io.problem('machine needs --digest <the 64 hex digits that api-token-digest printed in the joined home>')
  let problems: string[] = []
  for (let tries = 0; tries < 45; tries++) {
    problems = machineProblems(
      (await getJson(`${url}/api/machines/${encodeURIComponent(id)}`, token)).body,
      (await getJson(`${url}/api/setup-page`, token)).body,
      (await getJson(`${url}/api/api-tokens`, token)).body,
      digest,
      id,
    )
    if (problems.length === 0) return io.out(`the hub lists ${id} with the named API token join wrote and a connected agent`)
    await sleep(2_000)
  }
  for (const line of problems) io.problem(`after 90 s: ${line}`)
}

function checkHealth(args: string[], io: Io): void {
  const file = args[0]
  if (file === undefined) return io.problem('health needs the file that holds the output of docketship health')
  if (!existsSync(file)) return io.problem(`health: ${file} does not exist`)
  const problems = healthProblems(readFileSync(file, 'utf8'), homes())
  for (const line of problems) io.problem(line)
  if (problems.length === 0) io.out('docketship health names the sqlite store as up and a relay line that is not down')
}

function checkUninstalled(args: string[], io: Io): void {
  const paths = [...(Object.keys(SERVICES) as Service[]).map(serviceFile), join(home(), '.local/share/docketship'), ...SKILLS.map((skill) => join(home(), '.claude/skills', skill))]
  for (const path of paths) if (present(path)) io.problem(`${path} is still there`)
  for (const service of Object.keys(SERVICES) as Service[]) {
    if (!darwin) {
      if (systemdState(run('systemctl', ['--user', 'show', SERVICES[service].unit, '-p', 'ActiveState']).stdout).active) io.problem(`${SERVICES[service].unit} is still active`)
    } else if (args.includes('--no-jobs') && run('launchctl', ['print', `gui/${userInfo().uid}/${SERVICES[service].label}`]).ok) io.problem(`launchd still holds ${SERVICES[service].label}`)
  }
  io.out(`checked ${paths.length} paths and both services`)
}

export async function main(argv: string[], io: Io): Promise<void> {
  const [command, ...args] = argv
  if (command === 'stand-ins') return writeStandIns(args, io)
  if (command === 'installed') return checkInstalled(args, io)
  if (command === 'hub-up') return checkHubUp(args, io)
  if (command === 'pair') return issueCode(args, io)
  if (command === 'api-token-digest') return printApiTokenDigest(io)
  if (command === 'machine') return checkMachine(args, io)
  if (command === 'health') return checkHealth(args, io)
  if (command === 'uninstalled') return checkUninstalled(args, io)
  io.problem(`unknown command ${command ?? '(none)'}: stand-ins, installed, hub-up, pair, api-token-digest, machine, health or uninstalled`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let failed = false
  await main(process.argv.slice(2), {
    out: (line) => console.log(line),
    problem: (line) => {
      failed = true
      console.error(`install-check: ${line}`)
    },
  })
  process.exitCode = failed ? 1 : 0
}
