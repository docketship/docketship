// docketship#2345: `npx docketship setup` installs the hub and an agent on this machine as services, mints the T3 token itself, and prints the setup page URL.
// Every outside effect is injected, as in `join`. A second run changes nothing.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { COMMANDS } from '../../src/cli/commands.js'
import { planAgentService, renderLaunchdPlist as renderAgentPlist } from '../../src/onboard/agent-service.js'
import { HUB_NODE_FLAGS, hubServiceAllowsCommands, hubServiceDrift, planHubService, renderLaunchdPlist as renderHubPlist, renderSystemdUnit as renderHubUnit } from '../../src/onboard/hub-service.js'
import type { FixedInstallStore } from '../../src/onboard/fixed-install.js'
import type { Probe } from '../../src/onboard/preflight.js'
import { hubSettings } from '../../src/config/env-file.js'
import { lanAddressOf, setupMachine, userNameOf, type SetupDeps } from '../../src/onboard/setup.js'
import { READINESS_IDS, type ReadinessExpect, type ReadinessReport } from '../../src/readiness/checks.js'

interface Rig {
  deps: SetupDeps
  calls: string[]
  out: string[]
  err: string[]
  written: Array<Record<string, string>>
  /** The hub origin each `writeMachineConfig` call was given (undefined: none). */
  origins: Array<string | undefined>
  /** The `tailscale serve` lines the run executed. */
  serves: string[]
  passwords: Array<{ hubUrl: string; token: string; password: string }>
  /** docketship#3: each call of `mintApiToken`, with the hub bearer it was given. */
  apiMints: Array<{ hubUrl: string; hubToken: string }>
  opened: string[]
  skillsRuns: number
  /** Every service file the run's installHub and installAgent wrote, by path. */
  files: Map<string, string>
}

const HOME = '/home/u'

/** A probe answering for a machine where every tool is present and signed in; `broken` lists the `file args` keys that fail. */
function healthyProbe(broken: string[] = [], serves: string[] = []): Probe {
  return async (file, args) => {
    const key = `${file} ${args.join(' ')}`
    if (key.startsWith('tailscale serve')) {
      serves.push(key)
      return { ok: true, stdout: '' }
    }
    if (broken.includes(key)) return { ok: false, stdout: '' }
    if (key === 'tailscale status --json') return { ok: true, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'hub-mac.tailnet.example.' } }) }
    if (key === 'gh api user --jq .login') return { ok: true, stdout: 'octocat\n' }
    if (key === 'node --version') return { ok: true, stdout: 'v24.1.0\n' }
    return { ok: true, stdout: '' }
  }
}

const NODE = '/usr/local/bin/node'
const CLI = '/usr/local/lib/node_modules/docketship/dist/cli.js'

/** The real planners for `platform`, fed the spec setup passes. */
function plansFor(platform: NodeJS.Platform): Pick<SetupDeps, 'planHub' | 'planAgent'> {
  return {
    planHub: (spec) => planHubService(platform, { nodePath: NODE, cliPath: spec.cliPath, port: spec.port, host: spec.host, pathDirs: spec.pathDirs, home: HOME, uid: 501 }),
    planAgent: (spec) => planAgentService(platform, { nodePath: NODE, cliPath: spec.cliPath, hubUrl: spec.hubUrl, pathDirs: spec.pathDirs, home: HOME, uid: 501 }),
  }
}

/** docketship#5178: a fixed-install store that holds `present` versions and records each copy and removal; a global-install run never calls it. */
function fakeStore(present: string[] = [], log: string[] = []): FixedInstallStore {
  const root = `${HOME}/.local/share/docketship`
  return {
    root,
    versionOf: () => '1.2.3',
    exists: (path) => present.some((version) => path.startsWith(`${root}/${version}/`)),
    copy: (from, dir) => { log.push(`copy ${from} ${dir}`); return { ok: true } },
    list: () => present,
    remove: (path) => { log.push(`remove ${path}`) },
  }
}

function rig(over: Partial<SetupDeps> = {}, broken: string[] = []): Rig {
  const calls: string[] = []
  const out: string[] = []
  const err: string[] = []
  const written: Array<Record<string, string>> = []
  const origins: Array<string | undefined> = []
  const serves: string[] = []
  const passwords: Array<{ hubUrl: string; token: string; password: string }> = []
  const apiMints: Array<{ hubUrl: string; hubToken: string }> = []
  const opened: string[] = []
  const state = { skillsRuns: 0 }
  const files = new Map<string, string>()
  let clock = 0
  const record = (plan: ReturnType<SetupDeps['planHub']>): void => {
    if (plan.ok) for (const file of plan.files) files.set(file.path, file.content)
  }
  const deps: SetupDeps = {
    platform: 'darwin',
    existingEnv: () => ({}),
    servicesInstalled: () => ({ hub: false, agent: false }),
    hubServiceStale: () => [],
    agentServiceStale: () => false,
    configPresent: () => false,
    githubAppConfigured: () => true,
    hubOnlyMarked: () => false,
    markHubOnly: (hubOnly) => { calls.push(`mark ${hubOnly}`) },
    writeMachineConfig: (origin) => { calls.push('config'); origins.push(origin) },
    generateHubToken: () => 'generated-hub-token',
    generatePassword: () => 'generated-password',
    stateStoreUrl: () => 'sqlite:/home/u/.local/state/docketship/hub-state.sqlite',
    mintT3Token: async () => { calls.push('mint'); return { ok: true, token: 't3-session', sessionId: 'sess-1' } },
    writeEnv: (entries) => { calls.push('write'); written.push(entries) },
    probe: healthyProbe(broken, serves),
    ...plansFor('darwin'),
    locate: () => undefined,
    lanAddress: () => '198.51.100.20',
    userName: () => 'u',
    paths: { env: `${HOME}/.config/docketship/env`, config: `${HOME}/.config/docketship/config.json`, hubLog: `${HOME}/Library/Logs/docketship/hub.stderr.log` },
    portBusy: async () => false,
    hubServicePort: () => undefined,
    answersAsHub: async () => false,
    hubAnswers: async () => true,
    now: () => clock,
    sleep: async (ms) => { clock += ms },
    readText: () => undefined,
    installHub: async (spec) => { calls.push(`install-hub ${spec.port}`); record(deps.planHub(spec)); return { ok: true, detail: 'loaded the launchd job com.docketship.docketship-hub' } },
    installAgent: async (spec) => { calls.push(`install-agent ${spec.hubUrl}`); record(deps.planAgent(spec)); return { ok: true, detail: 'loaded the launchd job com.docketship.docketship-agent' } },
    mintApiToken: async (hubUrl, hubToken) => { calls.push('mint-api'); apiMints.push({ hubUrl, hubToken }); return { ok: true, token: 'minted-api-token' } },
    setOwnerPassword: async (hubUrl, token, password) => { passwords.push({ hubUrl, token, password }); return { ok: true } },
    confirm: async () => false,
    openUrl: (url) => { opened.push(url) },
    installSkills: async () => { state.skillsRuns += 1; return 0 },
    repointHooks: () => ({ ok: true }),
    cliPath: CLI,
    fixedInstall: fakeStore(),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...over,
  }
  return {
    deps,
    calls,
    out,
    err,
    written,
    origins,
    serves,
    passwords,
    apiMints,
    opened,
    files,
    get skillsRuns() {
      return state.skillsRuns
    },
  }
}

describe('setupMachine: the readiness check list (docketship#133)', () => {
  const report = (failing: Record<string, { summary: string; fix: string }> = {}): ReadinessReport => ({
    checkedAt: '2026-12-13T10:00:00.000Z',
    results: Object.fromEntries(READINESS_IDS.map((id) => [id, failing[id] === undefined ? { status: 'ok' as const, summary: `${id} fine`, fix: null } : { status: 'fail' as const, ...failing[id] }])) as ReadinessReport['results'],
  })

  it('ends by running the list against the hub it installed, and exits 0 when every check passes', async () => {
    const asked: Array<{ hubUrl: string; expect: Partial<ReadinessExpect> }> = []
    const r = rig({ readiness: async (request) => { asked.push(request); return report() } })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(asked).toEqual([{ hubUrl: 'http://127.0.0.1:8977', expect: { t3: true, claude: true, tailscale: true, githubApp: false, stateStore: true } }])
    expect(r.err).toEqual([])
  })

  it('exits 1 and names each failed check with its fix, after the services are installed', async () => {
    const r = rig({ readiness: async () => report({ gh: { summary: 'gh: command not found', fix: 'install gh (brew install gh) and run `gh auth login`' }, 'state-store': { summary: 'state-store: not configured', fix: 'run `docketship setup`' } }) })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.calls).toContain('install-hub 8977')
    const text = r.err.join('\n')
    expect(text).toContain('2 readiness checks failed')
    expect(text).toContain('gh: command not found; fix: install gh (brew install gh) and run `gh auth login`')
    expect(text).toContain('state-store: not configured; fix: run `docketship setup`')
  })

  it('runs the list on an already-installed machine too', async () => {
    const r = rig({
      existingEnv: () => ({ DOCKETSHIP_TOKEN: 'a', DOCKETSHIP_HUB_TOKEN: 'shared', DOCKETSHIP_API_TOKEN: 'named', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }),
      servicesInstalled: () => ({ hub: true, agent: true }),
      configPresent: () => true,
      readiness: async () => report({ hub: { summary: 'hub down: connection refused', fix: 'start the hub' } }),
    })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain('hub down: connection refused; fix: start the hub')
  })

  it('does not run the list on a dry run or when setup already failed', async () => {
    let runs = 0
    const readiness = async (): Promise<ReadinessReport> => { runs += 1; return report() }
    expect(await setupMachine(['--dry-run'], rig({ readiness }).deps)).toBe(0)
    expect(await setupMachine([], rig({ readiness, hubAnswers: async () => false }).deps)).toBe(1)
    expect(runs).toBe(0)
  })

  it('does not expect T3 Code or Claude Code on a hub-only machine', async () => {
    const asked: Array<Partial<ReadinessExpect>> = []
    const readiness = async (request: { expect: Partial<ReadinessExpect> }): Promise<ReadinessReport> => { asked.push(request.expect); return report() }
    expect(await setupMachine(['--hub-only'], rig({ readiness }).deps)).toBe(0)
    expect(asked[0]).toMatchObject({ t3: false, claude: false, tailscale: true })
  })
})

describe('setupMachine', () => {
  it('mints the T3 token, writes the env file, installs the hub then the agent, and prints the setup page URL', async () => {
    const r = rig()
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual(['mint', 'write', 'config', 'install-hub 8977', 'install-agent http://127.0.0.1:8977', 'mint-api', 'write', 'write'])
    expect(r.written).toEqual([
      {
        DOCKETSHIP_TOKEN: 't3-session',
        DOCKETSHIP_HUB_TOKEN: 'generated-hub-token',
        DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977',
        DOCKETSHIP_STATE_URL: 'sqlite:/home/u/.local/state/docketship/hub-state.sqlite',
      },
      { DOCKETSHIP_API_TOKEN: 'minted-api-token' },
      { DOCKETSHIP_PASSWORD_SET: '1' },
    ])
    expect(r.out.join('\n')).toContain('http://127.0.0.1:8977/v2/setup')
  })

  // docketship#3: setup mints the named write token itself, once the hub answers, with the hub's own bearer.
  it('docketship#3: mints a named API token with the fresh hub token and writes it, so the CLI reads the named token and prints no deprecation line', async () => {
    const r = rig()
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.apiMints).toEqual([{ hubUrl: 'http://127.0.0.1:8977', hubToken: 'generated-hub-token' }])
    const env = Object.assign({}, ...r.written) as Record<string, string>
    expect(hubSettings({}, '/nonexistent/env')).toBeNull()
    expect(hubSettings(env, '/nonexistent/env')).toMatchObject({ url: 'http://127.0.0.1:8977', token: 'minted-api-token', source: 'api-token' })
    expect(r.out.join('\n') + r.err.join('\n')).not.toContain('minted-api-token')
  })

  it('docketship#3: a machine that holds only the shared token gets a named token on the next run, with no service touched', async () => {
    const r = rig({
      existingEnv: () => ({ DOCKETSHIP_TOKEN: 'a', DOCKETSHIP_HUB_TOKEN: 'shared', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }),
      servicesInstalled: () => ({ hub: true, agent: true }),
      configPresent: () => true,
    })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual(['mint-api', 'write'])
    expect(r.apiMints).toEqual([{ hubUrl: 'http://127.0.0.1:8977', hubToken: 'shared' }])
    expect(r.written).toEqual([{ DOCKETSHIP_API_TOKEN: 'minted-api-token' }])
  })

  it('docketship#3: stops with the reason and keeps the env file free of a token when the hub refuses the mint', async () => {
    const r = rig({ mintApiToken: async () => ({ ok: false, message: 'the hub answered HTTP 403' }) })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain('the hub answered HTTP 403')
    expect(r.written.some((entries) => 'DOCKETSHIP_API_TOKEN' in entries)).toBe(false)
    expect(r.passwords).toEqual([])
  })

  it('#3305: sets the owner password through the hub with the fresh hub token and prints it once, with the owner login', async () => {
    const r = rig()
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.passwords).toEqual([{ hubUrl: 'http://127.0.0.1:8977', token: 'generated-hub-token', password: 'generated-password' }])
    const text = r.out.join('\n')
    expect(text.split('generated-password').length - 1).toBe(1)
    expect(text).toContain('octocat')
    expect(text).not.toContain('DOCKETSHIP_HUB_TOKEN line')
  })

  it('#3305: stops with the log path when the hub does not answer, sets no password and records no marker', async () => {
    const r = rig({ hubAnswers: async () => false })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.passwords).toEqual([])
    expect(r.written.some((entries) => 'DOCKETSHIP_PASSWORD_SET' in entries)).toBe(false)
    expect(r.err.join('\n')).toContain('Library/Logs/docketship/hub.stderr.log')
  })

  it('never prints a token', async () => {
    const r = rig()
    await setupMachine([], r.deps)
    const text = [...r.out, ...r.err].join('\n')
    expect(text).not.toContain('t3-session')
    expect(text).not.toContain('generated-hub-token')
  })

  it('takes the hub port from --port', async () => {
    const r = rig()
    expect(await setupMachine(['--port', '9100'], r.deps)).toBe(0)
    expect(r.calls).toContain('install-hub 9100')
    expect(r.calls).toContain('install-agent http://127.0.0.1:9100')
    expect(r.out.join('\n')).toContain('http://127.0.0.1:9100/v2/setup')
  })

  it.each([['0'], ['70000'], ['abc']])('rejects --port %s before any effect', async (port) => {
    const r = rig()
    expect(await setupMachine(['--port', port], r.deps)).toBe(2)
    expect(r.calls).toEqual([])
  })

  it('#3301: --dry-run lists the hub and agent jobs, no tailnet-serve job, and changes nothing', async () => {
    const r = rig()
    expect(await setupMachine(['--dry-run'], r.deps)).toBe(0)
    expect(r.calls).toEqual([])
    const text = r.out.join('\n')
    expect(text).toContain('docketship-hub')
    expect(text).toContain('docketship-agent')
    expect(text).not.toContain('tailnet-serve')
  })

  it('#3305: --dry-run on a macOS machine lists the plists, the log directory, the tailscale serve line and the skills install, and runs and writes nothing', async () => {
    const r = rig()
    expect(await setupMachine(['--dry-run'], r.deps)).toBe(0)
    expect(r.calls).toEqual([])
    expect(r.serves).toEqual([])
    expect(r.passwords).toEqual([])
    expect(r.skillsRuns).toBe(0)
    const text = r.out.join('\n')
    expect(text).toContain('/home/u/Library/LaunchAgents/com.docketship.docketship-hub.plist')
    expect(text).toContain('/home/u/Library/LaunchAgents/com.docketship.docketship-agent.plist')
    expect(text).toContain('/home/u/Library/Logs/docketship')
    expect(text).toContain('tailscale serve --bg --https=8977 http://127.0.0.1:8977')
    expect(text).toContain('docketship skills install')
    expect(text).toContain('launchctl bootstrap')
    expect(text).not.toContain('conductor-state')
    expect(text).not.toContain('.worktrees')
  })

  it('#3669: --dry-run prints the hub service command line with --allow-commands', async () => {
    const r = rig()
    expect(await setupMachine(['--dry-run'], r.deps)).toBe(0)
    expect(r.out.filter((line) => line.includes('--allow-commands'))).toEqual(['  the hub service runs: /usr/local/bin/node --max-old-space-size=512 --max-semi-space-size=1 --no-sparkplug /usr/local/lib/node_modules/docketship/dist/cli.js hub serve --port 8977 --allow-commands'])
  })

  it('#3669: a second run on a machine whose hub service file lacks --allow-commands rewrites the hub service, restarts the hub and says so', async () => {
    const r = rig({
      existingEnv: () => ({ DOCKETSHIP_TOKEN: 'a', DOCKETSHIP_HUB_TOKEN: 'b', DOCKETSHIP_API_TOKEN: 'named-api-token', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }),
      servicesInstalled: () => ({ hub: true, agent: true }),
      hubServiceStale: () => ['--allow-commands'],
      configPresent: () => true,
    })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual(['install-hub 8977'])
    const text = r.out.join('\n')
    expect(text).toContain('rewrote the hub service file and restarted the hub with --allow-commands')
    expect(text).not.toContain('already installed')
  })

  it('#3669: a second run whose hub service file holds --allow-commands changes nothing', async () => {
    const r = rig({
      existingEnv: () => ({ DOCKETSHIP_TOKEN: 'a', DOCKETSHIP_HUB_TOKEN: 'b', DOCKETSHIP_API_TOKEN: 'named-api-token', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }),
      servicesInstalled: () => ({ hub: true, agent: true }),
      hubServiceStale: () => [],
      configPresent: () => true,
    })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual([])
  })

  it('#3305: --dry-run still stops at a failed check', async () => {
    const r = rig({}, ['gh auth status'])
    expect(await setupMachine(['--dry-run'], r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain('gh auth login')
  })

  it('#3301: --dry-run takes --port and still changes nothing', async () => {
    const r = rig()
    expect(await setupMachine(['--port', '9100', '--dry-run'], r.deps)).toBe(0)
    expect(r.calls).toEqual([])
    expect(r.out.join('\n')).toContain('9100')
  })

  it('run a second time changes nothing and reports the existing install', async () => {
    const r = rig({
      existingEnv: () => ({ DOCKETSHIP_TOKEN: 'a', DOCKETSHIP_HUB_TOKEN: 'b', DOCKETSHIP_API_TOKEN: 'named-api-token', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }),
      servicesInstalled: () => ({ hub: true, agent: true }),
      configPresent: () => true,
    })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual([])
    expect(r.written).toEqual([])
    const text = r.out.join('\n')
    expect(text).toContain('already installed')
    expect(text).toContain('http://127.0.0.1:8977/v2/setup')
  })

  it('writes the machine config the hub needs when it is missing, and nothing else', async () => {
    const r = rig({
      existingEnv: () => ({ DOCKETSHIP_TOKEN: 'a', DOCKETSHIP_HUB_TOKEN: 'b', DOCKETSHIP_API_TOKEN: 'named-api-token', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }),
      servicesInstalled: () => ({ hub: true, agent: true }),
      configPresent: () => false,
    })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual(['config'])
  })

  it('on a partial install keeps the tokens the env file holds and installs only the missing service', async () => {
    const r = rig({
      existingEnv: () => ({ DOCKETSHIP_TOKEN: 'kept-t3', DOCKETSHIP_HUB_TOKEN: 'kept-hub', DOCKETSHIP_API_TOKEN: 'named-api-token', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }),
      servicesInstalled: () => ({ hub: true, agent: false }),
      configPresent: () => true,
    })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual(['install-agent http://127.0.0.1:8977'])
    expect(r.passwords).toEqual([])
  })

  it('reads the port back from an env file that already names the hub', async () => {
    const r = rig({
      existingEnv: () => ({ DOCKETSHIP_TOKEN: 'a', DOCKETSHIP_HUB_TOKEN: 'b', DOCKETSHIP_API_TOKEN: 'named-api-token', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:9100', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }),
      servicesInstalled: () => ({ hub: true, agent: true }),
      configPresent: () => true,
    })
    await setupMachine([], r.deps)
    expect(r.out.join('\n')).toContain('http://127.0.0.1:9100/v2/setup')
  })

  it('stops before writing anything when the T3 CLI cannot mint a token', async () => {
    const r = rig({ mintT3Token: async () => ({ ok: false, message: 'spawn t3 ENOENT' }) })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.calls).toEqual([])
    expect(r.err.join('\n')).toContain('spawn t3 ENOENT')
  })

  it('names the manual start when the hub service does not install, and does not install the agent', async () => {
    const r = rig({ installHub: async () => ({ ok: false, message: 'launchctl bootstrap failed' }) })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.calls).toEqual(['mint', 'write', 'config'])
    expect(r.err.join('\n')).toContain('launchctl bootstrap failed')
    expect(r.err.join('\n')).toContain('docketship hub serve --port 8977')
  })

  it('names the manual start when the agent service does not install', async () => {
    const r = rig({ installAgent: async () => ({ ok: false, message: 'systemctl failed' }) })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain('docketship agent run --hub http://127.0.0.1:8977')
  })

  it('refuses a machine whose agent already reports to another machine\'s hub', async () => {
    const r = rig({ existingEnv: () => ({ DOCKETSHIP_HUB_URL: 'https://hub.example.com', DOCKETSHIP_HUB_TOKEN: 'x', DOCKETSHIP_API_TOKEN: 'named-api-token' }) })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.calls).toEqual([])
    expect(r.err.join('\n')).toContain('https://hub.example.com')
  })

  it('refuses Windows before any effect', async () => {
    const r = rig({ platform: 'win32' })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.calls).toEqual([])
    expect(r.err.join('\n')).toContain('macOS and Linux')
  })

  it('#5178: run from the npx cache, names the fixed copy the services run instead of warning about the cache', async () => {
    const log: string[] = []
    const r = rig({ cliPath: '/home/u/.npm/_npx/abc/node_modules/docketship/dist/cli.js', fixedInstall: fakeStore([], log) })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(log).toEqual(['copy /home/u/.npm/_npx/abc/node_modules /home/u/.local/share/docketship/1.2.3'])
    const text = r.out.join('\n')
    expect(text).toContain('/home/u/.local/share/docketship/1.2.3')
    expect(text).not.toContain("npm's npx cache")
    expect([...r.files.values()].every((content) => content.includes('/home/u/.local/share/docketship/1.2.3/node_modules/docketship/dist/cli.js'))).toBe(true)
  })

  it('#5178: stops before any write when the npx package names no version', async () => {
    const r = rig({ cliPath: '/home/u/.npm/_npx/abc/node_modules/docketship/dist/cli.js', fixedInstall: { ...fakeStore(), versionOf: () => undefined } })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.calls).toEqual([])
    expect(r.err.join('\n')).toContain('/home/u/.npm/_npx/abc/node_modules/docketship/package.json')
  })

  it('#5178: a hub or agent file that names another docketship is stale on its program path', () => {
    const plan = (cliPath: string) => { const p = planHubService('linux', { nodePath: NODE, cliPath, port: 8977, home: HOME, uid: 501 }); return p.ok ? p.files[0]?.content ?? '' : '' }
    expect(hubServiceDrift(plan('/home/u/.npm/_npx/abc/node_modules/docketship/dist/cli.js'), plan('/home/u/.local/share/docketship/1.2.3/node_modules/docketship/dist/cli.js'))).toEqual(['program path'])
    expect(hubServiceDrift(plan(CLI), plan(CLI))).toEqual([])
  })
})

describe('setup preflight (#3305)', () => {
  it('with Tailscale signed out prints the Tailscale install and sign-in lines, exits 1 and writes nothing', async () => {
    const signedOut: Probe = async (file, args) => {
      if (`${file} ${args.join(' ')}` === 'tailscale status --json') return { ok: true, stdout: JSON.stringify({ BackendState: 'NeedsLogin' }) }
      return { ok: true, stdout: 'octocat\n' }
    }
    const r = rig({ probe: signedOut })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.calls).toEqual([])
    expect(r.written).toEqual([])
    const text = r.err.join('\n')
    expect(text).toContain('brew install --cask tailscale')
    expect(text).toContain('tailscale up')
  })

  it('names every missing piece in one run: Homebrew, T3 Code, Claude Code and a signed-out gh', async () => {
    const r = rig({}, ['brew --version', 't3 --version', 'claude --version', 'gh auth status'])
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.calls).toEqual([])
    const text = r.err.join('\n')
    expect(text).toContain('raw.githubusercontent.com/Homebrew/install')
    expect(text).toContain('T3 Code')
    expect(text).toContain('@anthropic-ai/claude-code')
    expect(text).toContain('gh auth login')
    expect(text).not.toContain('Tailscale')
  })

  it('does not ask for Homebrew on Linux', async () => {
    const r = rig({ platform: 'linux' }, ['brew --version'])
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.err.join('\n')).not.toContain('Homebrew')
  })
})

describe('setup preflight on macOS, where Tailscale is required (docketship#5215)', () => {
  it('lists Tailscale once, as a piece to install, and adds no optional note with the Linux install line', async () => {
    const r = rig({}, ['tailscale status --json'])
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.err.filter((line) => line.startsWith('  - '))).toEqual([expect.stringContaining('brew install --cask tailscale')])
    expect(r.err.join('\n')).not.toContain('optional')
  })
})

describe('setup tailnet step (#3305)', () => {
  const SERVE = 'tailscale serve --bg --https=8977 http://127.0.0.1:8977'

  it('after a yes runs tailscale serve for the hub port, prints the https hub URL and gives the config that origin', async () => {
    const r = rig({ confirm: async () => true })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.serves).toEqual([SERVE])
    expect(r.origins).toEqual(['https://hub-mac.tailnet.example:8977'])
    expect(r.out.join('\n')).toContain('https://hub-mac.tailnet.example:8977/')
    expect(r.opened).toEqual(['https://hub-mac.tailnet.example:8977/v2/setup'])
  })

  it('after a no runs nothing, writes no hub.origin and prints the line to run later', async () => {
    const r = rig({ confirm: async () => false })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.serves).toEqual([])
    expect(r.origins).toEqual([undefined])
    expect(r.out.join('\n')).toContain(SERVE)
    expect(r.opened).toEqual(['http://127.0.0.1:8977/v2/setup'])
  })

  it('--yes answers the question without asking', async () => {
    let asked = 0
    const r = rig({ confirm: async () => { asked += 1; return false } })
    expect(await setupMachine(['--yes'], r.deps)).toBe(0)
    expect(asked).toBe(0)
    expect(r.serves).toEqual([SERVE])
  })

  it('stops with the tailscale error when the serve command fails, after the services are in place', async () => {
    const failing: Probe = async (file, args) => {
      const key = `${file} ${args.join(' ')}`
      if (key.startsWith('tailscale serve')) return { ok: false, stdout: '' }
      if (key === 'tailscale status --json') return { ok: true, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'hub-mac.tailnet.example.' } }) }
      if (key === 'gh api user --jq .login') return { ok: true, stdout: 'octocat\n' }
      return { ok: true, stdout: '' }
    }
    const r = rig({ probe: failing, confirm: async () => true })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain(SERVE)
  })
})

describe('setup skills step (#3305)', () => {
  it('installs the skills after the services', async () => {
    const r = rig()
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.skillsRuns).toBe(1)
  })

  it('names the manual command and still exits 0 when the skills install does not finish', async () => {
    const r = rig({ installSkills: async () => 1 })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.out.join('\n')).toContain('docketship skills install')
  })
})

describe('the service files log under the user Library (#3305)', () => {
  const AGENT_INPUT = { nodePath: '/usr/bin/node', cliPath: '/opt/docketship/dist/cli.js', hubUrl: 'http://127.0.0.1:8977', home: '/home/u', uid: 501 }

  it('the hub plist runs hub serve and logs to ~/Library/Logs/docketship', () => {
    const plist = renderHubPlist({ nodePath: '/usr/bin/node', cliPath: '/opt/docketship/dist/cli.js', port: 8977, home: '/home/u', uid: 501 })
    for (const arg of ['/usr/bin/node', '/opt/docketship/dist/cli.js', 'hub', 'serve']) expect(plist).toContain(`<string>${arg}</string>`)
    expect(plist).toContain('<string>/home/u/Library/Logs/docketship/hub.stdout.log</string>')
    expect(plist).toContain('<string>/home/u/Library/Logs/docketship/hub.stderr.log</string>')
    expect(plist).not.toContain('conductor-state')
  })

  it('the agent plist runs agent run and logs to ~/Library/Logs/docketship', () => {
    const plist = renderAgentPlist(AGENT_INPUT)
    for (const arg of ['agent', 'run', '--hub']) expect(plist).toContain(`<string>${arg}</string>`)
    expect(plist).toContain('<string>/home/u/Library/Logs/docketship/agent.stdout.log</string>')
    expect(plist).not.toContain('conductor-state')
  })

  it('each macOS plan creates the log directory and refuses nothing else', () => {
    const hub = planHubService('darwin', { nodePath: '/usr/bin/node', cliPath: '/opt/x/cli.js', port: 8977, home: '/home/u', uid: 501 })
    expect(hub.ok && hub.dirs).toContain('/home/u/Library/Logs/docketship')
    const agent = planAgentService('darwin', AGENT_INPUT)
    expect(agent.ok && agent.dirs).toContain('/home/u/Library/Logs/docketship')
  })
})

const HUB_INPUT = { nodePath: '/usr/bin/node', cliPath: '/opt/docketship/dist/cli.js', port: 8977, home: '/home/u', uid: 501 }

describe('the hub service', () => {
  it('launchd runs hub serve on the port, from the node and CLI paths given', () => {
    const plist = renderHubPlist(HUB_INPUT)
    expect(plist).toContain('<string>com.docketship.docketship-hub</string>')
    for (const arg of ['/usr/bin/node', '/opt/docketship/dist/cli.js', 'hub', 'serve', '--port', '8977', '--allow-commands']) expect(plist).toContain(`<string>${arg}</string>`)
    expect(plist).toContain('<key>KeepAlive</key>')
  })

  it('systemd runs hub serve and restarts it', () => {
    const unit = renderHubUnit(HUB_INPUT)
    expect(unit).toContain('"/opt/docketship/dist/cli.js" "hub" "serve" "--port" "8977"')
    expect(unit).toContain('Restart=always')
  })

  // docketship#4034: the same defect as the agent's. install-hub.sh renders the template, which starts node with three flags; the setup path wrote none.
  it('starts node with the flags the launchd template carries, and drifts from it in no flag', () => {
    const template = readFileSync(new URL('../../launchd/com.docketship.docketship-hub.plist.template', import.meta.url), 'utf8')
    const strings = [...template.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1] ?? '')
    expect(strings.slice(strings.findIndex((x) => x.endsWith('/node')) + 1, strings.findIndex((x) => x.endsWith('/dist/cli.js')))).toEqual([...HUB_NODE_FLAGS])
    const plistStrings = [...renderHubPlist(HUB_INPUT).matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1])
    const start = plistStrings.indexOf('/usr/bin/node')
    expect(plistStrings.slice(start, start + 5)).toEqual(['/usr/bin/node', ...HUB_NODE_FLAGS, '/opt/docketship/dist/cli.js'])
    expect(renderHubUnit(HUB_INPUT)).toContain('ExecStart="/usr/bin/node" "--max-old-space-size=512" "--max-semi-space-size=1" "--no-sparkplug" "/opt/docketship/dist/cli.js" "hub" "serve"')
  })

  // docketship#4033: two replica hubs of one build read 435,680 KB with MallocSpaceEfficient=1 and 602,560 KB without at 25:00, and 330,080 against 461,968 KB at 40:00, because macOS malloc then returns freed pages instead of keeping them resident.
  it('sets MallocSpaceEfficient=1 in the launchd job environment', () => {
    expect(renderHubPlist(HUB_INPUT)).toMatch(/<key>MallocSpaceEfficient<\/key>\s*<string>1<\/string>/)
  })

  it('names no person, machine or personal path', () => {
    for (const text of [renderHubPlist(HUB_INPUT), renderHubUnit(HUB_INPUT)]) expect(text).not.toMatch(/james|owner|beta|alpha|\.claude/i)
  })

  it('plans the plist and the launchctl load on macOS, the user unit and systemctl on Linux, and refuses Windows', () => {
    const mac = planHubService('darwin', HUB_INPUT)
    expect(mac.ok && mac.files[0]?.path).toBe('/home/u/Library/LaunchAgents/com.docketship.docketship-hub.plist')
    expect(mac.ok && mac.commands.map((c) => c.file)).toEqual(['launchctl', 'launchctl'])
    const linux = planHubService('linux', HUB_INPUT)
    expect(linux.ok && linux.files[0]?.path).toBe('/home/u/.config/systemd/user/docketship-hub.service')
    expect(linux.ok && linux.commands.map((c) => c.args[1])).toEqual(['daemon-reload', 'enable', 'restart'])
    expect(planHubService('win32', HUB_INPUT).ok).toBe(false)
  })

  it('#3669: a launchd plist or systemd unit holds --allow-commands only once the service file names it', () => {
    expect(hubServiceAllowsCommands(renderHubPlist(HUB_INPUT))).toBe(true)
    expect(hubServiceAllowsCommands(renderHubUnit(HUB_INPUT))).toBe(true)
    expect(hubServiceAllowsCommands(renderHubPlist(HUB_INPUT).replace('--allow-commands', '--port'))).toBe(false)
    expect(hubServiceAllowsCommands('')).toBe(false)
  })
})

describe('the GitHub App next step (docketship#3663, #5156)', () => {
  const installed = { DOCKETSHIP_TOKEN: 'a', DOCKETSHIP_HUB_TOKEN: 'b', DOCKETSHIP_API_TOKEN: 'named-api-token', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }

  it('prints the hub URL and names docketship github-app register as optional, for events within seconds, after an install with no githubApp block', async () => {
    const r = rig({ githubAppConfigured: () => false })
    expect(await setupMachine([], r.deps)).toBe(0)
    const text = r.out.join('\n')
    expect(text).toContain('Hub: http://127.0.0.1:8977/')
    expect(text).toContain('Setup page: http://127.0.0.1:8977/v2/setup')
    expect(text).toContain('Optional: `docketship github-app register` registers a GitHub App, for events within seconds')
    expect(text).toContain('the hub polls each tracked repo through the gh login every 15 minutes')
    expect(text).not.toContain('The hub does not start until the App is registered')
    expect(text).not.toContain('exits with code 2')
  })

  it('prints nothing about the GitHub App after an install when the config has the githubApp block', async () => {
    const r = rig({ githubAppConfigured: () => true })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.out.join('\n')).not.toMatch(/github-app|GitHub App/)
  })

  it('prints the optional step on a second run that changes nothing, while the block is missing', async () => {
    const r = rig({ existingEnv: () => installed, servicesInstalled: () => ({ hub: true, agent: true }), configPresent: () => true, githubAppConfigured: () => false })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.out.join('\n')).toContain('already installed')
    expect(r.out.join('\n')).toContain('Optional: `docketship github-app register`')
  })

  it('prints nothing about the GitHub App on a second run when the block is present', async () => {
    const r = rig({ existingEnv: () => installed, servicesInstalled: () => ({ hub: true, agent: true }), configPresent: () => true, githubAppConfigured: () => true })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.out.join('\n')).not.toMatch(/github-app|GitHub App/)
  })
})

describe('a machine with no GitHub App (docketship#3886, #5156)', () => {
  const noApp = { githubAppConfigured: () => false }

  it('waits for the hub, sets the owner password, and opens the setup page', async () => {
    const r = rig(noApp)
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toContain('install-hub 8977')
    expect(r.calls).toContain('install-agent http://127.0.0.1:8977')
    expect(r.err).toEqual([])
    expect(r.passwords).toHaveLength(1)
    expect(r.written.some((entries) => 'DOCKETSHIP_PASSWORD_SET' in entries)).toBe(true)
    expect(r.out.join('\n')).toContain('generated-password')
    expect(r.opened).toEqual(['http://127.0.0.1:8977/v2/setup'])
  })

  it('names the macOS hub restart for after the App is installed', async () => {
    const r = rig(noApp)
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.out.join('\n')).toContain('launchctl kickstart -k gui/$(id -u)/com.docketship.docketship-hub')
  })

  it('names the systemctl restart on Linux', async () => {
    const r = rig({ ...noApp, platform: 'linux' })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.out.join('\n')).toContain('systemctl --user restart docketship-hub')
  })

  it('reports a hub that does not answer, as with an App', async () => {
    const r = rig({ ...noApp, hubAnswers: async () => false })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain('The hub did not answer')
  })

  it('--dry-run promises the owner password with no App', async () => {
    const r = rig(noApp)
    expect(await setupMachine(['--dry-run'], r.deps)).toBe(0)
    const text = r.out.join('\n')
    expect(text).toContain('set the owner\'s password through')
    expect(text).not.toContain('skip the owner password')
  })
})

describe('setup names the v2 setup page (docketship#5215)', () => {
  const OLD_PAGE = /:\d+\/setup\b/

  it('prints and opens /v2/setup after an install, and names no /setup page', async () => {
    const r = rig()
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.out).toContain('Setup page: http://127.0.0.1:8977/v2/setup')
    expect(r.opened).toEqual(['http://127.0.0.1:8977/v2/setup'])
    expect([...r.out, ...r.err].join('\n')).not.toMatch(OLD_PAGE)
  })

  it('the "already installed" run names /v2/setup', async () => {
    const r = rig({
      existingEnv: () => ({ DOCKETSHIP_TOKEN: 't', DOCKETSHIP_HUB_TOKEN: 'h', DOCKETSHIP_API_TOKEN: 'named-api-token', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }),
      servicesInstalled: () => ({ hub: true, agent: true }),
      configPresent: () => true,
    })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual([])
    expect(r.out.join('\n')).toContain('already installed')
    expect(r.out).toContain('Setup page: http://127.0.0.1:8977/v2/setup')
  })

  it('--dry-run says it would open /v2/setup', async () => {
    const r = rig()
    expect(await setupMachine(['--dry-run'], r.deps)).toBe(0)
    expect(r.out).toContain('  open http://127.0.0.1:8977/v2/setup')
  })

  it('a failed tailscale serve names /v2/setup as the page to open by hand', async () => {
    const r = rig({ confirm: async () => true, probe: async (file, args) => (file === 'tailscale' && args[0] === 'serve' ? { ok: false, stdout: '' } : healthyProbe()(file, args)) })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain('then open https://hub-mac.tailnet.example:8977/v2/setup.')
  })

  it('names /settings for the passkey, which the v2 setup page has no card for', async () => {
    const r = rig({ confirm: async () => true })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.out).toContain('Register a passkey at https://hub-mac.tailnet.example:8977/settings; the passkey works at the tailnet address above.')
  })
})

describe('the docketship command line', () => {
  it('lists setup', () => {
    expect(COMMANDS.map((c) => c.name)).toContain('setup')
  })
})

describe('the npm package', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { private?: boolean; bin?: Record<string, string>; files?: string[]; name?: string }

  it('is named docketship, is not private, and ships dist/cli.js as the docketship bin', () => {
    expect(pkg.name).toBe('docketship')
    expect(pkg.private).not.toBe(true)
    expect(pkg.bin).toEqual({ docketship: 'dist/cli.js' })
    expect(pkg.files).toContain('dist')
  })
})

// docketship#5177: a fresh Ubuntu 24.04 machine got macOS install advice, setup failed without Tailscale, and the hub's systemd unit had no PATH, so the hub could not find `gh`.
describe('setup on Linux (#5177)', () => {
  const linux = (over: Partial<SetupDeps> = {}, broken: string[] = []): Rig => rig({ platform: 'linux', ...plansFor('linux'), ...over }, broken)
  const NO_TAILNET = ['tailscale status --json']
  const HUB_UNIT_PATH = `${HOME}/.config/systemd/user/docketship-hub.service`
  const AGENT_UNIT_PATH = `${HOME}/.config/systemd/user/docketship-agent.service`

  it('names apt or official install commands for every missing piece, and no line names brew', async () => {
    const r = linux({}, [...NO_TAILNET, 'node --version', 't3 --version', 'claude --version', 'gh auth status'])
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.calls).toEqual([])
    const text = r.err.join('\n')
    expect(text).toContain('https://deb.nodesource.com/setup_24.x')
    expect(text).toContain('https://cli.github.com/packages')
    expect(text).toContain('sudo apt install gh')
    expect(text).toContain('https://claude.ai/install.sh')
    expect(text).toContain('https://tailscale.com/install.sh')
    expect(text).toContain('gh auth login')
    expect(text).not.toMatch(/brew/i)
  })

  it('asks for Node 24 from NodeSource when the node on PATH is older', async () => {
    const r = linux({ probe: async (file, args) => (file === 'node' ? { ok: true, stdout: 'v20.11.0\n' } : healthyProbe()(file, args)) })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain('https://deb.nodesource.com/setup_24.x')
  })

  it('with Tailscale absent, continues, binds the hub to every address, prints the LAN address and says Tailscale is optional', async () => {
    const questions: string[] = []
    const r = linux({ confirm: async (q) => { questions.push(q); return false } }, NO_TAILNET)
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toContain('install-hub 8977')
    expect(r.files.get(HUB_UNIT_PATH)).toContain('"hub" "serve" "--port" "8977" "--host" "0.0.0.0" "--allow-commands"')
    const text = r.out.join('\n')
    expect(text).toContain('Setup page: http://198.51.100.20:8977/v2/setup')
    expect(r.out.filter((line) => line.includes('Tailscale is optional for reaching the hub from other machines'))).toHaveLength(1)
    expect(text).toContain('https://tailscale.com/install.sh')
    expect(r.serves).toEqual([])
    expect(questions.some((q) => q.includes('tailnet'))).toBe(false)
    expect(r.origins).toEqual([undefined])
    expect(r.opened).toEqual(['http://198.51.100.20:8977/v2/setup'])
    expect(r.err).toEqual([])
  })

  it('keeps the agent on the loopback URL in LAN mode, so a second run finds its own hub', async () => {
    const r = linux({}, NO_TAILNET)
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toContain('install-agent http://127.0.0.1:8977')
    expect(r.written[0]?.DOCKETSHIP_HUB_URL).toBe('http://127.0.0.1:8977')
  })

  it('#5215: with only Tailscale missing, prints the Tailscale line as a note after the checks pass, in no "needs these first" list', async () => {
    const r = linux({}, NO_TAILNET)
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.err).toEqual([])
    expect(r.out.filter((line) => line.startsWith('Tailscale is optional'))).toHaveLength(1)
    expect(r.out.join('\n')).not.toContain('needs these first')
    expect(r.out.join('\n')).not.toContain('(optional)')
  })

  it('#5215: with another piece missing too, the "needs these first" list holds only that piece, and the Tailscale line follows it as a note', async () => {
    const r = linux({}, [...NO_TAILNET, 't3 --version'])
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.err[0]).toBe('docketship setup needs these first, and changed nothing:')
    expect(r.err.filter((line) => line.startsWith('  - '))).toEqual([expect.stringContaining('T3 Code is not installed')])
    expect(r.err.at(-2)).toBe('Install or sign in, then run the same command again.')
    expect(r.err.at(-1)).toMatch(/^Note: Tailscale is optional .*tailscale\.com\/install\.sh/)
  })

  it('with Tailscale absent and no LAN address, binds the hub to loopback and says so', async () => {
    const r = linux({ lanAddress: () => undefined }, NO_TAILNET)
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.files.get(HUB_UNIT_PATH)).not.toContain('--host')
    const text = r.out.join('\n')
    expect(text).toContain('Setup page: http://127.0.0.1:8977/v2/setup')
    expect(text).toContain('no LAN address')
  })

  it('--dry-run in LAN mode names the LAN address and the bind', async () => {
    const r = linux({}, NO_TAILNET)
    expect(await setupMachine(['--dry-run'], r.deps)).toBe(0)
    const text = r.out.join('\n')
    expect(text).toContain('http://198.51.100.20:8977')
    expect(text).toContain('--host 0.0.0.0')
    expect(text).not.toContain('tailscale serve')
  })

  it('with Tailscale signed in, keeps the hub on loopback and asks the tailnet question', async () => {
    const r = linux({ confirm: async () => true })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.files.get(HUB_UNIT_PATH)).not.toContain('--host')
    expect(r.serves).toEqual(['tailscale serve --bg --https=8977 http://127.0.0.1:8977'])
  })

  it('writes Environment=PATH= into both units: the directories where setup found node, gh, t3 and claude, then the system directories', async () => {
    const found: Record<string, string> = { node: '/usr/local/bin/node', gh: '/home/linuxbrew/.linuxbrew/bin/gh', t3: `${HOME}/.local/bin/t3`, claude: `${HOME}/.npm-global/bin/claude` }
    const r = linux({ locate: (name) => found[name] }, NO_TAILNET)
    expect(await setupMachine([], r.deps)).toBe(0)
    const path = `Environment=PATH=/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:${HOME}/.local/bin:${HOME}/.npm-global/bin:/usr/bin:/bin:/usr/sbin:/sbin`
    expect(r.files.get(HUB_UNIT_PATH)?.split('\n')).toContain(path)
    expect(r.files.get(AGENT_UNIT_PATH)?.split('\n')).toContain(path)
  })

  it('the launchd plists carry the same directories in EnvironmentVariables', async () => {
    const found: Record<string, string> = { gh: '/opt/homebrew/bin/gh', t3: `${HOME}/.t3/bin/t3`, claude: `${HOME}/.claude/local/claude` }
    const r = rig({ locate: (name) => found[name] })
    expect(await setupMachine([], r.deps)).toBe(0)
    const path = `<key>PATH</key>\n\t\t<string>/usr/local/bin:/opt/homebrew/bin:${HOME}/.t3/bin:${HOME}/.claude/local:${HOME}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>`
    expect(r.files.get(`${HOME}/Library/LaunchAgents/com.docketship.docketship-hub.plist`)).toContain(path)
    expect(r.files.get(`${HOME}/Library/LaunchAgents/com.docketship.docketship-agent.plist`)).toContain(path)
  })

  it('runs loginctl enable-linger for the user after a yes', async () => {
    const ran: string[] = []
    const questions: string[] = []
    const r = linux({ confirm: async (q) => { questions.push(q); return q.includes('enable-linger') }, probe: async (file, args) => { ran.push(`${file} ${args.join(' ')}`); return healthyProbe()(file, args) } })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(questions.some((q) => q.includes('loginctl enable-linger u'))).toBe(true)
    expect(ran).toContain('loginctl enable-linger u')
    expect(r.out.join('\n')).not.toContain('Run `loginctl enable-linger u`')
  })

  it('runs loginctl enable-linger without asking under --yes', async () => {
    const ran: string[] = []
    const questions: string[] = []
    const r = linux({ confirm: async (q) => { questions.push(q); return false }, probe: async (file, args) => { ran.push(`${file} ${args.join(' ')}`); return healthyProbe()(file, args) } })
    expect(await setupMachine(['--yes'], r.deps)).toBe(0)
    expect(questions).toEqual([])
    expect(ran).toContain('loginctl enable-linger u')
  })

  it('prints the linger command and runs nothing when the user says no', async () => {
    const ran: string[] = []
    const r = linux({ probe: async (file, args) => { ran.push(`${file} ${args.join(' ')}`); return healthyProbe()(file, args) } })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(ran).not.toContain('loginctl enable-linger u')
    expect(r.out.join('\n')).toContain('loginctl enable-linger u')
  })

  it('prints the linger command and carries on when loginctl fails', async () => {
    const r = linux({}, ['loginctl enable-linger u'])
    expect(await setupMachine(['--yes'], r.deps)).toBe(0)
    expect(r.out.join('\n')).toContain('loginctl enable-linger u')
    expect(r.out.join('\n')).toContain('Setup page:')
  })

  it('does not ask about linger when the user already lingers', async () => {
    const questions: string[] = []
    const r = linux({ confirm: async (q) => { questions.push(q); return false }, probe: async (file, args) => (file === 'loginctl' && args[0] === 'show-user' ? { ok: true, stdout: 'yes\n' } : healthyProbe()(file, args)) })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(questions.some((q) => q.includes('linger'))).toBe(false)
    expect(r.out.join('\n')).not.toContain('enable-linger')
  })

  it('never runs loginctl on macOS', async () => {
    const ran: string[] = []
    const r = rig({ probe: async (file, args) => { ran.push(file); return healthyProbe()(file, args) } })
    expect(await setupMachine(['--yes'], r.deps)).toBe(0)
    expect(ran).not.toContain('loginctl')
    expect(ran).not.toContain('systemctl')
  })

  it('with no user systemd bus, prints the linger and XDG_RUNTIME_DIR advice and exits 1 before writing anything', async () => {
    const r = linux({}, ['systemctl --user show-environment'])
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.calls).toEqual([])
    const text = r.err.join('\n')
    expect(text).toContain('loginctl enable-linger u')
    expect(text).toContain('export XDG_RUNTIME_DIR=/run/user/$(id -u)')
    expect(r.out.join('\n')).not.toContain('Installed docketship')
  })

  it('when systemctl --user fails with "Failed to connect to bus" at install, prints the same advice and exits 1 before claiming success', async () => {
    const r = linux({ installHub: async () => ({ ok: false, message: 'systemctl --user daemon-reload failed: Failed to connect to bus: No medium found' }) })
    expect(await setupMachine([], r.deps)).toBe(1)
    const text = r.err.join('\n')
    expect(text).toContain('loginctl enable-linger u')
    expect(text).toContain('export XDG_RUNTIME_DIR=/run/user/$(id -u)')
    expect(r.out.join('\n')).not.toMatch(/Installed docketship|Setup page:/)
  })

  it('rewrites the agent unit on a second run when its PATH changed', async () => {
    const r = linux({
      existingEnv: () => ({ DOCKETSHIP_TOKEN: 'a', DOCKETSHIP_HUB_TOKEN: 'b', DOCKETSHIP_API_TOKEN: 'named-api-token', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }),
      servicesInstalled: () => ({ hub: true, agent: true }),
      agentServiceStale: () => true,
      configPresent: () => true,
    })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual(['install-agent http://127.0.0.1:8977'])
  })

  it('names the PATH change when a second run rewrites the hub unit for it', async () => {
    const r = linux({
      existingEnv: () => ({ DOCKETSHIP_TOKEN: 'a', DOCKETSHIP_HUB_TOKEN: 'b', DOCKETSHIP_API_TOKEN: 'named-api-token', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }),
      servicesInstalled: () => ({ hub: true, agent: true }),
      hubServiceStale: () => ['PATH'],
      configPresent: () => true,
    })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual(['install-hub 8977'])
    expect(r.out.join('\n')).toContain('rewrote the hub service file (PATH)')
  })
})

describe('Linux setup helpers (#5177)', () => {
  it('userNameOf reads $USER and falls back to the OS user name when it is unset or empty', () => {
    expect(userNameOf({ USER: 'ana' }, () => 'os-user')).toBe('ana')
    expect(userNameOf({}, () => 'os-user')).toBe('os-user')
    expect(userNameOf({ USER: '' }, () => 'os-user')).toBe('os-user')
  })

  it('lanAddressOf picks the first external IPv4 address and skips loopback, link-local, container bridges and Tailscale', () => {
    const v4 = (address: string, internal = false) => ({ address, family: 'IPv4', internal })
    expect(lanAddressOf({ lo: [v4('127.0.0.1', true)], docker0: [v4('203.0.113.1')], tailscale0: [v4('203.0.113.2')], eth0: [{ address: 'fe80::1', family: 'IPv6', internal: false }, v4('169.254.3.4'), v4('198.51.100.20')] })).toBe('198.51.100.20')
    expect(lanAddressOf({ lo: [v4('127.0.0.1', true)], 'br-1a2b': [v4('203.0.113.3')], veth9: [v4('203.0.113.9')] })).toBeUndefined()
  })

  it('hubServiceDrift names what differs between the file on disk and the planned file', () => {
    const plan = (over: Partial<Parameters<typeof renderHubUnit>[0]> = {}) => renderHubUnit({ ...HUB_INPUT, pathDirs: ['/opt/gh/bin'], ...over })
    expect(hubServiceDrift(plan(), plan())).toEqual([])
    expect(hubServiceDrift(plan({ pathDirs: [] }), plan())).toEqual(['PATH'])
    expect(hubServiceDrift(plan(), plan({ host: '0.0.0.0' }))).toEqual(['bind address'])
    expect(hubServiceDrift(plan().replace(' "--allow-commands"', ''), plan())).toEqual(['--allow-commands'])
    expect(hubServiceDrift(renderHubPlist(HUB_INPUT), renderHubPlist({ ...HUB_INPUT, host: '0.0.0.0', pathDirs: ['/opt/gh/bin'] }))).toEqual(['PATH', 'bind address'])
  })
})

/** A machine whose hub and agent are installed and whose password is set, on port 8977. */
const SET_UP = {
  existingEnv: () => ({ DOCKETSHIP_TOKEN: 'a', DOCKETSHIP_HUB_TOKEN: 'b', DOCKETSHIP_API_TOKEN: 'named-api-token', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }),
  servicesInstalled: () => ({ hub: true, agent: true }),
  configPresent: () => true,
}

describe('setup checks the hub port (docketship#5198)', () => {
  const busy = { portBusy: async () => true }

  const wroteNothing = (r: Rig): void => {
    expect(r.calls).toEqual([])
    expect(r.written).toEqual([])
    expect(r.files.size).toBe(0)
    expect(r.serves).toEqual([])
    expect(r.skillsRuns).toBe(0)
  }

  it('--yes with another program on the port exits 1 before writing anything, names the port and suggests --port', async () => {
    const probed: string[] = []
    const r = rig({ portBusy: async (port, host) => { probed.push(`${host}:${port}`); return true } })
    expect(await setupMachine(['--yes'], r.deps)).toBe(1)
    wroteNothing(r)
    expect(probed).toEqual(['127.0.0.1:8977'])
    const text = r.err.join('\n')
    expect(text).toContain('8977')
    expect(text).toContain('--port <n>')
  })

  it('probes the port --port chose, even when this machine\'s hub service names another one', async () => {
    const r = rig({ ...busy, hubServicePort: () => 8977 })
    expect(await setupMachine(['--port', '9100'], r.deps)).toBe(1)
    wroteNothing(r)
    expect(r.err.join('\n')).toContain('9100')
  })

  it('does not take the env file\'s hub URL as proof: with no hub service file and a listener that is not a docketship hub it exits 1', async () => {
    const r = rig({ ...busy, existingEnv: () => ({ DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_HUB_TOKEN: 'x', DOCKETSHIP_API_TOKEN: 'named-api-token' }) })
    expect(await setupMachine(['--yes'], r.deps)).toBe(1)
    wroteNothing(r)
  })

  it('proceeds as a rerun when this machine\'s hub service file names the busy port', async () => {
    const r = rig({ ...SET_UP, ...busy, hubServicePort: () => 8977 })
    expect(await setupMachine(['--yes'], r.deps)).toBe(0)
    expect(r.out.join('\n')).toContain('Nothing changed')
    expect(r.err).toEqual([])
  })

  it('rewrites a stale hub service as a rerun when its file names the busy port', async () => {
    const r = rig({ ...SET_UP, ...busy, hubServicePort: () => 8977, hubServiceStale: () => ['PATH'] })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual(['install-hub 8977'])
  })

  it('proceeds when the listener on the port answers as a docketship hub', async () => {
    const asked: string[] = []
    const r = rig({ ...busy, answersAsHub: async (url) => { asked.push(url); return true } })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(asked).toEqual(['http://127.0.0.1:8977'])
    expect(r.calls).toContain('install-hub 8977')
  })

  it('--dry-run reports the busy port, suggests --port, writes nothing and exits 0', async () => {
    const r = rig(busy)
    expect(await setupMachine(['--dry-run'], r.deps)).toBe(0)
    wroteNothing(r)
    const text = r.out.join('\n')
    expect(text).toMatch(/another program is listening on port 8977/i)
    expect(text).toContain('--port <n>')
    expect(text).toContain('Files and commands, in order:')
  })
})

describe('setup waits for the hub it started (docketship#5198)', () => {
  const LOG = '/home/u/Library/Logs/docketship/hub.stderr.log'
  const thirty = Array.from({ length: 30 }, (_, i) => `log line ${i + 1}.`).join('\n') + '\n'

  /** A rig whose hub answers on poll number `answersOn` (never by default), recording each poll and the time slept. */
  const polling = (over: Partial<SetupDeps> = {}, answersOn = Number.POSITIVE_INFINITY) => {
    const polls: string[] = []
    let clock = 0
    const r = rig({
      hubAnswers: async (url) => { polls.push(url); return polls.length >= answersOn },
      now: () => clock,
      sleep: async (ms) => { clock += ms },
      readText: (path) => (path === LOG ? thirty : undefined),
      ...over,
    })
    return { r, polls, elapsed: () => clock }
  }

  it('carries on when the hub answers its health route on the third poll', async () => {
    const { r, polls, elapsed } = polling({}, 3)
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(polls).toEqual(Array(3).fill('http://127.0.0.1:8977/api/system/health'))
    expect(elapsed()).toBe(2_000)
    expect(r.passwords).toHaveLength(1)
    expect(r.err).toEqual([])
  })

  it('gives up after 15 s, prints the last 20 lines of the hub log and exits 1', async () => {
    const { r, elapsed } = polling()
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(elapsed()).toBe(15_000)
    const text = r.err.join('\n')
    expect(text).toContain('http://127.0.0.1:8977/api/system/health')
    expect(text).toContain(LOG)
    expect(text).toContain('log line 11.')
    expect(text).toContain('log line 30.')
    expect(text).not.toContain('log line 10.')
    expect(r.passwords).toEqual([])
    expect(r.skillsRuns).toBe(0)
  })

  it('also waits when it restarts the hub of a machine whose password is already set, and names the tailscale line still to run', async () => {
    const { r } = polling({ ...SET_UP, hubServiceStale: () => ['PATH'] })
    expect(await setupMachine(['--yes'], r.deps)).toBe(1)
    const text = r.err.join('\n')
    expect(text).toContain('log line 30.')
    expect(text).toContain('tailscale serve --bg --https=8977 http://127.0.0.1:8977')
    expect(text).toContain('docketship skills install')
    expect(r.serves).toEqual([])
  })

  it('does not wait when it only rewrites the agent service', async () => {
    const { r, polls } = polling({ ...SET_UP, agentServiceStale: () => true })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(polls).toEqual([])
  })

  it('names the missing log and still exits 1', async () => {
    const { r } = polling({ readText: () => undefined })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain(`No hub log at ${LOG}`)
  })

  it('on Linux prints the last 20 journal lines through the runner', async () => {
    const ran: string[] = []
    const healthy = healthyProbe()
    const { r } = polling({
      platform: 'linux',
      ...plansFor('linux'),
      probe: async (file, args) => {
        if (file !== 'journalctl') return healthy(file, args)
        ran.push(`${file} ${args.join(' ')}`)
        return { ok: true, stdout: 'hub[1]: listen EADDRINUSE\n' }
      },
    })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(ran).toEqual(['journalctl --user -u docketship-hub -n 20 --no-pager'])
    expect(r.err.join('\n')).toContain('listen EADDRINUSE')
  })

  it('on Linux names the journal command when journalctl fails', async () => {
    const { r } = polling({ platform: 'linux', ...plansFor('linux'), probe: healthyProbe(['journalctl --user -u docketship-hub -n 20 --no-pager']) })
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain('Could not read the hub log. Run: journalctl --user -u docketship-hub -n 20 --no-pager')
  })
})
