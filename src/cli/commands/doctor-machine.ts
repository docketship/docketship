// #3307: `docketship doctor`'s machine checks. One line per check: `ok <name> ...`, `fail <name> ...; fix: <step>`, or `skip <name>: ...`.
// Every probe is injected, so a test runs the checks without a T3, a tailnet or a Claude install.
import { errorMessage } from '../../util/errors.js'
import { missingT3Columns, T3_READ_SCHEMA } from '../../t3/read-schema.js'
import type { RepoTokenProbe } from './doctor-repo-token.js'
import { compareT3Versions, SUPPORTED_T3, supportedT3Range } from '../../t3/supported.js'

export interface DoctorProbes {
  /** The running Node, such as `24.1.0`. */
  nodeVersion: string
  /** `engines.node` from package.json, such as `>=24`. Absent: no version check. */
  nodeRange?: string
  /** Runs a program and resolves its stdout; rejects when it is missing or exits non-zero. */
  run(file: string, args: string[]): Promise<string>
  /** T3's `/.well-known/t3/environment` at `url`; rejects when T3 is unreachable or answers a shape without a protocol version. */
  t3Environment(url: string): Promise<{ serverVersion: string; orchestrationProtocolVersion: number }>
  t3Url?: string
  t3DbPath: string
  /** The column names of one T3 projection table, null when the table is absent. Throws when the database cannot be opened. */
  t3Columns(table: string): string[] | null
  /** Whether `DOCKETSHIP_API_TOKEN` or the deprecated `DOCKETSHIP_HUB_TOKEN` is set (the bearer `agent run` reads); the value never travels here. */
  hubToken: 'set' | 'unset'
  /** What the config holds: flags, and the scheme of `stateStore.url` (`sqlite`); no secret, path or URL travels here. Absent: the config did not load. */
  config?: { githubApp: boolean; stateStore: string | undefined; relay: boolean }
  /** #135: the hub URL, the env file's credential kinds and the HTTP call for the repo-token check, which `doctor` runs against the registry's first GitHub repo. Absent: the check does not run. */
  repoToken?: RepoTokenProbe
}

/** True when `version` (`24.1.0`) satisfies a `>=N` range; any other range shape passes, since only `>=N` is in package.json. */
export function nodeSatisfies(version: string, range: string): boolean {
  const min = /^>=\s*(\d+)/.exec(range)
  return min === null || Number(version.split('.')[0]) >= Number(min[1])
}

const noConfig = 'no config found'

/** Runs every check, prints one line each through `out`, and returns how many failed. */
export async function runMachineChecks(probes: DoctorProbes, out: (line: string) => void): Promise<number> {
  let failed = 0
  const fail = (name: string, problem: string, fix: string): void => {
    failed += 1
    out(`fail ${name}: ${problem}; fix: ${fix}`)
  }

  if (probes.nodeRange !== undefined && !nodeSatisfies(probes.nodeVersion, probes.nodeRange)) {
    fail(`node ${probes.nodeVersion}`, `needs ${probes.nodeRange}`, 'install a newer Node (nvm install 24)')
  } else out(`ok node ${probes.nodeVersion}`)

  try {
    const status = JSON.parse(await probes.run('tailscale', ['status', '--json'])) as { Self?: { DNSName?: string } }
    const dns = status.Self?.DNSName?.replace(/\.$/, '')
    if (dns === undefined || dns === '') fail('tailscale', 'signed out, no tailnet name', 'run `tailscale up`')
    else out(`ok tailscale hub URL https://${dns}/`)
  } catch (error) {
    fail('tailscale', errorMessage(error), 'install Tailscale (https://tailscale.com/download) and run `tailscale up`')
  }

  await checkT3(probes, out, fail)

  for (const [name, program, args, fix] of [
    ['claude', 'claude', ['--version'], 'install Claude Code (https://claude.com/claude-code)'],
    ['gh', 'gh', ['auth', 'status'], 'install gh (brew install gh) and run `gh auth login`'],
  ] as const) {
    try {
      const text = (await probes.run(program, [...args])).trim().split('\n')[0] ?? ''
      out(`ok ${name}${name === 'claude' && text !== '' ? ` ${text}` : ''}`)
    } catch (error) {
      fail(name, errorMessage(error).split('\n')[0] ?? 'failed', fix)
    }
  }

  const config = probes.config
  if (config === undefined) fail('github-app', noConfig, 'run `docketship setup`')
  else if (config.githubApp) out('ok github-app configured')
  else fail('github-app', 'not configured', 'run `docketship setup` to register this install\'s GitHub App')
  if (config === undefined) fail('state-store', noConfig, 'run `docketship setup`')
  else if (config.stateStore === 'sqlite' || config.stateStore === 'memory') out(`ok state-store ${config.stateStore}`)
  else if (config.stateStore !== undefined) fail('state-store', 'the configured URL names a store the hub cannot open (sqlite: and memory: only)', 'set stateStore.url in the config to sqlite:<path>, or run `docketship setup`')
  else fail('state-store', 'not configured', 'run `docketship setup`, or set stateStore.url in the config')

  if (probes.hubToken === 'set') out('ok agent-link DOCKETSHIP_API_TOKEN or DOCKETSHIP_HUB_TOKEN is set')
  else out('skip agent-link: neither DOCKETSHIP_API_TOKEN nor DOCKETSHIP_HUB_TOKEN is set (only a Mac that runs `docketship agent run` needs one)')

  out(config?.relay === true ? 'ok relay configured' : 'skip relay: none configured (optional)')
  return failed
}

async function checkT3(probes: DoctorProbes, out: (line: string) => void, fail: (name: string, problem: string, fix: string) => void): Promise<void> {
  const range = supportedT3Range()
  if (probes.t3Url === undefined) {
    fail('t3', `no t3Url in the config (supported: ${range})`, 'run `docketship setup`')
  } else {
    try {
      const env = await probes.t3Environment(probes.t3Url)
      const name = `t3 ${env.serverVersion}`
      if (env.orchestrationProtocolVersion !== SUPPORTED_T3.protocol) {
        fail(name, `reports protocol ${env.orchestrationProtocolVersion}; supported is ${range}`, `install a T3 Code in that range, or update docketship (T3 Code ${SUPPORTED_T3.testedVersion} is the tested build)`)
      } else if (compareT3Versions(env.serverVersion, SUPPORTED_T3.minVersion) < 0) {
        fail(name, `is older than ${SUPPORTED_T3.minVersion}; supported is ${range}`, 'update T3 Code (`npx t3@latest --version` shows the latest)')
      } else out(`ok ${name}, protocol ${env.orchestrationProtocolVersion} (supported: ${range})`)
    } catch (error) {
      fail(`t3 ${probes.t3Url}`, `cannot read its environment: ${errorMessage(error)} (supported: ${range})`, 'start T3 Code, or correct t3Url in the config')
    }
  }

  let missing: string[]
  try {
    missing = missingT3Columns(probes.t3Columns)
  } catch (error) {
    fail(`t3-database ${probes.t3DbPath}`, `cannot open: ${errorMessage(error)}`, 'start T3 Code once so it creates its database, or set T3_STATE_DB')
    return
  }
  if (missing.length > 0) fail('t3-database', `missing ${missing.join(', ')} (supported: ${range})`, 'install a T3 Code in that range, or update docketship to a release that reads this T3')
  else out(`ok t3-database ${Object.keys(T3_READ_SCHEMA).length} tables, ${Object.values(T3_READ_SCHEMA).flat().length} columns`)
}
