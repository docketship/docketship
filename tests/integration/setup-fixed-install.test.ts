// docketship#5178: `npx docketship setup` copies the npx-run package into `~/.local/share/docketship/<version>` before it writes any service file, and every service file
// and skill link names that folder. A newer version installs beside the old one, repoints, restarts and then removes the old folder; a failed copy changes nothing.
// Runs `setupMachine` against a temp home (its path holds a space) with the real copy store and the real service planners; no systemctl, launchctl, npm or T3 runs.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { fixedInstallStore } from '../../src/adapters/fixed-install-live.js'
import { realHooksDeps } from '../../src/adapters/hooks-install-live.js'
import { realSkillsDeps } from '../../src/adapters/skills-install-live.js'
import { agentServiceDrift, planAgentService } from '../../src/onboard/agent-service.js'
import type { FixedInstallStore } from '../../src/onboard/fixed-install.js'
import { hooksMain, repointHookLinks } from '../../src/hooks/install.js'
import { hubServiceDrift, planHubService } from '../../src/onboard/hub-service.js'
import type { Probe } from '../../src/onboard/preflight.js'
import { setupMachine, type SetupDeps } from '../../src/onboard/setup.js'
import { installSkillsForSetup } from '../../src/skills/install.js'
import { tmpDir } from '../helpers/tmp.js'

const NODE = '/usr/bin/node'

const put = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

/** A probe for a Linux machine where every tool is present, signed in and lingering. */
const probe: Probe = async (file, args) => {
  const key = `${file} ${args.join(' ')}`
  if (key === 'tailscale status --json') return { ok: true, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tailnet.example.' } }) }
  if (key === 'gh api user --jq .login') return { ok: true, stdout: 'octocat\n' }
  if (key === 'node --version') return { ok: true, stdout: 'v24.1.0\n' }
  if (key.startsWith('loginctl show-user')) return { ok: true, stdout: 'yes\n' }
  return { ok: true, stdout: '' }
}

/** An npx cache folder holding docketship `version` and one runtime dependency, as `npx docketship` leaves it; answers the cli.js path. */
function npxFolder(home: string, hash: string, version: string): string {
  const modules = path.join(home, '.npm', '_npx', hash, 'node_modules')
  put(path.join(modules, 'docketship', 'package.json'), JSON.stringify({ name: 'docketship', version }))
  put(path.join(modules, 'docketship', 'dist', 'cli.js'), `// docketship ${version}\n`)
  put(path.join(modules, 'docketship', 'skills', 'docketship', 'SKILL.md'), 'skill')
  for (const hook of ['goal-stop-cap', 'gh-app-write', 'ask-gate']) put(path.join(modules, 'docketship', 'hooks', `${hook}.sh`), '#!/bin/sh\n')
  put(path.join(modules, 'zod', 'package.json'), JSON.stringify({ name: 'zod', version: '3.0.0' }))
  put(path.join(modules, 'zod', 'index.js'), 'module.exports = {}\n')
  fs.mkdirSync(path.join(modules, '.bin'), { recursive: true })
  fs.symlinkSync('../docketship/dist/cli.js', path.join(modules, '.bin', 'docketship'))
  return path.join(modules, 'docketship', 'dist', 'cli.js')
}

interface Machine {
  home: string
  root: string
  env: Record<string, string>
  config: { present: boolean }
}

function machine(): Machine {
  const home = path.join(tmpDir('setup-fixed-'), 'home with space')
  fs.mkdirSync(home, { recursive: true })
  return { home, root: path.join(home, '.local', 'share', 'docketship'), env: {}, config: { present: false } }
}

const unitPath = (m: Machine, name: 'hub' | 'agent'): string => path.join(m.home, '.config', 'systemd', 'user', `docketship-${name}.service`)

interface Run {
  code: number
  events: string[]
  out: string
  err: string
  skillRoots: string[]
}

/** One `setupMachine` run on `m` from `cliPath`; the service files land on disk under `m.home`, and the store records each copy and removal. */
async function setup(m: Machine, cliPath: string, opts: { store?: FixedInstallStore; args?: string[]; skillsExit?: number; skillsAnswer?: boolean; agentFails?: boolean } = {}): Promise<Run> {
  const events: string[] = []
  const out: string[] = []
  const err: string[] = []
  const skillRoots: string[] = []
  const real = opts.store ?? fixedInstallStore(m.root)
  const store: FixedInstallStore = {
    ...real,
    copy: (from, to) => {
      events.push(`copy ${path.basename(to)}`)
      return real.copy(from, to)
    },
    remove: (target) => {
      events.push(`remove ${path.basename(target)}`)
      real.remove(target)
    },
  }
  const hubPlan = (spec: Parameters<SetupDeps['planHub']>[0]) => planHubService('linux', { nodePath: NODE, cliPath: spec.cliPath, port: spec.port, host: spec.host, pathDirs: spec.pathDirs, home: m.home, uid: 1000 })
  const agentPlan = (spec: Parameters<SetupDeps['planAgent']>[0]) => planAgentService('linux', { nodePath: NODE, cliPath: spec.cliPath, hubUrl: spec.hubUrl, pathDirs: spec.pathDirs, home: m.home, uid: 1000 })
  const fileOf = (plan: ReturnType<typeof hubPlan>) => (plan.ok ? plan.files[0] : undefined)
  const apply = (name: string, plan: ReturnType<typeof hubPlan>): { ok: true; detail: string } => {
    if (plan.ok) {
      for (const file of plan.files) put(file.path, file.content)
      for (const command of plan.commands) events.push(`${name}: ${command.file} ${command.args.join(' ')}`)
    }
    return { ok: true, detail: `enabled ${name}` }
  }
  const deps: SetupDeps = {
    platform: 'linux',
    probe,
    planHub: hubPlan,
    planAgent: agentPlan,
    locate: () => undefined,
    lanAddress: () => '198.51.100.20',
    userName: () => 'u',
    paths: { env: path.join(m.home, '.config', 'docketship', 'env'), config: path.join(m.home, '.config', 'docketship', 'config.json'), hubLog: path.join(m.home, 'hub.stderr.log') },
    generatePassword: () => 'pw',
    portBusy: async () => false,
    hubServicePort: () => undefined,
    answersAsHub: async () => false,
    hubAnswers: async () => true,
    now: () => 0,
    sleep: async () => undefined,
    readText: () => undefined,
    mintApiToken: async () => ({ ok: true, token: 'minted-api-token' }),
    setOwnerPassword: async () => ({ ok: true }),
    confirm: async () => false,
    openUrl: () => {},
    installSkills: async (yes, packageRoot) => {
      skillRoots.push(packageRoot)
      events.push('skills')
      // With `skillsAnswer`, the real installer links into the temp home and gets that answer to its question.
      const answer = opts.skillsAnswer
      if (answer === undefined) return opts.skillsExit ?? 0
      return installSkillsForSetup(yes, realSkillsDeps({ home: m.home, packageRoot, interactive: true, confirm: async () => answer, out: (line) => out.push(line), err: (line) => err.push(line) }))
    },
    repointHooks: (packageRoot) => {
      events.push('repoint-hooks')
      return repointHookLinks(realHooksDeps({ home: m.home, packageRoot, interactive: false, out: (line) => out.push(line), err: (line) => err.push(line) }), packageRoot)
    },
    existingEnv: () => ({ ...m.env }),
    servicesInstalled: () => ({ hub: fs.existsSync(unitPath(m, 'hub')), agent: fs.existsSync(unitPath(m, 'agent')) }),
    hubServiceStale: (spec) => {
      const file = fileOf(hubPlan(spec))
      return file === undefined || !fs.existsSync(file.path) ? [] : hubServiceDrift(fs.readFileSync(file.path, 'utf8'), file.content)
    },
    agentServiceStale: (spec) => {
      const file = fileOf(agentPlan(spec))
      return file !== undefined && fs.existsSync(file.path) && agentServiceDrift(fs.readFileSync(file.path, 'utf8'), file.content).length > 0
    },
    configPresent: () => m.config.present,
    githubAppConfigured: () => true,
    hubOnlyMarked: () => false,
    markHubOnly: () => undefined,
    writeMachineConfig: () => {
      m.config.present = true
    },
    generateHubToken: () => 'hub-token',
    stateStoreUrl: () => 'sqlite:/state.sqlite',
    mintT3Token: async () => ({ ok: true, token: 't3', sessionId: 's' }),
    writeEnv: (entries) => {
      events.push('write-env')
      Object.assign(m.env, entries)
    },
    installHub: async (spec) => {
      events.push('install-hub')
      // The copy is complete before the first service file names it.
      events.push(`hub cli exists: ${fs.existsSync(spec.cliPath)}`)
      return apply('hub', hubPlan(spec))
    },
    installAgent: async (spec) => {
      events.push('install-agent')
      const applied = apply('agent', agentPlan(spec))
      // The unit is on disk and its restart failed, as `applyServicePlan` leaves it.
      return opts.agentFails === true ? { ok: false, message: 'systemctl restart failed' } : applied
    },
    fixedInstall: store,
    cliPath,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  }
  const code = await setupMachine(opts.args ?? ['--yes'], deps)
  return { code, events, out: out.join('\n'), err: err.join('\n'), skillRoots }
}

const unitOf = (m: Machine, name: 'hub' | 'agent'): string => fs.readFileSync(unitPath(m, name), 'utf8')
const fixedCli = (m: Machine, version: string): string => path.join(m.root, version, 'node_modules', 'docketship', 'dist', 'cli.js')
const keptLines = (r: Run): string[] => r.out.split('\n').filter((line) => line.includes('until the next setup'))
const hookLink = (m: Machine, name = 'goal-stop-cap'): string => path.join(m.home, '.claude', 'hooks', `${name}.sh`)
const hooksManifest = (m: Machine): string => path.join(m.home, '.local', 'state', 'docketship', 'hooks-install.json')

/** `docketship hooks install --yes` run from the fixed copy of `version`, as a user runs it after setup. */
async function installHooks(m: Machine, version: string): Promise<void> {
  const packageRoot = path.join(m.root, version, 'node_modules', 'docketship')
  const code = await hooksMain(['install', '--yes'], realHooksDeps({ home: m.home, packageRoot, interactive: false, out: () => undefined, err: () => undefined }))
  expect(code).toBe(0)
}
const skillLink = (m: Machine): string => path.join(m.home, '.claude', 'skills', 'docketship')

describe('setup from the npx cache (#5178)', () => {
  it('copies the package and its dependencies to ~/.local/share/docketship/<version> before any service file, and the units and skill links name that folder', async () => {
    const m = machine()
    const r = await setup(m, npxFolder(m.home, 'abc', '1.0.0'))
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(fs.existsSync(fixedCli(m, '1.0.0'))).toBe(true)
    expect(fs.readFileSync(path.join(m.root, '1.0.0', 'node_modules', 'zod', 'index.js'), 'utf8')).toBe('module.exports = {}\n')
    expect(fs.readlinkSync(path.join(m.root, '1.0.0', 'node_modules', '.bin', 'docketship'))).toBe('../docketship/dist/cli.js')
    expect(r.events.indexOf('copy 1.0.0')).toBeGreaterThanOrEqual(0)
    expect(r.events.indexOf('copy 1.0.0')).toBeLessThan(r.events.indexOf('install-hub'))
    expect(r.events.indexOf('copy 1.0.0')).toBeLessThan(r.events.indexOf('write-env'))
    expect(r.events).toContain('hub cli exists: true')
    for (const name of ['hub', 'agent'] as const) {
      expect(unitOf(m, name)).toContain(`"${fixedCli(m, '1.0.0')}"`)
      expect(unitOf(m, name)).not.toContain('/_npx/')
    }
    expect(r.skillRoots).toEqual([path.join(m.root, '1.0.0', 'node_modules', 'docketship')])
    expect(r.out).not.toContain("npm's npx cache")
    expect(r.out).toContain(path.join(m.root, '1.0.0'))
  })

  it('a second setup of the same version copies nothing', async () => {
    const m = machine()
    const cli = npxFolder(m.home, 'abc', '1.0.0')
    expect((await setup(m, cli)).code).toBe(0)
    const again = await setup(m, cli)
    expect(again.code).toBe(0)
    expect(again.events.filter((e) => e.startsWith('copy') || e.startsWith('remove'))).toEqual([])
    expect(again.events).not.toContain('install-hub')
    expect(unitOf(m, 'hub')).toContain(fixedCli(m, '1.0.0'))
  })

  it('a newer version installs beside the old one, repoints and restarts both services and the skill links, then removes the old folder', async () => {
    const m = machine()
    expect((await setup(m, npxFolder(m.home, 'abc', '1.0.0'))).code).toBe(0)
    const r = await setup(m, npxFolder(m.home, 'def', '1.1.0'))
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    for (const name of ['hub', 'agent'] as const) {
      expect(unitOf(m, name)).toContain(fixedCli(m, '1.1.0'))
      expect(unitOf(m, name)).not.toContain(path.join(m.root, '1.0.0'))
    }
    expect(r.events).toContain('hub: systemctl --user restart docketship-hub.service')
    expect(r.events).toContain('agent: systemctl --user restart docketship-agent.service')
    expect(r.skillRoots).toEqual([path.join(m.root, '1.1.0', 'node_modules', 'docketship')])
    expect(fs.readdirSync(m.root)).toEqual(['1.1.0'])
    const removed = r.events.indexOf('remove 1.0.0')
    expect(removed).toBeGreaterThan(r.events.indexOf('agent: systemctl --user restart docketship-agent.service'))
    expect(removed).toBeGreaterThan(r.events.indexOf('skills'))
  })

  it('keeps the old folder and says so in one line when the skills install fails; the next setup that installs the skills removes it', async () => {
    const m = machine()
    expect((await setup(m, npxFolder(m.home, 'abc', '1.0.0'))).code).toBe(0)
    const cli = npxFolder(m.home, 'def', '1.1.0')
    const failed = await setup(m, cli, { skillsExit: 1 })
    expect(failed.code).toBe(0)
    expect(fs.readdirSync(m.root)).toEqual(['1.0.0', '1.1.0'])
    expect(failed.events.filter((e) => e.startsWith('remove'))).toEqual([])
    expect(keptLines(failed)).toHaveLength(1)
    expect(keptLines(failed)[0]).toContain(path.join(m.root, '1.0.0'))
    const next = await setup(m, cli)
    expect(next.code).toBe(0)
    expect(next.events.filter((e) => e.startsWith('copy'))).toEqual([])
    expect(next.events).toContain('install-hub')
    expect(next.events).toContain('install-agent')
    expect(next.skillRoots).toEqual([path.join(m.root, '1.1.0', 'node_modules', 'docketship')])
    expect(fs.readdirSync(m.root)).toEqual(['1.1.0'])
    expect(keptLines(next)).toEqual([])
  })

  it('a no to the skills question keeps the old folder, so the skill links still resolve', async () => {
    const m = machine()
    expect((await setup(m, npxFolder(m.home, 'abc', '1.0.0'), { args: [], skillsAnswer: true })).code).toBe(0)
    const r = await setup(m, npxFolder(m.home, 'def', '1.1.0'), { args: [], skillsAnswer: false })
    expect(r.code).toBe(0)
    expect(fs.readlinkSync(skillLink(m))).toContain(path.join(m.root, '1.0.0'))
    expect(fs.existsSync(path.join(skillLink(m), 'SKILL.md'))).toBe(true)
    expect(fs.readdirSync(m.root)).toEqual(['1.0.0', '1.1.0'])
    expect(r.out).toContain('The docketship skills were not installed.')
    expect(keptLines(r)).toHaveLength(1)
  })

  it('keeps the old folder and says so when a service does not install; the next setup reinstalls both services before it removes it', async () => {
    const m = machine()
    expect((await setup(m, npxFolder(m.home, 'abc', '1.0.0'))).code).toBe(0)
    const cli = npxFolder(m.home, 'def', '1.1.0')
    const failed = await setup(m, cli, { agentFails: true })
    expect(failed.code).toBe(1)
    expect(fs.readdirSync(m.root)).toEqual(['1.0.0', '1.1.0'])
    expect(keptLines(failed)).toHaveLength(1)
    const next = await setup(m, cli)
    expect(next.code).toBe(0)
    expect(next.events.indexOf('remove 1.0.0')).toBeGreaterThan(next.events.indexOf('agent: systemctl --user restart docketship-agent.service'))
    expect(fs.readdirSync(m.root)).toEqual(['1.1.0'])
  })

  it('a copy that fails midway exits 1, removes the partial folder and leaves the previous folder, the service files and the env file untouched', async () => {
    const m = machine()
    expect((await setup(m, npxFolder(m.home, 'abc', '1.0.0'))).code).toBe(0)
    const hubBefore = unitOf(m, 'hub')
    const agentBefore = unitOf(m, 'agent')
    const envBefore = { ...m.env }
    let copied = 0
    const full = fixedInstallStore(m.root, (from, to) => {
      fs.cpSync(from, to, {
        recursive: true,
        verbatimSymlinks: true,
        filter: () => {
          copied += 1
          if (copied > 4) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
          return true
        },
      })
    })
    const r = await setup(m, npxFolder(m.home, 'def', '1.1.0'), { store: full })
    expect(r.code).toBe(1)
    expect(copied).toBeGreaterThan(4)
    expect(r.err).toContain('ENOSPC')
    expect(r.err).toContain(path.join(m.root, '1.1.0'))
    expect(fs.readdirSync(m.root)).toEqual(['1.0.0'])
    expect(fs.existsSync(fixedCli(m, '1.0.0'))).toBe(true)
    expect(unitOf(m, 'hub')).toBe(hubBefore)
    expect(unitOf(m, 'agent')).toBe(agentBefore)
    expect(m.env).toEqual(envBefore)
    expect(r.events.filter((e) => e.startsWith('install') || e === 'write-env' || e === 'skills' || e.startsWith('remove'))).toEqual([])
  })

  it('--dry-run names the copy and the fixed folder in the service command, and writes nothing', async () => {
    const m = machine()
    const cli = npxFolder(m.home, 'abc', '1.0.0')
    const r = await setup(m, cli, { args: ['--dry-run'] })
    expect(r.code).toBe(0)
    expect(r.out).toContain(`copy ${path.join(m.home, '.npm', '_npx', 'abc', 'node_modules')} to ${path.join(m.root, '1.0.0', 'node_modules')}`)
    expect(r.out).toContain(fixedCli(m, '1.0.0'))
    expect(fs.existsSync(m.root)).toBe(false)
    expect(r.events).toEqual([])
  })

  it('a global npm install keeps running from its own path and copies nothing', async () => {
    const m = machine()
    const global = path.join(m.home, 'prefix', 'lib', 'node_modules', 'docketship', 'dist', 'cli.js')
    put(global, '// global\n')
    const r = await setup(m, global)
    expect(r.code).toBe(0)
    expect(unitOf(m, 'hub')).toContain(`"${global}"`)
    expect(r.skillRoots).toEqual([path.join(m.home, 'prefix', 'lib', 'node_modules', 'docketship')])
    expect(fs.existsSync(m.root)).toBe(false)
  })

  it('an upgrade repoints every recorded hook link to the new folder before it removes the old one, and `hooks uninstall` still removes them', async () => {
    const m = machine()
    expect((await setup(m, npxFolder(m.home, 'abc', '1.0.0'))).code).toBe(0)
    await installHooks(m, '1.0.0')
    expect(fs.readlinkSync(hookLink(m))).toBe(path.join(m.root, '1.0.0', 'node_modules', 'docketship', 'hooks', 'goal-stop-cap.sh'))
    const r = await setup(m, npxFolder(m.home, 'def', '1.1.0'))
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(fs.readdirSync(m.root)).toEqual(['1.1.0'])
    const recorded = (JSON.parse(fs.readFileSync(hooksManifest(m), 'utf8')) as { links: Array<{ path: string; target: string }> }).links
    expect(recorded.map((link) => link.path).sort()).toEqual([hookLink(m, 'gh-app-write'), hookLink(m)])
    for (const link of recorded) {
      expect(link.target).toBe(path.join(m.root, '1.1.0', 'node_modules', 'docketship', 'hooks', path.basename(link.path)))
      expect(fs.readlinkSync(link.path)).toBe(link.target)
      expect(fs.existsSync(link.path)).toBe(true)
    }
    expect(r.events.indexOf('repoint-hooks')).toBeLessThan(r.events.indexOf('remove 1.0.0'))
    const out: string[] = []
    const code = await hooksMain(['uninstall', '--yes'], realHooksDeps({ home: m.home, packageRoot: m.root, interactive: false, out: (line) => out.push(line), err: (line) => out.push(line) }))
    expect(code).toBe(0)
    expect(fs.existsSync(hookLink(m))).toBe(false)
    expect(fs.existsSync(hookLink(m, 'gh-app-write'))).toBe(false)
  })

  it('keeps the old folder and says so when the new package cannot hold a recorded hook link', async () => {
    const m = machine()
    expect((await setup(m, npxFolder(m.home, 'abc', '1.0.0'))).code).toBe(0)
    await installHooks(m, '1.0.0')
    const cli = npxFolder(m.home, 'def', '1.1.0')
    fs.rmSync(path.join(m.home, '.npm', '_npx', 'def', 'node_modules', 'docketship', 'hooks', 'goal-stop-cap.sh'))
    const r = await setup(m, cli)
    expect(r.code).toBe(0)
    expect(fs.readdirSync(m.root)).toEqual(['1.0.0', '1.1.0'])
    expect(fs.readlinkSync(hookLink(m))).toContain(path.join(m.root, '1.0.0'))
    expect(fs.existsSync(hookLink(m))).toBe(true)
    expect(keptLines(r)).toHaveLength(1)
    expect(r.out).toContain('hook links')
  })

  it('a machine with no hooks manifest changes no hook link and still removes the old folder', async () => {
    const m = machine()
    expect((await setup(m, npxFolder(m.home, 'abc', '1.0.0'))).code).toBe(0)
    const r = await setup(m, npxFolder(m.home, 'def', '1.1.0'))
    expect(r.code).toBe(0)
    expect(fs.existsSync(path.join(m.home, '.claude', 'hooks'))).toBe(false)
    expect(fs.readdirSync(m.root)).toEqual(['1.1.0'])
  })
})
