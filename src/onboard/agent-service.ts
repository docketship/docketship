// docketship#2346: the agent as a service on a machine that joins a hub. Pure: it renders the launchd plist or the systemd user unit and lists the commands that load it; `src/adapters/join-live.ts` writes and runs them.
// The service runs `<node> <node flags> <docketship cli> agent run --hub <url>`. The hub token and the T3 token come from `~/.config/docketship/env`, so no secret sits in the service file.
// docketship#5177: both files set PATH (`src/onboard/service-path.ts`), so the agent finds `t3`, `gh` and `claude` where setup found them.
// docketship#5178: setup repoints both files at a fixed copy of docketship, so a file whose program path or PATH differs from the planned one is stale; the Linux unit restarts on install so a running agent picks up a rewritten file.
import type { SetupHarness } from './preflight.js'
import { servicePath, servicePathIn, systemdPathLine } from './service-path.js'

export interface AgentServiceInput {
  nodePath: string
  cliPath: string
  hubUrl: string
  home: string
  /** The user id launchd's `gui/<uid>` domain takes. */
  uid: number
  /** docketship#5177: the directories where setup found node, gh, t3 and claude; the PATH lists them after the node directory and before the system directories. */
  pathDirs?: readonly string[]
  /** When `'claude-code'`, passes `--harness claude-code` so the agent runs Claude Code directly without T3. */
  harness?: SetupHarness
}

interface ServiceFile {
  path: string
  content: string
  /** Octal file mode. */
  mode: number
}

interface ServiceCommand {
  file: string
  args: string[]
  /** True: a non-zero exit is expected (booting out a job that is not loaded). */
  ignoreFailure?: true
}

export type AgentServicePlan = { ok: true; files: ServiceFile[]; commands: ServiceCommand[]; /** Directories the install creates first (the launchd log directory). */ dirs: string[]; /** The command line the service runs, which a dry run prints. */ runs?: string } | { ok: false; message: string }

export const LAUNCHD_LABEL = 'com.docketship.docketship-agent'
export const SYSTEMD_UNIT = 'docketship-agent.service'

export const xml = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** docketship#4034: the node flags `launchd/com.docketship.docketship-agent.plist.template` (which install-agent.sh renders) starts the agent with. Without them a joined machine's agent runs with node's default heap and young generation, about 380 MB against 210 MB (#2066). A test fails when the two lists differ. */
export const AGENT_NODE_FLAGS = ['--max-old-space-size=192', '--max-semi-space-size=1', '--expose-gc'] as const

const agentArgs = (input: AgentServiceInput): string[] => [
  input.nodePath,
  ...AGENT_NODE_FLAGS,
  input.cliPath,
  'agent',
  'run',
  '--hub',
  input.hubUrl,
  ...(input.harness === 'claude-code' ? ['--harness', 'claude-code'] : []),
]

/** docketship#3305: a launchd job logs under `~/Library/Logs/docketship/`, where Console.app lists it. */
export const logDirOf = (home: string): string => `${home}/Library/Logs/docketship`
const logPath = (home: string, stream: 'stdout' | 'stderr'): string => `${logDirOf(home)}/agent.${stream}.log`

export function renderLaunchdPlist(input: AgentServiceInput): string {
  const args = agentArgs(input).map((arg) => `\t\t<string>${xml(arg)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${LAUNCHD_LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
${args}
\t</array>
\t<key>EnvironmentVariables</key>
\t<dict>
\t\t<key>HOME</key>
\t\t<string>${xml(input.home)}</string>
\t\t<key>PATH</key>
\t\t<string>${xml(servicePath('darwin', input))}</string>
\t\t<key>MallocSpaceEfficient</key>
\t\t<string>1</string>
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>ThrottleInterval</key>
\t<integer>30</integer>
\t<key>StandardOutPath</key>
\t<string>${xml(logPath(input.home, 'stdout'))}</string>
\t<key>StandardErrorPath</key>
\t<string>${xml(logPath(input.home, 'stderr'))}</string>
</dict>
</plist>
`
}

/** docketship#5178: the docketship cli.js a hub or agent service file runs: the word before `hub` or `agent` in a plist's `ProgramArguments` or a unit's `ExecStart=`; undefined when the file has neither. */
export function serviceCliPathIn(content: string): string | undefined {
  const plist = /<string>([^<]*)<\/string>\s*<string>(?:hub|agent)<\/string>/.exec(content)
  if (plist !== null) return (plist[1] ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  const unit = /"((?:[^"\\]|\\.)*)" "(?:hub|agent)"/.exec(content)
  return unit === null ? undefined : (unit[1] ?? '').replace(/\\(.)/g, '$1').replace(/%%/g, '%')
}

/** The harness passed to `agent run` in a launchd plist or systemd unit (`'claude-code'` or default `'t3'`). */
function serviceHarnessIn(content: string): SetupHarness {
  return /<string>--harness<\/string>\s*<string>claude-code<\/string>|"--harness" "claude-code"/.test(content) ? 'claude-code' : 't3'
}

/** docketship#5177, #5178: what an agent service file on disk lacks against the planned one: its `program path`, its `PATH`, or its `harness`. Empty: setup leaves the file alone. */
export function agentServiceDrift(existing: string, planned: string): string[] {
  const drift: string[] = []
  if (serviceCliPathIn(existing) !== serviceCliPathIn(planned)) drift.push('program path')
  if (servicePathIn(existing) !== servicePathIn(planned)) drift.push('PATH')
  if (serviceHarnessIn(existing) !== serviceHarnessIn(planned)) drift.push('harness')
  return drift
}

/** A systemd word: double-quoted, with `\` and `"` escaped and `%` doubled (systemd expands `%` specifiers). */
export const systemdWord = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`

export function renderSystemdUnit(input: AgentServiceInput): string {
  return `[Unit]
Description=docketship agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${agentArgs(input).map(systemdWord).join(' ')}
${systemdPathLine(servicePath('linux', input))}
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
`
}

/** What to write and run for `platform`; Windows (and any other platform) answers why not. */
export function planAgentService(platform: NodeJS.Platform, input: AgentServiceInput): AgentServicePlan {
  if (platform === 'darwin') {
    const path = `${input.home}/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`
    return {
      ok: true,
      files: [{ path, content: renderLaunchdPlist(input), mode: 0o600 }],
      commands: [
        { file: 'launchctl', args: ['bootout', `gui/${input.uid}`, path], ignoreFailure: true },
        { file: 'launchctl', args: ['bootstrap', `gui/${input.uid}`, path] },
      ],
      dirs: [logDirOf(input.home)],
    }
  }
  if (platform === 'linux') {
    return {
      ok: true,
      files: [{ path: `${input.home}/.config/systemd/user/${SYSTEMD_UNIT}`, content: renderSystemdUnit(input), mode: 0o644 }],
      commands: [
        { file: 'systemctl', args: ['--user', 'daemon-reload'] },
        // `restart` (not `enable --now`) so an agent that is already running picks up a rewritten file (#5178), as the hub does (#3669).
        { file: 'systemctl', args: ['--user', 'enable', SYSTEMD_UNIT] },
        { file: 'systemctl', args: ['--user', 'restart', SYSTEMD_UNIT] },
      ],
      dirs: [],
    }
  }
  return { ok: false, message: 'docketship join installs the agent on macOS and Linux only.' }
}
