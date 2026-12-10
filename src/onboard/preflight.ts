// docketship#3305: the checks `docketship setup` runs before it writes a file: Homebrew (macOS), Tailscale signed in, T3 Code, Claude Code and `gh` signed in.
// A missing piece becomes one line that names the install command; setup prints every line at once and exits 1. The probe is injected: `src/adapters/setup-live.ts` supplies the real one.
// docketship#5177: on Linux each line names an apt or official installer (NodeSource, GitHub's apt repository, Claude Code's install script), Node 24 is checked, and Tailscale is
// optional: without it setup binds the hub to the LAN (`src/onboard/setup.ts`) and prints `tailscaleOptionalLine`. The macOS lines are unchanged.
// docketship#5197: `{ agent: false }` (setup --hub-only) probes neither `t3` nor `claude`, and a signed-out gh line adds that `gh auth login` signs in by device code over SSH.

/** Runs `file args` and reports whether it exited 0, with its stdout. A program that is not installed answers `ok: false`. */
export type Probe = (file: string, args: string[]) => Promise<{ ok: boolean; stdout: string }>

interface PreflightResult {
  /** One line per missing piece, each naming the command that installs or signs in. Empty: every check passed. */
  missing: string[]
  /** This machine's tailnet name (the `DNSName` Tailscale reports, without its trailing dot) when Tailscale is signed in. On Linux an undefined name is not a missing piece (#5177). */
  tailnetHost: string | undefined
  /** The `gh` login, the owner of this install. */
  ownerLogin: string | undefined
  /** docketship#5197: the lines of `missing` that only an agent needs (T3 Code, Claude Code); empty when `{ agent: false }` skipped those probes. */
  agentMissing: string[]
}

/** Which session harness the installed agent runs: T3 Code (default) or direct Claude Code without T3. */
export type SetupHarness = 't3' | 'claude-code'

/** docketship#5197: what the checks cover. `agent: false` skips the T3 Code and Claude Code probes, for a machine that runs the hub alone. */
export interface PreflightOptions {
  agent: boolean
  /** When `'claude-code'`, skips the T3 Code CLI probe while still requiring Claude Code. */
  harness?: SetupHarness
}

/** docketship#5197: a hub box is often reached over SSH, where `gh auth login` still works: it prints a one-time code to enter in a browser on any machine. */
const GH_DEVICE_CODE = 'Over SSH, gh auth login prints a one-time code to enter at https://github.com/login/device from any browser.'

const HOMEBREW_INSTALL = '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'
/** `package.json` `engines.node`. */
const NODE_MAJOR = 24
const NODESOURCE_INSTALL = `curl -fsSL https://deb.nodesource.com/setup_${NODE_MAJOR}.x | sudo -E bash - && sudo apt-get install -y nodejs`
/** GitHub's apt repository steps (https://github.com/cli/cli/blob/trunk/docs/install_linux.md), as one line. */
const GH_APT_INSTALL = 'sudo mkdir -p -m 755 /etc/apt/keyrings && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null && sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null && sudo apt update && sudo apt install gh -y'
const TAILSCALE_LINUX_INSTALL = 'curl -fsSL https://tailscale.com/install.sh | sh. Then sign in with: sudo tailscale up'
/** docketship#5177: the one line a Linux setup without Tailscale prints; `lanUrl` is where other machines on the LAN reach the hub, undefined when this machine has no LAN address. */
export const tailscaleOptionalLine = (lanUrl: string | undefined): string =>
  `Tailscale is optional for reaching the hub from other machines${lanUrl === undefined ? '' : `; machines on this LAN reach it at ${lanUrl}/`}. To add Tailscale: ${TAILSCALE_LINUX_INSTALL}, then run docketship setup again.`

/** The major version `node --version` printed (`v24.1.0` answers 24), or undefined. */
const nodeMajorOf = (stdout: string): number | undefined => {
  const match = /^v(\d+)\./.exec(stdout.trim())
  return match === null ? undefined : Number(match[1])
}

/** The tailnet name `tailscale status --json` reports for this machine; undefined unless the backend is running. */
function tailnetHostOf(stdout: string): string | undefined {
  try {
    const status = JSON.parse(stdout) as { BackendState?: unknown; Self?: { DNSName?: unknown } }
    const dns = status.Self?.DNSName
    if (status.BackendState !== 'Running' || typeof dns !== 'string') return undefined
    const host = dns.replace(/\.$/, '')
    return host === '' ? undefined : host
  } catch {
    return undefined
  }
}

export async function runPreflight(platform: NodeJS.Platform, probe: Probe, options: PreflightOptions = { agent: true }): Promise<PreflightResult> {
  const missing: string[] = []
  const agentMissing: string[] = []
  if (platform === 'darwin' && !(await probe('brew', ['--version'])).ok) {
    missing.push(`Homebrew is not installed. Install it with: ${HOMEBREW_INSTALL}`)
  }
  const linux = platform === 'linux'
  if (linux) {
    const node = await probe('node', ['--version'])
    const major = node.ok ? nodeMajorOf(node.stdout) : undefined
    if (major === undefined || major < NODE_MAJOR) missing.push(`Node ${NODE_MAJOR} or later is not on PATH. Install it from NodeSource with: ${NODESOURCE_INSTALL}`)
  }
  const status = await probe('tailscale', ['status', '--json'])
  const tailnetHost = status.ok ? tailnetHostOf(status.stdout) : undefined
  if (tailnetHost === undefined && !linux) {
    missing.push('Tailscale is not installed or not signed in. Install it with: brew install --cask tailscale. Then sign in with: tailscale up')
  }
  if (options.agent && (options.harness ?? 't3') === 't3' && !(await probe('t3', ['--version'])).ok) {
    agentMissing.push('T3 Code is not installed, or its `t3` command is not on PATH. Install T3 Code from https://t3.codes, then open a new terminal.')
  }
  if (options.agent && !(await probe('claude', ['--version'])).ok) {
    agentMissing.push(linux ? 'Claude Code is not installed. Install it with: curl -fsSL https://claude.ai/install.sh | bash' : 'Claude Code is not installed. Install it with: npm install -g @anthropic-ai/claude-code')
  }
  missing.push(...agentMissing)
  let ownerLogin: string | undefined
  if (!(await probe('gh', ['auth', 'status'])).ok) {
    const line = linux ? `The GitHub CLI is not installed or not signed in. Install it from GitHub's apt repository with: ${GH_APT_INSTALL}. Then sign in with: gh auth login` : 'The GitHub CLI is not installed or not signed in. Install it with: brew install gh. Then sign in with: gh auth login'
    missing.push(options.agent ? line : `${line}. ${GH_DEVICE_CODE}`)
  } else {
    const login = (await probe('gh', ['api', 'user', '--jq', '.login'])).stdout.trim()
    ownerLogin = login === '' ? undefined : login
  }
  return { missing, tailnetHost, ownerLogin, agentMissing }
}
