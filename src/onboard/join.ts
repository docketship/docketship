// docketship#2346: `npx docketship join <code>` adds this machine's agent to a hub. The order protects the code: the T3 token is minted first, so a machine with no T3 CLI fails before the one-time code is spent.
// docketship#3155: a refused code leaves the minted token unused, so the run revokes that T3 session before it exits.
// docketship#5178: run from npm's npx cache, join first copies the package to `~/.local/share/docketship/<version>` as setup does, and the agent service names that copy.
// The copy comes before the T3 token and the code, so a failed copy spends and writes nothing.
// Every outside effect (the hub call, the T3 CLI, the env file, the service install) is injected; `src/adapters/join-live.ts` supplies the real ones.
import { dirname } from 'node:path'
import { decodePairingCode } from '../core/pairing-code.js'
import { resolveFixedInstall, type FixedInstallStore } from './fixed-install.js'
import type { SetupHarness } from './preflight.js'
import { failureReport, type ReadinessReport, type ReadinessRequest } from '../readiness/checks.js'

type Outcome<T> = ({ ok: true } & T) | { ok: false; message: string }

export interface JoinDeps {
  platform: NodeJS.Platform
  /** The variables this machine's env file already holds. */
  existingEnv(): Record<string, string | undefined>
  /** A T3 session token for the agent, from this machine's `t3` CLI, with the id of the session that holds it. */
  mintT3Token(): Promise<Outcome<{ token: string; sessionId: string }>>
  /** `t3 auth session revoke <sessionId>`: ends a session this run minted. */
  revokeT3Session(sessionId: string): Promise<Outcome<unknown>>
  /** docketship#3: this machine's name, which the hub gives the named API token it mints for it (the OS hostname). */
  machineName(): string
  /**
   * `POST <hubUrl>/pair/redeem`: a named `write` API token called `machineName` (`apiToken`), or the hub's refusal message.
   * A hub older than docketship#3 answers a per-machine agent token as `hubToken` instead.
   */
  redeem(hubUrl: string, code: string, machineName: string): Promise<Outcome<{ apiToken: string } | { hubToken: string }>>
  /** Merges the entries into the env file. */
  writeEnv(entries: Record<string, string>): void
  /** docketship#5222: writes `MINIMAL_CONFIG` to this machine's `config.json` when no file is there; a file already there is left byte for byte. */
  writeConfig(): { path: string; written: boolean }
  /** Writes the agent service that runs `cliPath` against `hubUrl` and starts it. */
  installAgent(hubUrl: string, cliPath: string, harness?: SetupHarness): Promise<Outcome<{ detail: string }>>
  /** The `docketship skills install` step: links the docketship skill and writes the instructions block into the user's CLAUDE.md. Resolves to the exit code; optional so a caller without a skills install skips the step. */
  installSkills?: (yes: boolean, packageRoot: string) => Promise<number>
  /** The docketship CLI this run executes; the service runs the same file, or its fixed copy when it sits in npm's npx cache. */
  cliPath: string
  /** docketship#5178: the folder an npx run installs its fixed copy into, and the file effects on it. */
  fixedInstall: FixedInstallStore
  /** docketship#133: runs the readiness check list against this machine and the hub it joined. Optional so a caller with no probes skips the step. */
  readiness?(request: ReadinessRequest): Promise<ReadinessReport>
  out(line: string): void
  err(line: string): void
}

/** Runs the join; the exit code is 0 when the agent service is installed. */
export async function joinMachine(code: string, deps: JoinDeps, options?: { harness?: SetupHarness }): Promise<number> {
  const harness: SetupHarness = options?.harness ?? 't3'
  if (deps.platform !== 'darwin' && deps.platform !== 'linux') {
    deps.err('docketship join installs the agent on macOS and Linux only.')
    return 1
  }
  const parsed = decodePairingCode(code)
  if (!parsed.ok) {
    deps.err(parsed.message)
    return 1
  }
  const { hubUrl } = parsed
  const resolved = resolveFixedInstall(deps.fixedInstall, deps.cliPath)
  if (!resolved.ok) {
    deps.err(`docketship join runs from npm's npx cache and could not read the package version in ${resolved.packageJson}, so it cannot install a copy that npm does not prune. Nothing was changed. Run npm install -g docketship, then docketship join.`)
    return 1
  }
  const { fixed } = resolved
  if (fixed !== undefined && !fixed.present) {
    const copied = deps.fixedInstall.copy(fixed.from, fixed.dir)
    if (!copied.ok) {
      deps.err(`Could not copy docketship ${fixed.version} to ${fixed.dir}: ${copied.message}`)
      deps.err('Nothing was installed and the pairing code is still unused. Free the space or fix the permission, then run the same command again.')
      return 1
    }
  }
  const entries: Record<string, string> = { DOCKETSHIP_HUB_URL: hubUrl }
  const held = deps.existingEnv().DOCKETSHIP_TOKEN
  let mintedSessionId: string | undefined
  if (harness === 't3' && (held === undefined || held === '')) {
    const minted = await deps.mintT3Token()
    if (!minted.ok) {
      deps.err(`Could not mint this machine's T3 token: ${minted.message}`)
      deps.err('The pairing code is still unused. Fix that, then run the same command again.')
      return 1
    }
    entries.DOCKETSHIP_TOKEN = minted.token
    mintedSessionId = minted.sessionId
  }
  const redeemed = await deps.redeem(hubUrl, code, deps.machineName())
  if (!redeemed.ok) {
    deps.err(redeemed.message)
    if (mintedSessionId !== undefined) {
      const revoked = await deps.revokeT3Session(mintedSessionId)
      if (!revoked.ok) {
        deps.err(`This run's T3 session was not revoked: ${revoked.message}`)
        deps.err(`Revoke it by hand with: t3 auth session revoke ${mintedSessionId}`)
      }
    }
    return 1
  }
  // docketship#3: the named token is the credential of the CLI and the agent; only a hub that predates it hands out the deprecated hubToken.
  deps.writeEnv({ DOCKETSHIP_HUB_URL: hubUrl, ...('apiToken' in redeemed ? { DOCKETSHIP_API_TOKEN: redeemed.apiToken } : { DOCKETSHIP_HUB_TOKEN: redeemed.hubToken }), ...entries })
  // docketship#5222: the agent reads config.json at start, so the service starts after it exists.
  const config = deps.writeConfig()
  if (config.written) deps.out(`Wrote a starting config to ${config.path}.`)
  const installed = await deps.installAgent(hubUrl, fixed?.cliPath ?? deps.cliPath, harness === 'claude-code' ? 'claude-code' : undefined)
  if (!installed.ok) {
    deps.err(`The hub accepted this machine, but the agent service did not install: ${installed.message}`)
    deps.err(`The tokens are in the env file. Start the agent by hand with: docketship agent run --hub ${hubUrl}${harness === 'claude-code' ? ' --harness claude-code' : ''}`)
    return 1
  }
  if (deps.installSkills !== undefined) {
    // The package root holds `skills/` and `dist/`: two levels above `dist/cli.js`, in the fixed copy when there is one.
    const skillsCode = await deps.installSkills(true, dirname(dirname(fixed?.cliPath ?? deps.cliPath)))
    if (skillsCode !== 0) deps.out('The docketship skills were not installed. Run: docketship skills install')
  }
  deps.out(`Joined the hub at ${hubUrl}: ${installed.detail}.`)
  deps.out("This machine appears on the hub's setup page (This machine section) within a few seconds.")
  if (fixed !== undefined) deps.out(`The agent runs docketship ${fixed.version} from ${fixed.dir}, a copy npm does not prune. \`docketship uninstall\` removes it.`)
  if (deps.readiness === undefined) return 0
  // docketship#133: this machine runs an agent for a hub elsewhere, so the hub's GitHub App and state store are not its to have.
  const report = await deps.readiness({ hubUrl, expect: { t3: harness === 't3', claude: true, tailscale: false, githubApp: false, stateStore: false } })
  const lines = failureReport('join', report)
  for (const line of lines) deps.err(line)
  return lines.length === 0 ? 0 : 1
}
