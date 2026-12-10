// docketship#3305: `docketship update` installs the newest `alpha` from npm and restarts the hub and agent services. Every outside effect is injected.
import { describe, expect, it } from 'vitest'
import { COMMANDS } from '../../src/cli/commands.js'
import { AGENT_NODE_FLAGS, renderLaunchdPlist as renderAgentPlist, renderSystemdUnit as renderAgentUnit } from '../../src/onboard/agent-service.js'
import { HUB_NODE_FLAGS, renderLaunchdPlist as renderHubPlist, renderSystemdUnit as renderHubUnit } from '../../src/onboard/hub-service.js'
import { updateMachine, type UpdateDeps } from '../../src/onboard/update.js'

interface Rig {
  deps: UpdateDeps
  /** Every program run and file write, in order. */
  events: string[]
  /** The service files on this fake machine, by path. */
  files: Map<string, string>
  ran: string[]
  out: string[]
  err: string[]
}

/** The command the old process runs once npm has installed the new version (docketship#4051). */
const CHILD = 'docketship update --refresh-services'

/**
 * `child` is what the newly installed binary does when the old process runs it: 'real' runs the refresh with these same deps (the new binary's constants are the ones in this test process), 'none' does nothing.
 * Its output comes back as the run result's stdout, the way `runProgram` captures it.
 */
function rig(over: Partial<UpdateDeps> = {}, failing: string[] = [], child: 'real' | 'none' = 'real'): Rig {
  const ran: string[] = []
  const events: string[] = []
  const files = new Map<string, string>()
  const out: string[] = []
  const err: string[] = []
  const deps: UpdateDeps = {
    platform: 'darwin',
    uid: 501,
    home: HOME,
    readFile: (path) => files.get(path),
    writeFile: (path, content) => {
      events.push(`write ${path}`)
      files.set(path, content)
      return { ok: true }
    },
    run: async (file, args) => {
      const line = `${file} ${args.join(' ')}`
      ran.push(line)
      events.push(line)
      if (failing.includes(line)) return { ok: false, message: `${line} exited 1` }
      if (line === CHILD && child === 'real') {
        const childOut: string[] = []
        const childErr: string[] = []
        const code = await updateMachine(['--refresh-services'], { ...deps, out: (l) => childOut.push(l), err: (l) => childErr.push(l) })
        const stdout = childOut.join('\n')
        return code === 0 ? { ok: true, stdout } : { ok: false, message: childErr.join('\n'), stdout }
      }
      return { ok: true }
    },
    servicesInstalled: () => ({ hub: true, agent: true }),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...over,
  }
  return { deps, events, files, ran, out, err }
}

const INSTALL = 'npm install -g docketship@latest'
const HOME = '/Users/dev'
const NODE = '/usr/local/bin/node'
const CLI = '/opt/docketship/dist/cli.js'
const PLIST_DIR = `${HOME}/Library/LaunchAgents`
const UNIT_DIR = `${HOME}/.config/systemd/user`
const AGENT_PLIST = `${PLIST_DIR}/com.docketship.docketship-agent.plist`
const HUB_PLIST = `${PLIST_DIR}/com.docketship.docketship-hub.plist`
const AGENT_UNIT = `${UNIT_DIR}/docketship-agent.service`
const HUB_UNIT = `${UNIT_DIR}/docketship-hub.service`
const agentIn = { nodePath: NODE, cliPath: CLI, hubUrl: 'https://hub.example:7788', home: HOME, uid: 501 }
const hubIn = { nodePath: NODE, cliPath: CLI, port: 7788, home: HOME, uid: 501 }

/** A service file as a machine that joined before #4034 has it: the node flags removed (plist lines and unit words). */
const withoutFlags = (content: string, flags: readonly string[]): string => flags.reduce((text, flag) => text.replace(`\t\t<string>${flag}</string>\n`, '').replace(` "${flag}"`, ''), content)

describe('updateMachine', () => {
  it('installs docketship@latest, then restarts the hub and agent launchd jobs on macOS', async () => {
    const r = rig()
    expect(await updateMachine([], r.deps)).toBe(0)
    expect(r.ran).toEqual([INSTALL, CHILD, 'launchctl kickstart -k gui/501/com.docketship.docketship-hub', 'launchctl kickstart -k gui/501/com.docketship.docketship-agent'])
  })

  it('restarts the user units on Linux', async () => {
    const r = rig({ platform: 'linux' })
    expect(await updateMachine([], r.deps)).toBe(0)
    expect(r.ran).toEqual([INSTALL, CHILD, 'systemctl --user restart docketship-hub.service', 'systemctl --user restart docketship-agent.service'])
  })

  it('restarts nothing when npm fails, exits 1 and names the npm error', async () => {
    const r = rig({}, [INSTALL])
    expect(await updateMachine([], r.deps)).toBe(1)
    expect(r.ran).toEqual([INSTALL])
    expect(r.err.join('\n')).toContain(`${INSTALL} exited 1`)
  })

  it('restarts only the services this machine has (an agent-only machine from join)', async () => {
    const r = rig({ servicesInstalled: () => ({ hub: false, agent: true }) })
    expect(await updateMachine([], r.deps)).toBe(0)
    expect(r.ran).toEqual([INSTALL, CHILD, 'launchctl kickstart -k gui/501/com.docketship.docketship-agent'])
  })

  it('names the failing restart and still tries the other service', async () => {
    const r = rig({}, ['launchctl kickstart -k gui/501/com.docketship.docketship-hub'])
    expect(await updateMachine([], r.deps)).toBe(1)
    expect(r.ran).toHaveLength(4)
    expect(r.err.join('\n')).toContain('docketship-hub')
  })

  it('--dry-run prints the commands and runs none', async () => {
    const r = rig()
    expect(await updateMachine(['--dry-run'], r.deps)).toBe(0)
    expect(r.ran).toEqual([])
    const text = r.out.join('\n')
    expect(text).toContain(INSTALL)
    expect(text).toContain(CHILD)
  })

  it('rejects an unknown argument before any effect', async () => {
    const r = rig()
    expect(await updateMachine(['--now'], r.deps)).toBe(2)
    expect(r.ran).toEqual([])
  })

  it('refuses Windows before any effect', async () => {
    const r = rig({ platform: 'win32' })
    expect(await updateMachine([], r.deps)).toBe(1)
    expect(r.ran).toEqual([])
  })

  it('is registered as the update command', () => {
    expect(COMMANDS.map((c) => c.name)).toContain('update')
  })
})

describe('updateMachine service files (#4036)', () => {
  const kickstartAgent = 'launchctl kickstart -k gui/501/com.docketship.docketship-agent'
  const kickstartHub = 'launchctl kickstart -k gui/501/com.docketship.docketship-hub'

  it('rewrites an agent plist with no node flags, then reloads the job instead of kickstarting it', async () => {
    const r = rig({ servicesInstalled: () => ({ hub: false, agent: true }) })
    r.files.set(AGENT_PLIST, withoutFlags(renderAgentPlist(agentIn), AGENT_NODE_FLAGS))
    expect(await updateMachine([], r.deps)).toBe(0)
    expect(r.files.get(AGENT_PLIST)).toBe(renderAgentPlist(agentIn))
    for (const flag of AGENT_NODE_FLAGS) expect(r.files.get(AGENT_PLIST)).toContain(`<string>${flag}</string>`)
    expect(r.events).toEqual([INSTALL, CHILD, `write ${AGENT_PLIST}`, `launchctl bootout gui/501 ${AGENT_PLIST}`, `launchctl bootstrap gui/501 ${AGENT_PLIST}`])
  })

  it('rewrites a hub plist whose heap flag has an older value, keeping its port and paths', async () => {
    const r = rig({ servicesInstalled: () => ({ hub: true, agent: false }) })
    r.files.set(HUB_PLIST, renderHubPlist({ ...hubIn, port: 9100 }).replace(HUB_NODE_FLAGS[0], '--max-old-space-size=256'))
    expect(await updateMachine([], r.deps)).toBe(0)
    expect(r.files.get(HUB_PLIST)).toBe(renderHubPlist({ ...hubIn, port: 9100 }))
    expect(r.ran).toEqual([INSTALL, CHILD, `launchctl bootout gui/501 ${HUB_PLIST}`, `launchctl bootstrap gui/501 ${HUB_PLIST}`])
  })

  it('rewrites a Linux unit, then reloads systemd and restarts the unit', async () => {
    const r = rig({ platform: 'linux' })
    r.files.set(AGENT_UNIT, withoutFlags(renderAgentUnit(agentIn), AGENT_NODE_FLAGS))
    r.files.set(HUB_UNIT, withoutFlags(renderHubUnit(hubIn), HUB_NODE_FLAGS))
    expect(await updateMachine([], r.deps)).toBe(0)
    expect(r.files.get(AGENT_UNIT)).toBe(renderAgentUnit(agentIn))
    expect(r.files.get(HUB_UNIT)).toBe(renderHubUnit(hubIn))
    expect(r.events).toEqual([
      INSTALL,
      CHILD,
      `write ${HUB_UNIT}`,
      'systemctl --user daemon-reload',
      'systemctl --user restart docketship-hub.service',
      `write ${AGENT_UNIT}`,
      'systemctl --user daemon-reload',
      'systemctl --user restart docketship-agent.service',
    ])
  })

  it('leaves a current file alone and restarts it with kickstart', async () => {
    const r = rig()
    r.files.set(AGENT_PLIST, renderAgentPlist(agentIn))
    r.files.set(HUB_PLIST, renderHubPlist(hubIn))
    expect(await updateMachine([], r.deps)).toBe(0)
    expect(r.events).toEqual([INSTALL, CHILD, kickstartHub, kickstartAgent])
  })

  it('rewrites only the stale one of two files', async () => {
    const r = rig()
    r.files.set(AGENT_PLIST, withoutFlags(renderAgentPlist(agentIn), AGENT_NODE_FLAGS))
    r.files.set(HUB_PLIST, renderHubPlist(hubIn))
    expect(await updateMachine([], r.deps)).toBe(0)
    expect(r.events).toEqual([INSTALL, CHILD, kickstartHub, `write ${AGENT_PLIST}`, `launchctl bootout gui/501 ${AGENT_PLIST}`, `launchctl bootstrap gui/501 ${AGENT_PLIST}`])
  })

  it('--dry-run lists the rewrite, prints the counts, and writes and runs nothing', async () => {
    const r = rig({ servicesInstalled: () => ({ hub: true, agent: true }) })
    const stale = withoutFlags(renderAgentPlist(agentIn), AGENT_NODE_FLAGS)
    r.files.set(AGENT_PLIST, stale)
    r.files.set(HUB_PLIST, renderHubPlist(hubIn))
    expect(await updateMachine(['--refresh-services', '--dry-run'], r.deps)).toBe(0)
    expect(r.events).toEqual([])
    expect(r.files.get(AGENT_PLIST)).toBe(stale)
    const text = r.out.join('\n')
    expect(text).toContain(`rewrite ${AGENT_PLIST}`)
    expect(text).not.toContain(`rewrite ${HUB_PLIST}`)
    expect(text).toContain('Service files: 1 would change, 0 would remain stale.')
  })

  it('--dry-run prints zero counts when every file is current', async () => {
    const r = rig()
    r.files.set(AGENT_PLIST, renderAgentPlist(agentIn))
    r.files.set(HUB_PLIST, renderHubPlist(hubIn))
    expect(await updateMachine(['--refresh-services', '--dry-run'], r.deps)).toBe(0)
    expect(r.out.join('\n')).toContain('Service files: 0 would change, 0 would remain stale.')
  })

  it('counts a file whose arguments it cannot read as stale, leaves it, and still restarts the service', async () => {
    const r = rig({ servicesInstalled: () => ({ hub: false, agent: true }) })
    r.files.set(AGENT_PLIST, '<plist>hand written</plist>')
    expect(await updateMachine(['--refresh-services', '--dry-run'], r.deps)).toBe(0)
    expect(r.out.join('\n')).toContain('Service files: 0 would change, 1 would remain stale.')
    const live = rig({ servicesInstalled: () => ({ hub: false, agent: true }) })
    live.files.set(AGENT_PLIST, '<plist>hand written</plist>')
    expect(await updateMachine([], live.deps)).toBe(0)
    expect(live.files.get(AGENT_PLIST)).toBe('<plist>hand written</plist>')
    expect(live.ran).toEqual([INSTALL, CHILD, kickstartAgent])
    expect(live.out.join('\n')).toContain('1 remain stale')
  })

  it('names a failed write, keeps the old file, restarts the service from it and exits 1', async () => {
    const r = rig({ servicesInstalled: () => ({ hub: false, agent: true }), writeFile: () => ({ ok: false, message: 'EACCES' }) })
    const stale = withoutFlags(renderAgentPlist(agentIn), AGENT_NODE_FLAGS)
    r.files.set(AGENT_PLIST, stale)
    expect(await updateMachine([], r.deps)).toBe(1)
    expect(r.files.get(AGENT_PLIST)).toBe(stale)
    expect(r.err.join('\n')).toContain(`${AGENT_PLIST}`)
    expect(r.err.join('\n')).toContain('EACCES')
    expect(r.ran).toEqual([INSTALL, CHILD, kickstartAgent])
  })

  it('keeps a node path with &, % and a space when it rewrites a plist or a unit', async () => {
    const odd = { ...agentIn, nodePath: '/opt/a & b/100%/node', hubUrl: 'https://hub.example/?a=1&b=2' }
    const mac = rig({ servicesInstalled: () => ({ hub: false, agent: true }) })
    mac.files.set(AGENT_PLIST, withoutFlags(renderAgentPlist(odd), AGENT_NODE_FLAGS))
    expect(await updateMachine([], mac.deps)).toBe(0)
    expect(mac.files.get(AGENT_PLIST)).toBe(renderAgentPlist(odd))
    const linux = rig({ platform: 'linux', servicesInstalled: () => ({ hub: false, agent: true }) })
    linux.files.set(AGENT_UNIT, withoutFlags(renderAgentUnit(odd), AGENT_NODE_FLAGS))
    expect(await updateMachine([], linux.deps)).toBe(0)
    expect(linux.files.get(AGENT_UNIT)).toBe(renderAgentUnit(odd))
  })

  // docketship#5177: setup writes `--host 0.0.0.0` and a PATH of the directories where it found node, gh, t3 and claude; a flag rewrite keeps both.
  it('keeps the hub bind address and each unit\'s PATH when it rewrites a Linux unit or a plist', async () => {
    const dirs = ['/home/linuxbrew/.linuxbrew/bin', '/opt/a b/100%/bin']
    const linux = rig({ platform: 'linux' })
    linux.files.set(HUB_UNIT, withoutFlags(renderHubUnit({ ...hubIn, host: '0.0.0.0', pathDirs: dirs }), HUB_NODE_FLAGS))
    linux.files.set(AGENT_UNIT, withoutFlags(renderAgentUnit({ ...agentIn, pathDirs: dirs }), AGENT_NODE_FLAGS))
    expect(await updateMachine([], linux.deps)).toBe(0)
    expect(linux.files.get(HUB_UNIT)).toBe(renderHubUnit({ ...hubIn, host: '0.0.0.0', pathDirs: dirs }))
    expect(linux.files.get(AGENT_UNIT)).toBe(renderAgentUnit({ ...agentIn, pathDirs: dirs }))
    const mac = rig({ servicesInstalled: () => ({ hub: true, agent: false }) })
    mac.files.set(HUB_PLIST, withoutFlags(renderHubPlist({ ...hubIn, pathDirs: dirs }), HUB_NODE_FLAGS))
    expect(await updateMachine([], mac.deps)).toBe(0)
    expect(mac.files.get(HUB_PLIST)).toBe(renderHubPlist({ ...hubIn, pathDirs: dirs }))
  })

  // docketship#5178: setup points the services at its fixed copy under ~/.local/share/docketship; a flag rewrite keeps that path and never names npm's npx cache.
  it('keeps the fixed-install cli path when it rewrites a unit or a plist, and writes no npx cache path', async () => {
    const fixed = `${HOME}/.local/share/docketship/1.2.3/node_modules/docketship/dist/cli.js`
    const linux = rig({ platform: 'linux' })
    linux.files.set(HUB_UNIT, withoutFlags(renderHubUnit({ ...hubIn, cliPath: fixed }), HUB_NODE_FLAGS))
    linux.files.set(AGENT_UNIT, withoutFlags(renderAgentUnit({ ...agentIn, cliPath: fixed }), AGENT_NODE_FLAGS))
    expect(await updateMachine([], linux.deps)).toBe(0)
    expect(linux.files.get(HUB_UNIT)).toBe(renderHubUnit({ ...hubIn, cliPath: fixed }))
    expect(linux.files.get(AGENT_UNIT)).toBe(renderAgentUnit({ ...agentIn, cliPath: fixed }))
    const mac = rig()
    mac.files.set(HUB_PLIST, withoutFlags(renderHubPlist({ ...hubIn, cliPath: fixed }), HUB_NODE_FLAGS))
    mac.files.set(AGENT_PLIST, withoutFlags(renderAgentPlist({ ...agentIn, cliPath: fixed }), AGENT_NODE_FLAGS))
    expect(await updateMachine([], mac.deps)).toBe(0)
    for (const content of [...linux.files.values(), ...mac.files.values()]) {
      expect(content).toContain(fixed)
      expect(content).not.toContain('/_npx/')
    }
  })

  it('rewrites no file when npm fails', async () => {
    const r = rig({ servicesInstalled: () => ({ hub: false, agent: true }) }, [INSTALL])
    const stale = withoutFlags(renderAgentPlist(agentIn), AGENT_NODE_FLAGS)
    r.files.set(AGENT_PLIST, stale)
    expect(await updateMachine([], r.deps)).toBe(1)
    expect(r.files.get(AGENT_PLIST)).toBe(stale)
  })
})

describe('updateMachine hands the service-file rewrite to the new binary (#4051)', () => {
  const staleAgent = (): string => withoutFlags(renderAgentPlist(agentIn), AGENT_NODE_FLAGS)
  const agentOnly = { servicesInstalled: () => ({ hub: false, agent: true }) }

  it('runs docketship update --refresh-services after npm and writes, reloads or restarts nothing itself', async () => {
    const r = rig(agentOnly, [], 'none')
    r.files.set(AGENT_PLIST, staleAgent())
    expect(await updateMachine([], r.deps)).toBe(0)
    expect(r.events).toEqual([INSTALL, CHILD])
    expect(r.files.get(AGENT_PLIST)).toBe(staleAgent())
  })

  it('has the rewrite and the reload come from the child, after its command line', async () => {
    const r = rig(agentOnly)
    r.files.set(AGENT_PLIST, staleAgent())
    expect(await updateMachine([], r.deps)).toBe(0)
    expect(r.events).toEqual([INSTALL, CHILD, `write ${AGENT_PLIST}`, `launchctl bootout gui/501 ${AGENT_PLIST}`, `launchctl bootstrap gui/501 ${AGENT_PLIST}`])
  })

  it('prints what the child printed', async () => {
    const r = rig(agentOnly)
    r.files.set(AGENT_PLIST, staleAgent())
    expect(await updateMachine([], r.deps)).toBe(0)
    expect(r.out.join('\n')).toContain('Installed the newest docketship alpha.')
    expect(r.out.join('\n')).toContain('Restarted: agent.')
    expect(r.out.join('\n')).toContain('Service files: rewrote 1, 0 remain stale.')
  })

  it('exits 1, names the child command and keeps the old file when the child cannot run, with no fallback to this process', async () => {
    const r = rig(agentOnly, [CHILD])
    r.files.set(AGENT_PLIST, staleAgent())
    expect(await updateMachine([], r.deps)).toBe(1)
    expect(r.events).toEqual([INSTALL, CHILD])
    expect(r.files.get(AGENT_PLIST)).toBe(staleAgent())
    expect(r.err.join('\n')).toContain(`${CHILD} exited 1`)
  })

  it('--refresh-services alone installs nothing and rewrites the stale file', async () => {
    const r = rig(agentOnly)
    r.files.set(AGENT_PLIST, staleAgent())
    expect(await updateMachine(['--refresh-services'], r.deps)).toBe(0)
    expect(r.ran).not.toContain(INSTALL)
    expect(r.files.get(AGENT_PLIST)).toBe(renderAgentPlist(agentIn))
  })

  it('rejects --refresh-services with another argument before any effect', async () => {
    const r = rig()
    expect(await updateMachine(['--refresh-services', '--now'], r.deps)).toBe(2)
    expect(r.events).toEqual([])
  })

  it('--dry-run lists the child command and runs nothing', async () => {
    const r = rig()
    expect(await updateMachine(['--dry-run'], r.deps)).toBe(0)
    expect(r.events).toEqual([])
    expect(r.out.join('\n')).toContain(CHILD)
  })
})
