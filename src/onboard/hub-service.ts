// docketship#2345: the hub as a service on the machine `docketship setup` installs. Pure: it renders the launchd plist or the systemd user unit and lists the commands that load it; `src/adapters/service-install.ts` writes and runs them.
// The service runs `<node> <node flags> <docketship cli> hub serve --port <port> --allow-commands` (#3669: without the flag the hub answers every Start, Settle, Message and pairing request with 403). The hub token, the T3 token and the state store URL come from `~/.config/docketship/env`, so no secret sits in the service file.
// docketship#5177: both files set PATH (`src/onboard/service-path.ts`); `host` adds `--host <address>` (`0.0.0.0` when setup runs without Tailscale, so the LAN reaches the hub).
import { logDirOf, serviceCliPathIn, systemdWord, xml, type AgentServicePlan } from './agent-service.js'
import { servicePath, servicePathIn, systemdPathLine } from './service-path.js'

export interface HubServiceInput {
  nodePath: string
  cliPath: string
  port: number
  home: string
  /** The user id launchd's `gui/<uid>` domain takes. */
  uid: number
  /** docketship#5177: the address `hub serve --host` binds; undefined keeps the hub's loopback default. */
  host?: string | undefined
  /** docketship#5177: the directories where setup found node, gh, t3 and claude; the PATH lists them after the node directory and before the system directories. */
  pathDirs?: readonly string[]
}

export const LAUNCHD_LABEL = 'com.docketship.docketship-hub'
export const SYSTEMD_UNIT = 'docketship-hub.service'

const ALLOW_COMMANDS = '--allow-commands'

/** docketship#4034: the node flags `launchd/com.docketship.docketship-hub.plist.template` (which install-hub.sh renders) starts the hub with. A test fails when the two lists differ. */
export const HUB_NODE_FLAGS = ['--max-old-space-size=512', '--max-semi-space-size=1', '--no-sparkplug'] as const

const hubArgs = (input: HubServiceInput): string[] => [input.nodePath, ...HUB_NODE_FLAGS, input.cliPath, 'hub', 'serve', '--port', String(input.port), ...(input.host === undefined ? [] : ['--host', input.host]), ALLOW_COMMANDS]

/** #3669: true when a hub service file (plist or unit) already passes `--allow-commands`; a file from before that flag answers false. */
export const hubServiceAllowsCommands = (content: string): boolean => content.includes(ALLOW_COMMANDS)

/** The address after `--host` in a plist (`<string>--host</string>` then the next string) or a unit (`"--host" "<address>"`), or undefined when the file passes none. */
function hubHostIn(content: string): string | undefined {
  const match = /<string>--host<\/string>\s*<string>([^<]*)<\/string>|"--host" "((?:[^"\\]|\\.)*)"/.exec(content)
  return match === null ? undefined : (match[1] ?? match[2])
}

/** docketship#5198: the port after `--port` in a plist or a unit, or undefined when the file passes none. */
export function hubPortIn(content: string): number | undefined {
  const match = /<string>--port<\/string>\s*<string>(\d+)<\/string>|"--port" "(\d+)"/.exec(content)
  return match === null ? undefined : Number(match[1] ?? match[2])
}

/** docketship#5177, #5178: what a hub service file on disk lacks against the planned one: `--allow-commands`, its `program path`, its `PATH`, its `bind address`. Empty: setup leaves the file alone. */
export function hubServiceDrift(existing: string, planned: string): string[] {
  const drift: string[] = []
  if (!hubServiceAllowsCommands(existing)) drift.push(ALLOW_COMMANDS)
  if (serviceCliPathIn(existing) !== serviceCliPathIn(planned)) drift.push('program path')
  if (servicePathIn(existing) !== servicePathIn(planned)) drift.push('PATH')
  if (hubHostIn(existing) !== hubHostIn(planned)) drift.push('bind address')
  return drift
}

const logPath = (home: string, stream: 'stdout' | 'stderr'): string => `${logDirOf(home)}/hub.${stream}.log`

/** docketship#5198: where the launchd job writes the hub's stderr; setup prints its end when the hub never answers. */
export const hubStderrLogOf = (home: string): string => logPath(home, 'stderr')

export function renderLaunchdPlist(input: HubServiceInput): string {
  const args = hubArgs(input).map((arg) => `\t\t<string>${xml(arg)}</string>`).join('\n')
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

export function renderSystemdUnit(input: HubServiceInput): string {
  return `[Unit]
Description=docketship hub
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${hubArgs(input).map(systemdWord).join(' ')}
${systemdPathLine(servicePath('linux', input))}
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
`
}

/** What to write and run for `platform`; Windows (and any other platform) answers why not. */
export function planHubService(platform: NodeJS.Platform, input: HubServiceInput): AgentServicePlan {
  if (platform === 'darwin') {
    const path = `${input.home}/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`
    return {
      ok: true,
      runs: hubArgs(input).join(' '),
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
      runs: hubArgs(input).join(' '),
      files: [{ path: `${input.home}/.config/systemd/user/${SYSTEMD_UNIT}`, content: renderSystemdUnit(input), mode: 0o644 }],
      // `restart` (not `enable --now`) so a unit that is already running picks up a rewritten file (#3669).
      commands: [
        { file: 'systemctl', args: ['--user', 'daemon-reload'] },
        { file: 'systemctl', args: ['--user', 'enable', SYSTEMD_UNIT] },
        { file: 'systemctl', args: ['--user', 'restart', SYSTEMD_UNIT] },
      ],
      dirs: [],
    }
  }
  return { ok: false, message: 'docketship setup installs the hub on macOS and Linux only.' }
}
