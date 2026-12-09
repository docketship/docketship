// docketship#5197: `docketship setup --hub-only` installs the hub service and no agent, on a machine with no T3 Code and no Claude Code (reqts/v2-setup.md "A hub on another computer").
// Its preflight probes neither `t3` nor `claude`, it mints no T3 token, it marks the machine config hub-only, and it prints the hub URL and the `docketship join` step for a T3 machine.
// A plain `setup` on a machine marked hub-only stays hub-only until T3 Code and Claude Code are on PATH; then it installs the agent and clears the mark.
import { describe, expect, it } from 'vitest'
import { planAgentService } from '../../src/onboard/agent-service.js'
import { planHubService } from '../../src/onboard/hub-service.js'
import type { Probe } from '../../src/onboard/preflight.js'
import type { FixedInstallStore } from '../../src/onboard/fixed-install.js'
import { setupMachine, type SetupDeps } from '../../src/onboard/setup.js'

const HOME = '/home/u'
const NODE = '/usr/local/bin/node'
const CLI = '/usr/local/lib/node_modules/docketship/dist/cli.js'
/** The probe keys a hub box lacks: no T3 Code and no Claude Code. */
const NO_AGENT_TOOLS = ['t3 --version', 'claude --version']
const FULL_ENV = { DOCKETSHIP_HUB_TOKEN: 'b', DOCKETSHIP_API_TOKEN: 'named-api-token', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977', DOCKETSHIP_STATE_URL: 'sqlite:/x', DOCKETSHIP_PASSWORD_SET: '1' }

interface Rig {
  deps: SetupDeps
  calls: string[]
  probes: string[]
  out: string[]
  err: string[]
  written: Array<Record<string, string>>
  /** Each value `markHubOnly` was given. */
  marks: boolean[]
  files: Map<string, string>
  skillsRuns: number
}

function rig(over: Partial<SetupDeps> = {}, broken: string[] = []): Rig {
  const calls: string[] = []
  const probes: string[] = []
  const out: string[] = []
  const err: string[] = []
  const written: Array<Record<string, string>> = []
  const marks: boolean[] = []
  const files = new Map<string, string>()
  const state = { skillsRuns: 0 }
  const platform = over.platform ?? 'darwin'
  const probe: Probe = async (file, args) => {
    const key = `${file} ${args.join(' ')}`
    probes.push(key)
    if (key.startsWith('tailscale serve')) return { ok: true, stdout: '' }
    if (broken.includes(key)) return { ok: false, stdout: '' }
    if (key === 'tailscale status --json') return { ok: true, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'hub-box.tailnet.example.' } }) }
    if (key === 'gh api user --jq .login') return { ok: true, stdout: 'octocat\n' }
    if (key === 'node --version') return { ok: true, stdout: 'v24.1.0\n' }
    return { ok: true, stdout: '' }
  }
  const planHub: SetupDeps['planHub'] = (spec) => planHubService(platform, { nodePath: NODE, cliPath: CLI, port: spec.port, host: spec.host, pathDirs: spec.pathDirs, home: HOME, uid: 501 })
  const planAgent: SetupDeps['planAgent'] = (spec) => planAgentService(platform, { nodePath: NODE, cliPath: CLI, hubUrl: spec.hubUrl, pathDirs: spec.pathDirs, home: HOME, uid: 501 })
  const record = (plan: ReturnType<SetupDeps['planHub']>): void => {
    if (plan.ok) for (const file of plan.files) files.set(file.path, file.content)
  }
  const deps: SetupDeps = {
    platform,
    existingEnv: () => ({}),
    servicesInstalled: () => ({ hub: false, agent: false }),
    hubServiceStale: () => [],
    agentServiceStale: () => false,
    configPresent: () => false,
    githubAppConfigured: () => true,
    hubOnlyMarked: () => false,
    markHubOnly: (hubOnly) => { calls.push(`mark ${hubOnly}`); marks.push(hubOnly) },
    writeMachineConfig: () => { calls.push('config') },
    generateHubToken: () => 'generated-hub-token',
    generatePassword: () => 'generated-password',
    stateStoreUrl: () => 'sqlite:/home/u/.local/state/docketship/hub-state.sqlite',
    mintT3Token: async () => { calls.push('mint'); return { ok: true, token: 't3-session', sessionId: 'sess-1' } },
    writeEnv: (entries) => { calls.push('write'); written.push(entries) },
    probe,
    planHub,
    planAgent,
    locate: () => undefined,
    lanAddress: () => '198.51.100.20',
    userName: () => 'u',
    paths: { env: `${HOME}/.config/docketship/env`, config: `${HOME}/.config/docketship/config.json`, hubLog: `${HOME}/Library/Logs/docketship/hub.stderr.log` },
    portBusy: async () => false,
    hubServicePort: () => undefined,
    answersAsHub: async () => false,
    hubAnswers: async () => true,
    now: () => 0,
    sleep: async () => undefined,
    readText: () => undefined,
    installHub: async (spec) => { calls.push(`install-hub ${spec.port}`); record(planHub(spec)); return { ok: true, detail: 'loaded the hub job' } },
    installAgent: async (spec) => { calls.push(`install-agent ${spec.hubUrl}`); record(planAgent(spec)); return { ok: true, detail: 'loaded the agent job' } },
    mintApiToken: async () => { calls.push('mint-api'); return { ok: true, token: 'minted-api-token' } },
    setOwnerPassword: async () => { calls.push('password'); return { ok: true } },
    confirm: async () => false,
    openUrl: () => {},
    installSkills: async () => { state.skillsRuns += 1; return 0 },
    repointHooks: () => ({ ok: true }),
    cliPath: CLI,
    fixedInstall: noFixedInstall,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...over,
  }
  return { deps, calls, probes, out, err, written, marks, files, get skillsRuns() { return state.skillsRuns } }
}

/** A global install: setup never calls the fixed-install store. */
const noFixedInstall: FixedInstallStore = {
  root: `${HOME}/.local/share/docketship`,
  versionOf: () => '1.2.3',
  exists: () => false,
  copy: () => { throw new Error('a global install copies nothing') },
  list: () => [],
  remove: () => { throw new Error('a global install removes nothing') },
}

const HUB_PLIST = `${HOME}/Library/LaunchAgents/com.docketship.docketship-hub.plist`

describe('setup --hub-only (#5197)', () => {
  it('with no t3 and no claude on PATH passes preflight, writes the hub service and no agent service, and prints the hub URL and the join step', async () => {
    const r = rig({}, NO_AGENT_TOOLS)
    expect(await setupMachine(['--hub-only', '--yes'], r.deps)).toBe(0)
    expect(r.probes).not.toContain('t3 --version')
    expect(r.probes).not.toContain('claude --version')
    expect(r.calls).not.toContain('mint')
    expect(r.calls).toContain('install-hub 8977')
    expect(r.calls.some((call) => call.startsWith('install-agent'))).toBe(false)
    expect([...r.files.keys()]).toEqual([HUB_PLIST])
    expect(r.marks).toEqual([true])
    expect(r.calls).toContain('password')
    expect(r.written[0]).not.toHaveProperty('DOCKETSHIP_TOKEN')
    expect(r.skillsRuns).toBe(0)
    const text = r.out.join('\n')
    expect(text).toContain('Hub: https://hub-box.tailnet.example:8977/')
    expect(text).toContain('npx docketship join <code>')
    expect(text).toContain('Open https://hub-box.tailnet.example:8977/v2/setup, sign in, and in step 2 (Machines) choose Issue a code.')
    expect(text).toContain('Once a machine is connected, step 2 reads This machine: choose Add another machine, then Issue a code.')
    expect(text).not.toMatch(/:8977\/setup\b/)
  })

  it('without gh signed in exits 1 naming gh auth login and its device code, and asks for no T3 Code or Claude Code', async () => {
    const r = rig({}, [...NO_AGENT_TOOLS, 'gh auth status'])
    expect(await setupMachine(['--hub-only'], r.deps)).toBe(1)
    expect(r.calls).toEqual([])
    const text = r.err.join('\n')
    expect(text).toContain('gh auth login')
    expect(text).toContain('github.com/login/device')
    expect(text).not.toContain('T3 Code')
    expect(text).not.toContain('Claude Code')
  })

  it('--dry-run lists the hub file and no agent file, names no T3 token, and changes nothing', async () => {
    const r = rig({}, NO_AGENT_TOOLS)
    expect(await setupMachine(['--hub-only', '--dry-run'], r.deps)).toBe(0)
    expect(r.calls).toEqual([])
    const text = r.out.join('\n')
    expect(text).toContain(HUB_PLIST)
    expect(text).not.toContain('docketship-agent')
    expect(text).not.toContain('T3 token')
    expect(text).not.toContain('T3 Code')
    expect(text).not.toContain('skills install')
    expect(text).toContain('hub-only')
    expect(text).toContain('npx docketship join <code>')
  })

  it('on a machine that already runs an agent service leaves the agent alone and says so', async () => {
    const r = rig({ servicesInstalled: () => ({ hub: false, agent: true }), agentServiceStale: () => true })
    expect(await setupMachine(['--hub-only', '--yes'], r.deps)).toBe(0)
    expect(r.calls.some((call) => call.startsWith('install-agent'))).toBe(false)
    expect(r.calls).toContain('install-hub 8977')
    expect(r.out.join('\n')).toContain('left the agent service that already runs on this machine in place')
  })

  it('on Linux still checks Node, and keeps every other check', async () => {
    const r = rig({ platform: 'linux' }, [...NO_AGENT_TOOLS, 'node --version'])
    expect(await setupMachine(['--hub-only'], r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain('Node 24')
    expect(r.err.join('\n')).not.toContain('Claude Code')
  })

  it('a second run on an installed hub-only machine changes nothing and still prints the join step', async () => {
    const r = rig({ existingEnv: () => FULL_ENV, servicesInstalled: () => ({ hub: true, agent: false }), configPresent: () => true, hubOnlyMarked: () => true }, NO_AGENT_TOOLS)
    expect(await setupMachine(['--hub-only'], r.deps)).toBe(0)
    expect(r.calls).toEqual([])
    const text = r.out.join('\n')
    expect(text).toContain('already installed')
    expect(text).toContain('hub-only')
    expect(text).toContain('npx docketship join <code>')
  })
})

describe('plain setup on a machine marked hub-only (#5197)', () => {
  it('with no T3 Code on PATH stays hub-only: passes preflight, installs no agent, mints no token and says how to add one', async () => {
    const r = rig({ existingEnv: () => FULL_ENV, servicesInstalled: () => ({ hub: true, agent: false }), configPresent: () => true, hubOnlyMarked: () => true }, NO_AGENT_TOOLS)
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual([])
    const text = r.out.join('\n')
    expect(text).toContain('This machine is set up hub-only')
    expect(text).toContain('T3 Code and Claude Code')
  })

  it('with T3 Code and Claude Code on PATH installs the agent, mints the T3 token and clears the hub-only mark', async () => {
    const r = rig({ existingEnv: () => FULL_ENV, servicesInstalled: () => ({ hub: true, agent: false }), configPresent: () => true, hubOnlyMarked: () => true })
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual(['mint', 'write', 'mark false', 'install-agent http://127.0.0.1:8977'])
  })
})

describe('plain setup on an unmarked machine (#5197)', () => {
  it('installs the hub and the agent as before and never marks the machine hub-only', async () => {
    const r = rig()
    expect(await setupMachine([], r.deps)).toBe(0)
    expect(r.calls).toEqual(['mint', 'write', 'config', 'install-hub 8977', 'install-agent http://127.0.0.1:8977', 'mint-api', 'write', 'password', 'write'])
    expect(r.marks).toEqual([])
    expect(r.out.join('\n')).not.toContain('docketship join')
  })

  it('still requires T3 Code and Claude Code', async () => {
    const r = rig({}, NO_AGENT_TOOLS)
    expect(await setupMachine([], r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain('T3 Code')
    expect(r.err.join('\n')).toContain('Claude Code')
  })

  it('names --hub-only in the usage line', async () => {
    const r = rig()
    expect(await setupMachine(['--bogus'], r.deps)).toBe(2)
    expect(r.err.join('\n')).toContain('--hub-only')
  })
})
