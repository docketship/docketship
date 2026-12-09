// docketship#2345: the real adapters behind `docketship setup`, run against a temp HOME. The two install calls (launchctl, systemctl) are not made: they would load a job into this machine's real service manager.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHubApp } from '../../packages/hub/src/index.ts'
import type { SetupDeps } from '../../src/onboard/setup.js'
import { listenHub } from '../helpers/hub-listen.js'

let home = ''

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'docketship-setup-live-'))
  vi.stubEnv('HOME', home)
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const CLI = '/opt/docketship/dist/cli.js'
const FIXED = '/home/u/.local/share/docketship/1.2.3/node_modules/docketship/dist/cli.js'

async function liveDeps() {
  const { realSetupDeps } = await import('../../src/adapters/setup-live.js')
  return realSetupDeps(() => undefined, () => undefined)
}

describe('realSetupDeps', () => {
  it('starts with no config, no services and an empty env file', async () => {
    const deps = await liveDeps()
    expect(deps.configPresent()).toBe(false)
    expect(deps.servicesInstalled()).toEqual({ hub: false, agent: false })
    expect(deps.existingEnv().DOCKETSHIP_HUB_TOKEN).toBeUndefined()
    // docketship#5178: an npx run installs its copy under this HOME.
    expect(deps.fixedInstall.root).toBe(join(home, '.local', 'share', 'docketship'))
  })

  it('writes an owner-only env file, a config and an empty registry the hub can start from, and a second write keeps them', async () => {
    const deps = await liveDeps()
    deps.writeEnv({ DOCKETSHIP_HUB_TOKEN: deps.generateHubToken(), DOCKETSHIP_STATE_URL: deps.stateStoreUrl() })
    deps.writeMachineConfig()
    const envFile = join(home, '.config', 'docketship', 'env')
    expect(statSync(envFile).mode & 0o777).toBe(0o600)
    expect(readFileSync(envFile, 'utf8')).toMatch(/^DOCKETSHIP_HUB_TOKEN=[0-9a-f]{64}$/m)
    expect(readFileSync(envFile, 'utf8')).toContain(`DOCKETSHIP_STATE_URL=sqlite:${join(home, '.local', 'state', 'docketship', 'hub-state.sqlite')}`)
    expect(deps.configPresent()).toBe(true)
    const config = readFileSync(join(home, '.config', 'docketship', 'config.json'), 'utf8')
    deps.writeMachineConfig()
    expect(readFileSync(join(home, '.config', 'docketship', 'config.json'), 'utf8')).toBe(config)
    expect(deps.existingEnv().DOCKETSHIP_STATE_URL).toContain('hub-state.sqlite')
  })

  it('reports a service installed once its file exists', async () => {
    const deps = await liveDeps()
    const dir = process.platform === 'darwin' ? join(home, 'Library', 'LaunchAgents') : join(home, '.config', 'systemd', 'user')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(dir, { recursive: true })
    const file = process.platform === 'darwin' ? 'com.docketship.docketship-hub.plist' : 'docketship-hub.service'
    writeFileSync(join(dir, file), '')
    expect(deps.servicesInstalled()).toEqual({ hub: true, agent: false })
    expect(existsSync(join(dir, file))).toBe(true)
  })

  it('#3669: hubServiceStale is false with no hub service file, true for a file without --allow-commands, false once the planned file is written', async () => {
    const deps = await liveDeps()
    const spec = { cliPath: CLI, port: 8977, host: undefined, pathDirs: ['/opt/gh/bin'] }
    expect(deps.hubServiceStale(spec)).toEqual([])
    const dir = process.platform === 'darwin' ? join(home, 'Library', 'LaunchAgents') : join(home, '.config', 'systemd', 'user')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, process.platform === 'darwin' ? 'com.docketship.docketship-hub.plist' : 'docketship-hub.service')
    writeFileSync(file, 'hub serve --port 8977')
    expect(deps.hubServiceStale(spec)).toContain('--allow-commands')
    const plan = deps.planHub(spec)
    writeFileSync(file, plan.ok ? (plan.files[0]?.content ?? '') : '')
    expect(deps.hubServiceStale(spec)).toEqual([])
    // docketship#5177: a PATH or bind address that no longer matches the plan is drift too.
    expect(deps.hubServiceStale({ ...spec, pathDirs: ['/elsewhere/bin'] })).toEqual(['PATH'])
    expect(deps.hubServiceStale({ ...spec, host: '0.0.0.0' })).toEqual(['bind address'])
    // docketship#5178: a file that runs another docketship (the npx cache, an older fixed copy) is drift.
    expect(deps.hubServiceStale({ ...spec, cliPath: FIXED })).toEqual(['program path'])
  })

  it('#5177: agentServiceStale is false with no agent file or a file matching the plan, true when its PATH differs', async () => {
    const deps = await liveDeps()
    const spec = { cliPath: CLI, hubUrl: 'http://127.0.0.1:8977', pathDirs: ['/opt/gh/bin'] }
    expect(deps.agentServiceStale(spec)).toBe(false)
    const dir = process.platform === 'darwin' ? join(home, 'Library', 'LaunchAgents') : join(home, '.config', 'systemd', 'user')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(dir, { recursive: true })
    const plan = deps.planAgent(spec)
    const file = plan.ok ? plan.files[0] : undefined
    writeFileSync(file?.path ?? join(dir, 'missing'), file?.content ?? '')
    expect(deps.agentServiceStale(spec)).toBe(false)
    expect(deps.agentServiceStale({ ...spec, pathDirs: ['/elsewhere/bin'] })).toBe(true)
    expect(deps.agentServiceStale({ ...spec, cliPath: FIXED })).toBe(true)
  })

  it('#5177: locate returns the PATH entry a program is found under, and keeps a symlink\'s directory instead of its target\'s', async () => {
    const { mkdirSync, writeFileSync, symlinkSync, chmodSync } = await import('node:fs')
    const { locateOnPath } = await import('../../src/adapters/path-lookup.js')
    const linkDir = join(home, 'links')
    const realDir = join(home, 'real')
    const emptyDir = join(home, 'empty')
    for (const dir of [linkDir, realDir, emptyDir]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(realDir, 'gh'), '#!/bin/sh\n')
    chmodSync(join(realDir, 'gh'), 0o755)
    symlinkSync(join(realDir, 'gh'), join(linkDir, 'gh'))
    writeFileSync(join(emptyDir, 't3'), 'not executable')
    expect(locateOnPath('gh', [emptyDir, linkDir, realDir].join(':'))).toBe(join(linkDir, 'gh'))
    expect(locateOnPath('t3', [emptyDir, linkDir].join(':'))).toBeUndefined()
    expect(locateOnPath('claude', undefined)).toBeUndefined()
  })

  it('#3305: writeMachineConfig(origin) sets hub.origin and keeps every other key', async () => {
    const deps = await liveDeps()
    deps.writeMachineConfig()
    const path = join(home, '.config', 'docketship', 'config.json')
    const before = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    deps.writeMachineConfig('https://hub-mac.tailnet.example:8977')
    const after = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    expect(after.hub).toEqual({ origin: 'https://hub-mac.tailnet.example:8977' })
    expect({ ...after, hub: undefined }).toEqual({ ...before, hub: undefined })
  })

  it('#5197: markHubOnly sets and clears hubOnly in the config, keeps every other key, and the hub config loader accepts it', async () => {
    const deps = await liveDeps()
    expect(deps.hubOnlyMarked()).toBe(false)
    deps.writeMachineConfig()
    const path = join(home, '.config', 'docketship', 'config.json')
    const before = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    expect(deps.hubOnlyMarked()).toBe(false)
    deps.markHubOnly(true)
    const after = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    expect(after).toEqual({ ...before, hubOnly: true })
    expect(deps.hubOnlyMarked()).toBe(true)
    const { loadConfig } = await import('../../src/config/config.js')
    expect(loadConfig(path).hubOnly).toBe(true)
    deps.markHubOnly(false)
    expect(deps.hubOnlyMarked()).toBe(false)
  })

  it('#3305: the service plans on macOS name directories under the temp HOME only, and applying one creates the log directory', async () => {
    const deps = await liveDeps()
    const plan = deps.planHub({ cliPath: CLI, port: 8977, host: undefined, pathDirs: [] })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    const everyPath = [...plan.dirs, ...plan.files.map((file) => file.path)]
    for (const path of everyPath) expect(path.startsWith(home)).toBe(true)
    const { applyServicePlan } = await import('../../src/adapters/service-install.js')
    const logDir = join(home, 'Library', 'Logs', 'docketship')
    const applied = await applyServicePlan({ ok: true, files: [], commands: [], dirs: [logDir] }, home)
    expect(applied).toEqual({ ok: true })
    expect(existsSync(logDir)).toBe(true)
  })
})

describe('realSetupDeps: the hub port (docketship#5198)', () => {
  const servers: Server[] = []
  const close = (server: Server): Promise<void> => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections() })
  afterEach(async () => { await Promise.all(servers.splice(0).map(close)) })

  /** A program that is not the hub: it holds a port on `host` and answers every request with `body`. */
  const other = async (host: string | undefined, status = 404, body = 'not here'): Promise<{ server: Server; port: number }> => {
    const server = createServer((_req, res) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(body) })
    await new Promise<void>((resolve) => { if (host === undefined) server.listen(0, resolve); else server.listen(0, host, resolve) })
    servers.push(server)
    return { server, port: (server.address() as AddressInfo).port }
  }

  it('portBusy on the hub address is true while a listener holds it, and false once it closes', async () => {
    const deps = await liveDeps()
    for (const host of ['127.0.0.1', '0.0.0.0']) {
      const { server, port } = await other(host)
      expect(await deps.portBusy(port, host), host).toBe(true)
      await close(server)
      servers.pop()
      expect(await deps.portBusy(port, host), host).toBe(false)
    }
  })

  it('answersAsHub and hubAnswers know a real hub app', async () => {
    const deps = await liveDeps()
    const { server, base } = await listenHub(createHubApp({ token: 'hub-secret-token-for-tests', version: '1', page: { script: async () => '', style: async () => '', buildId: 'build-abc123' } }))
    servers.push(server)
    expect(await deps.answersAsHub(base)).toBe(true)
    expect(await deps.hubAnswers(`${base}/api/system/health`)).toBe(true)
  })

  it('answersAsHub is false for another program, and hubAnswers is false with no listener', async () => {
    const deps = await liveDeps()
    for (const [status, body] of [[404, 'not here'], [200, '<html></html>'], [200, '{"ok":true}'], [200, 'null']] as const) {
      const { port } = await other('127.0.0.1', status, body)
      expect(await deps.answersAsHub(`http://127.0.0.1:${port}`), body).toBe(false)
    }
    const { server, port } = await other('127.0.0.1')
    await close(server)
    servers.pop()
    expect(await deps.answersAsHub(`http://127.0.0.1:${port}`)).toBe(false)
    expect(await deps.hubAnswers(`http://127.0.0.1:${port}/api/system/health`)).toBe(false)
  })

  it('hubServicePort reads the port from the hub service file, and is undefined with no file', async () => {
    const deps = await liveDeps()
    expect(deps.hubServicePort()).toBeUndefined()
    const plan = deps.planHub({ port: 9123, host: '0.0.0.0', pathDirs: [], cliPath: '/opt/docketship/dist/cli.js' })
    const file = plan.ok ? plan.files[0] : undefined
    if (file === undefined) throw new Error('no hub service plan on this platform')
    mkdirSync(join(file.path, '..'), { recursive: true })
    writeFileSync(file.path, file.content)
    expect(deps.hubServicePort()).toBe(9123)
  })

  it('readText returns a file\'s text and undefined for a missing one, and paths.hubLog is the hub stderr log', async () => {
    const deps = await liveDeps()
    expect(deps.paths.hubLog).toBe(join(home, 'Library', 'Logs', 'docketship', 'hub.stderr.log'))
    expect(deps.readText(deps.paths.hubLog)).toBeUndefined()
    mkdirSync(join(deps.paths.hubLog, '..'), { recursive: true })
    writeFileSync(deps.paths.hubLog, 'one line\n')
    expect(deps.readText(deps.paths.hubLog)).toBe('one line\n')
  })

  it('setup --yes against a port another process holds exits 1, names it and writes no file under HOME', async () => {
    const live = await liveDeps()
    const { setupMachine } = await import('../../src/onboard/setup.js')
    const { port } = await other(undefined)
    const err: string[] = []
    const reached: string[] = []
    const stop = (name: string) => async (): Promise<never> => { reached.push(name); throw new Error(`${name} must not run`) }
    // Every effect that leaves this process is faked, so no real program, service manager or terminal is touched.
    const deps: SetupDeps = {
      ...live,
      platform: 'darwin',
      probe: async (file) => ({ ok: true, stdout: file === 'tailscale' ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'hub-mac.tailnet.example.' } }) : 'octocat\n' }),
      mintT3Token: stop('mint'),
      installHub: stop('install-hub'),
      installAgent: stop('install-agent'),
      installSkills: stop('skills'),
      mintApiToken: stop('mint-api'),
      setOwnerPassword: stop('password'),
      confirm: async () => false,
      openUrl: () => { reached.push('open') },
      out: () => undefined,
      err: (line) => err.push(line),
    }
    expect(await setupMachine(['--yes', '--port', String(port)], deps)).toBe(1)
    expect(reached).toEqual([])
    expect(err.join('\n')).toContain(String(port))
    expect(err.join('\n')).toContain('--port <n>')
    expect(readdirSync(home, { recursive: true })).toEqual([])
  })
})
