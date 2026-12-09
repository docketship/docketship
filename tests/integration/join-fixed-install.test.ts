// docketship#5178: `npx docketship join` installs the same fixed copy setup does (`~/.local/share/docketship/<version>`) before it writes the agent service, so the service never runs
// out of npm's npx cache. Runs `joinMachine` against a temp home (its path holds a space) with the real copy store and the real service planner; no systemctl, launchctl, npm, hub or T3 runs.
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fixedInstallStore } from '../../src/adapters/fixed-install-live.js'
import { realSkillsDeps } from '../../src/adapters/skills-install-live.js'
import { planAgentService, type AgentServicePlan } from '../../src/onboard/agent-service.js'
import { encodePairingCode } from '../../src/core/pairing-code.js'
import type { FixedInstallStore } from '../../src/onboard/fixed-install.js'
import { installSkillsForSetup } from '../../src/skills/install.js'
import { CLAUDE_MD_START } from '../../src/skills/claude-instructions.js'
import { joinMachine, type JoinDeps } from '../../src/onboard/join.js'
import { tmpDir } from '../helpers/tmp.js'

const HUB = 'https://hub.example.com'
const CODE = encodePairingCode(HUB, 'secret1')

afterEach(() => {
  vi.unstubAllEnvs()
  vi.doUnmock('../../src/adapters/service-install.js')
  vi.resetModules()
})

const put = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

/** An npx cache folder holding docketship `version` and one runtime dependency, as `npx docketship` leaves it; answers the cli.js path. */
function npxFolder(home: string, hash: string, version: string): string {
  const modules = path.join(home, '.npm', '_npx', hash, 'node_modules')
  put(path.join(modules, 'docketship', 'package.json'), JSON.stringify({ name: 'docketship', version }))
  put(path.join(modules, 'docketship', 'dist', 'cli.js'), `// docketship ${version}\n`)
  put(path.join(modules, 'docketship', 'skills', 'docketship', 'SKILL.md'), 'skill')
  put(path.join(modules, 'zod', 'index.js'), 'module.exports = {}\n')
  return path.join(modules, 'docketship', 'dist', 'cli.js')
}

interface Machine {
  home: string
  root: string
  unit: string
}

function machine(): Machine {
  const home = path.join(tmpDir('join-fixed-'), 'home with space')
  fs.mkdirSync(home, { recursive: true })
  return { home, root: path.join(home, '.local', 'share', 'docketship'), unit: path.join(home, '.config', 'systemd', 'user', 'docketship-agent.service') }
}

interface Run {
  code: number
  events: string[]
  out: string
  err: string
}

/** One `joinMachine` run on `m` from `cliPath`; the agent unit lands on disk under `m.home`. */
async function join(m: Machine, cliPath: string, store: FixedInstallStore = fixedInstallStore(m.root)): Promise<Run> {
  const events: string[] = []
  const out: string[] = []
  const err: string[] = []
  const deps: JoinDeps = {
    platform: 'linux',
    existingEnv: () => ({}),
    mintT3Token: async () => {
      events.push('mint')
      return { ok: true, token: 't3', sessionId: 's' }
    },
    revokeT3Session: async () => ({ ok: true }),
    machineName: () => 'mac-mini',
    redeem: async () => {
      events.push('redeem')
      return { ok: true, apiToken: 'api-token' }
    },
    writeEnv: () => {
      events.push('write-env')
    },
    writeConfig: () => ({ path: path.join(m.home, '.config', 'docketship', 'config.json'), written: false }),
    installAgent: async (hubUrl, serviceCli) => {
      events.push('install-agent')
      // The copy is complete before the service file names it.
      events.push(`agent cli exists: ${fs.existsSync(serviceCli)}`)
      const plan = planAgentService('linux', { nodePath: '/usr/bin/node', cliPath: serviceCli, hubUrl, home: m.home, uid: 1000 })
      if (!plan.ok) return plan
      for (const file of plan.files) put(file.path, file.content)
      return { ok: true, detail: 'enabled docketship-agent.service' }
    },
    fixedInstall: {
      ...store,
      copy: (from, to) => {
        events.push(`copy ${path.basename(to)}`)
        return store.copy(from, to)
      },
    },
    cliPath,
    // The real skills step against the temp home: links `skills/docketship` of the package the service runs and writes the CLAUDE.md block.
    installSkills: (yes, packageRoot) => installSkillsForSetup(yes, realSkillsDeps({ home: m.home, packageRoot, out: (line) => out.push(line), err: (line) => err.push(line), interactive: false })),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  }
  const code = await joinMachine(CODE, deps)
  return { code, events, out: out.join('\n'), err: err.join('\n') }
}

const fixedCli = (m: Machine, version: string): string => path.join(m.root, version, 'node_modules', 'docketship', 'dist', 'cli.js')

describe('join from the npx cache (#5178)', () => {
  it('copies the package before it spends the code or writes anything, and the agent unit names the fixed folder', async () => {
    const m = machine()
    const r = await join(m, npxFolder(m.home, 'abc', '1.0.0'))
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.events).toEqual(['copy 1.0.0', 'mint', 'redeem', 'write-env', 'install-agent', 'agent cli exists: true'])
    expect(fs.readFileSync(path.join(m.root, '1.0.0', 'node_modules', 'zod', 'index.js'), 'utf8')).toBe('module.exports = {}\n')
    const unit = fs.readFileSync(m.unit, 'utf8')
    expect(unit).toContain(`"${fixedCli(m, '1.0.0')}"`)
    expect(unit).not.toContain('/_npx/')
    expect(r.out).toContain(path.join(m.root, '1.0.0'))
    expect(r.out).not.toContain("npm's npx cache")
  })

  it('links the docketship skill from the fixed copy and writes the CLAUDE.md block, and a second join changes neither', async () => {
    const m = machine()
    const cli = npxFolder(m.home, 'abc', '1.0.0')
    const r = await join(m, cli)
    expect(r.code).toBe(0)
    const link = path.join(m.home, '.claude', 'skills', 'docketship')
    expect(fs.readlinkSync(link)).toBe(path.join(m.root, '1.0.0', 'node_modules', 'docketship', 'skills', 'docketship'))
    const md = fs.readFileSync(path.join(m.home, '.claude', 'CLAUDE.md'), 'utf8')
    expect(md).toContain(CLAUDE_MD_START)
    const again = await join(m, cli)
    expect(again.code).toBe(0)
    expect(again.out).toContain('Nothing changed.')
    expect(fs.readFileSync(path.join(m.home, '.claude', 'CLAUDE.md'), 'utf8')).toBe(md)
  })

  it('reuses a complete copy of the same version', async () => {
    const m = machine()
    const cli = npxFolder(m.home, 'abc', '1.0.0')
    expect((await join(m, cli)).code).toBe(0)
    const again = await join(m, cli)
    expect(again.code).toBe(0)
    expect(again.events).not.toContain('copy 1.0.0')
    expect(fs.readFileSync(m.unit, 'utf8')).toContain(fixedCli(m, '1.0.0'))
  })

  it('a copy that fails midway exits 1, removes the partial folder, writes nothing and leaves the code unused', async () => {
    const m = machine()
    expect((await join(m, npxFolder(m.home, 'abc', '1.0.0'))).code).toBe(0)
    const unitBefore = fs.readFileSync(m.unit, 'utf8')
    let copied = 0
    const full = fixedInstallStore(m.root, (from, to) => {
      fs.cpSync(from, to, {
        recursive: true,
        filter: () => {
          copied += 1
          if (copied > 3) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
          return true
        },
      })
    })
    const r = await join(m, npxFolder(m.home, 'def', '1.1.0'), full)
    expect(r.code).toBe(1)
    expect(copied).toBeGreaterThan(3)
    expect(r.err).toContain('ENOSPC')
    expect(r.err).toContain(path.join(m.root, '1.1.0'))
    expect(r.err).toContain('pairing code is still unused')
    expect(r.events).toEqual(['copy 1.1.0'])
    expect(fs.readdirSync(m.root)).toEqual(['1.0.0'])
    expect(fs.readFileSync(m.unit, 'utf8')).toBe(unitBefore)
  })

  it('stops before anything when the npx package names no version', async () => {
    const m = machine()
    const cli = npxFolder(m.home, 'abc', '1.0.0')
    fs.rmSync(path.join(path.dirname(path.dirname(cli)), 'package.json'))
    const r = await join(m, cli)
    expect(r.code).toBe(1)
    expect(r.events).toEqual([])
    expect(r.err).toContain(path.join(path.dirname(path.dirname(cli)), 'package.json'))
    expect(fs.existsSync(m.root)).toBe(false)
  })

  it('a global npm install keeps running from its own path and copies nothing', async () => {
    const m = machine()
    const global = path.join(m.home, 'prefix', 'lib', 'node_modules', 'docketship', 'dist', 'cli.js')
    put(global, '// global\n')
    const r = await join(m, global)
    expect(r.code).toBe(0)
    expect(fs.readFileSync(m.unit, 'utf8')).toContain(`"${global}"`)
    expect(fs.existsSync(m.root)).toBe(false)
  })

  it('the real adapters install under HOME and write the agent service for the cli.js join passes', async () => {
    const m = machine()
    const written: string[] = []
    vi.stubEnv('HOME', m.home)
    vi.resetModules()
    // The real install runs launchctl or systemctl against this machine; the mock records the plan instead.
    vi.doMock('../../src/adapters/service-install.js', () => ({
      applyServicePlan: async (plan: Extract<AgentServicePlan, { ok: true }>) => {
        written.push(...plan.files.map((file) => file.content))
        return { ok: true }
      },
    }))
    const { realJoinDeps } = await import('../../src/adapters/join-live.js')
    const deps = realJoinDeps(() => undefined, () => undefined)
    expect(deps.fixedInstall.root).toBe(m.root)
    expect((await deps.installAgent(HUB, fixedCli(m, '1.0.0'))).ok).toBe(true)
    expect(written).toHaveLength(1)
    expect(written[0]).toContain(fixedCli(m, '1.0.0'))
  })
})
