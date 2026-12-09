// #2061: launchd/install-hub.sh and install-agent.sh render a plist each into a temp HOME and print the commands to load it; neither runs launchctl or tailscale.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { curatorHealthLine } from '../../packages/hub/src/curator-live.js'
import { loadConfig, MINIMAL_CONFIG } from '../../src/config/config.js'
import { git } from '../helpers/git-fixture.js'
import { realTmpDir } from '../helpers/tmp.js'

const repoRoot = resolve(import.meta.dirname, '../..')
const HUB_LABEL = 'com.docketship.docketship-hub'
const AGENT_LABEL = 'com.docketship.docketship-agent'

const mainCheckout = (): string => (git(repoRoot, 'worktree', 'list', '--porcelain').split('\n')[0] ?? '').slice('worktree '.length)
const programArguments = (plist: string): string[] => [...(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? '').matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1] ?? '')
const envEntries = (plist: string): Record<string, string> => {
  const dict = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1] ?? ''
  return Object.fromEntries([...dict.matchAll(/<key>(.*?)<\/key>\s*<string>(.*?)<\/string>/g)].map((m) => [m[1] ?? '', m[2] ?? '']))
}

interface Run {
  status: number | null
  stdout: string
  stderr: string
  home: string
  plist: string | undefined
  envFile: string | undefined
}

function run(script: 'install-hub.sh' | 'install-agent.sh', label: string, opts: { envFile?: string; args?: string[]; env?: NodeJS.ProcessEnv } = {}): Run {
  const home = realTmpDir('install-hub-')
  if (opts.envFile !== undefined) {
    mkdirSync(join(home, '.config/docketship'), { recursive: true })
    writeFileSync(join(home, '.config/docketship/env'), opts.envFile)
  }
  const { DOCKETSHIP_TOKEN: _drop, DOCKETSHIP_HUB_URL: _drop2, ...base } = process.env
  const result = spawnSync('bash', [join(repoRoot, 'launchd', script), ...(opts.args ?? [])], { encoding: 'utf8', env: { ...base, HOME: home, ...opts.env } })
  const plistPath = join(home, 'Library/LaunchAgents', `${label}.plist`)
  const envPath = join(home, '.config/docketship/env')
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    home,
    plist: existsSync(plistPath) ? readFileSync(plistPath, 'utf8') : undefined,
    envFile: existsSync(envPath) ? readFileSync(envPath, 'utf8') : undefined,
  }
}

const tokenIn = (envFile: string | undefined): string => /^DOCKETSHIP_HUB_TOKEN=(.+)$/m.exec(envFile ?? '')?.[1] ?? ''

describe('launchd/install-hub.sh (#2061)', () => {
  it('renders a hub job that runs `hub serve --allow-commands` (#3669) from dist/cli.js in picker-live with the 512 MB heap cap, no Sparkplug baseline compiler (#3340: 7.4 MB lower after GC on a replica under row requests), and KeepAlive', () => {
    const { status, plist } = run('install-hub.sh', HUB_LABEL)
    expect(status).toBe(0)
    const live = join(mainCheckout(), '.worktrees/picker-live')
    expect(programArguments(plist ?? '').slice(1)).toEqual(['--max-old-space-size=512', '--max-semi-space-size=1', '--no-sparkplug', join(live, 'dist/cli.js'), 'hub', 'serve', '--port', '8977', '--allow-commands'])
    expect(/<key>WorkingDirectory<\/key>\s*<string>(.*?)<\/string>/.exec(plist ?? '')?.[1]).toBe(live)
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/)
    expect(plist).toContain('.claude/conductor-state/docketship-hub.stdout.log')
    expect(plist).toContain('.claude/conductor-state/docketship-hub.stderr.log')
  })

  // docketship#4033: two replica hubs of one build read 435,680 KB with MallocSpaceEfficient=1 and 602,560 KB without at 25:00, and 330,080 against 461,968 KB at 40:00, because macOS malloc then returns freed pages instead of keeping them resident.
  it('sets MallocSpaceEfficient=1 in the hub job environment', () => {
    const { plist } = run('install-hub.sh', HUB_LABEL)
    expect(envEntries(plist ?? '')).toMatchObject({ MallocSpaceEfficient: '1' })
  })

  it('generates DOCKETSHIP_HUB_TOKEN into ~/.config/docketship/env (mode 600) when absent, and prints it nowhere', () => {
    const { stdout, stderr, plist, envFile, home } = run('install-hub.sh', HUB_LABEL)
    const token = tokenIn(envFile)
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(statSync(join(home, '.config/docketship/env')).mode & 0o777).toBe(0o600)
    for (const text of [stdout, stderr, plist ?? '']) expect(text).not.toContain(token)
  })

  it('keeps an existing token and the other lines of the env file', () => {
    const { envFile, stdout } = run('install-hub.sh', HUB_LABEL, { envFile: 'TYPESAFE_API_KEY=tk\nDOCKETSHIP_HUB_TOKEN=already-there\n' })
    expect(envFile).toBe('TYPESAFE_API_KEY=tk\nDOCKETSHIP_HUB_TOKEN=already-there\n')
    expect(stdout).not.toContain('already-there')
  })

  it('prints the launchctl commands and the tailscale serve line, and runs neither', () => {
    const { stdout, home } = run('install-hub.sh', HUB_LABEL, { env: { DOCKETSHIP_HUB_PORT: '9123' } })
    const dest = join(home, 'Library/LaunchAgents', `${HUB_LABEL}.plist`)
    expect(stdout).toContain(`launchctl bootout gui/$(id -u) ${dest} 2>/dev/null || true`)
    expect(stdout).toContain(`launchctl bootstrap gui/$(id -u) ${dest}`)
    expect(stdout).toContain('tailscale serve --bg --https=9123 http://localhost:9123')
    expect(stdout).toContain('This script did not load the job')
  })
})

// reqts/automation-liveness.md, behavior 4: the script writes the hub config's missing `answerPass` key; docketship#4367: and its missing `curator` key.
describe('launchd/install-hub.sh model command config', () => {
  const CONFIG = '.config/docketship/config.json'
  const tool = (name: string): string => spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim()
  /** A PATH of fake bins: node and jq from this machine, plus a `claude` stub when asked. */
  const pathWith = (claude: boolean): { PATH: string; claudePath: string } => {
    const bin = realTmpDir('install-hub-bin-')
    symlinkSync(tool('node'), join(bin, 'node'))
    symlinkSync(tool('jq'), join(bin, 'jq'))
    if (claude) writeFileSync(join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 })
    return { PATH: `${bin}:/usr/bin:/bin`, claudePath: join(bin, 'claude') }
  }
  const runWith = (config: string | undefined, claude: boolean): Run & { claudePath: string; configText: string | undefined; dir: string } => {
    const { PATH, claudePath } = pathWith(claude)
    const home = realTmpDir('install-hub-home-')
    if (config !== undefined) {
      mkdirSync(join(home, '.config/docketship'), { recursive: true })
      writeFileSync(join(home, CONFIG), config)
    }
    const { DOCKETSHIP_TOKEN: _drop, DOCKETSHIP_HUB_URL: _drop2, PATH: _path, ...base } = process.env
    const result = spawnSync('bash', [join(repoRoot, 'launchd', 'install-hub.sh')], { encoding: 'utf8', env: { ...base, HOME: home, PATH } })
    const path = join(home, CONFIG)
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, home, plist: undefined, envFile: undefined, claudePath, configText: existsSync(path) ? readFileSync(path, 'utf8') : undefined, dir: join(home, '.config/docketship') }
  }

  const model = (claudePath: string): { command: string[] } => ({ command: [claudePath, '-p', '--model', 'claude-sonnet-5-5'] })
  const backupsOf = (dir: string): string[] => readdirSync(dir).filter((name) => name.startsWith('config.json.bak-'))

  it('adds answerPass.command and curator.command to a config that lacks both, and backs the file up once, first', () => {
    const original = '{"stateDir":"/x","maxThreads":3}\n'
    const r = runWith(original, true)
    expect(r.status).toBe(0)
    expect(JSON.parse(r.configText ?? '{}')).toEqual({ stateDir: '/x', maxThreads: 3, answerPass: model(r.claudePath), curator: model(r.claudePath) })
    const backups = backupsOf(r.dir)
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(r.dir, backups[0] ?? ''), 'utf8')).toBe(original)
    expect(r.stdout).toContain('answerPass: added to')
    expect(r.stdout).toContain('curator: added to')
  })

  it('creates the config holding answerPass and curator when there is none', () => {
    const r = runWith(undefined, true)
    expect(r.status).toBe(0)
    expect(JSON.parse(r.configText ?? '{}')).toEqual({ answerPass: model(r.claudePath), curator: model(r.claudePath) })
    expect(backupsOf(r.dir)).toEqual([])
  })

  it('adds only curator.command to a config that has answerPass, keeps that answerPass, and backs the file up first', () => {
    const original = '{"answerPass":{"command":["other","-p"]}}\n'
    const r = runWith(original, true)
    expect(r.status).toBe(0)
    expect(JSON.parse(r.configText ?? '{}')).toEqual({ answerPass: { command: ['other', '-p'] }, curator: model(r.claudePath) })
    const backups = backupsOf(r.dir)
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(r.dir, backups[0] ?? ''), 'utf8')).toBe(original)
    expect(r.stdout).toContain('answerPass: already in')
    expect(r.stdout).toContain('curator: added to')
  })

  it('adds only answerPass.command to a config that has curator, and keeps that curator', () => {
    const r = runWith('{"curator":{"command":["other","-p"],"timeoutMs":5000}}\n', true)
    expect(r.status).toBe(0)
    expect(JSON.parse(r.configText ?? '{}')).toEqual({ curator: { command: ['other', '-p'], timeoutMs: 5000 }, answerPass: model(r.claudePath) })
    expect(backupsOf(r.dir)).toHaveLength(1)
  })

  it('leaves a config that has both keys untouched, with no backup', () => {
    const original = '{"answerPass":{"command":["other","-p"]},"curator":{"command":["third","-p"]}}\n'
    const r = runWith(original, true)
    expect(r.status).toBe(0)
    expect(r.configText).toBe(original)
    expect(readdirSync(r.dir).filter((name) => name.includes('.bak-'))).toEqual([])
    expect(r.stdout).toContain('answerPass: already in')
    expect(r.stdout).toContain('curator: already in')
  })

  it('writes a config `loadConfig` accepts, and curatorHealthLine reads it as on with the claude path', () => {
    const r = runWith(`${JSON.stringify(MINIMAL_CONFIG)}\n`, true)
    const config = loadConfig(join(r.home, CONFIG))
    expect(curatorHealthLine(config)).toBe(`curator: on (model command ${r.claudePath})`)
  })

  it('prints why and changes nothing when claude is not on PATH', () => {
    const original = '{"stateDir":"/x"}\n'
    const r = runWith(original, false)
    expect(r.status).toBe(0)
    expect(r.configText).toBe(original)
    expect(r.stdout).toContain('answerPass: not configured; `claude` is not on PATH')
    expect(r.stdout).toContain('curator: not configured; `claude` is not on PATH')
  })
})

describe('launchd/install-agent.sh (#2061)', () => {
  const HUB = 'https://beta.tailnet-example.ts.net:8977/'

  it('renders an agent job that runs `agent run --hub <url>` from dist/cli.js in picker-live', () => {
    const { status, plist } = run('install-agent.sh', AGENT_LABEL, { envFile: 'DOCKETSHIP_HUB_TOKEN=hubtok\nDOCKETSHIP_TOKEN=t3tok\n', args: [HUB] })
    expect(status).toBe(0)
    const live = join(mainCheckout(), '.worktrees/picker-live')
    // #2066: the agent holds about 66 MB of thread facts; a 192 MB heap and a 1 MB young generation keep its RSS near 210 MB where 512 MB and the default young generation reached 380 MB.
    expect(programArguments(plist ?? '').slice(1)).toEqual(['--max-old-space-size=192', '--max-semi-space-size=1', '--expose-gc', join(live, 'dist/cli.js'), 'agent', 'run', '--hub', HUB])
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/)
    expect(plist).toContain('.claude/conductor-state/docketship-agent.stdout.log')
  })

  // docketship#4020: a replica agent reads 302 MB at 25 minutes; with MallocSpaceEfficient=1 it reads 223 MB, because macOS malloc then returns freed pages instead of keeping them resident.
  it('sets MallocSpaceEfficient=1 in the agent job environment', () => {
    const agent = run('install-agent.sh', AGENT_LABEL, { envFile: 'DOCKETSHIP_HUB_TOKEN=x\nDOCKETSHIP_TOKEN=t\n', args: [HUB] })
    expect(envEntries(agent.plist ?? '')).toMatchObject({ MallocSpaceEfficient: '1' })
  })

  it('puts no token in the plist: both come from ~/.config/docketship/env, and the script prints neither', () => {
    const { stdout, stderr, plist } = run('install-agent.sh', AGENT_LABEL, { envFile: 'DOCKETSHIP_HUB_TOKEN=hubtok-secret\nDOCKETSHIP_TOKEN=t3tok-secret\n', args: [HUB] })
    expect(envEntries(plist ?? '')).not.toHaveProperty('DOCKETSHIP_TOKEN')
    expect(envEntries(plist ?? '')).not.toHaveProperty('DOCKETSHIP_HUB_TOKEN')
    expect(plist).not.toContain('t3tok-secret')
    expect(plist).not.toContain('hubtok-secret')
    expect(plist).not.toContain('__T3_TOKEN__')
    for (const text of [stdout, stderr]) {
      expect(text).not.toContain('hubtok-secret')
      expect(text).not.toContain('t3tok-secret')
    }
  })

  it('sets ThrottleInterval 30 in both jobs', () => {
    const agent = run('install-agent.sh', AGENT_LABEL, { envFile: 'DOCKETSHIP_HUB_TOKEN=x\nDOCKETSHIP_TOKEN=t\n', args: [HUB] })
    const hub = run('install-hub.sh', HUB_LABEL)
    for (const { plist } of [agent, hub]) expect(/<key>ThrottleInterval<\/key>\s*<integer>(\d+)<\/integer>/.exec(plist ?? '')?.[1]).toBe('30')
  })

  it('takes the hub url from DOCKETSHIP_HUB_URL and prints the launchctl commands without running them', () => {
    const { stdout, plist, home } = run('install-agent.sh', AGENT_LABEL, { envFile: 'DOCKETSHIP_HUB_TOKEN=x\nDOCKETSHIP_TOKEN=t\n', env: { DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977' } })
    expect(programArguments(plist ?? "").slice(-1)).toEqual(['http://127.0.0.1:8977'])
    expect(stdout).toContain(`launchctl bootstrap gui/$(id -u) ${join(home, 'Library/LaunchAgents', `${AGENT_LABEL}.plist`)}`)
  })

  it('fails with nothing written when the hub url, the hub token or the T3 token is missing', () => {
    for (const opts of [
      { envFile: 'DOCKETSHIP_HUB_TOKEN=x\nDOCKETSHIP_TOKEN=t\n' },
      { envFile: 'DOCKETSHIP_TOKEN=t\n', args: [HUB] },
      { envFile: 'DOCKETSHIP_HUB_TOKEN=x\n', args: [HUB], env: { DOCKETSHIP_TOKEN: 'only-in-env' } },
    ]) {
      const result = run('install-agent.sh', AGENT_LABEL, opts)
      expect(result.status).toBe(1)
      expect(result.plist).toBeUndefined()
    }
  })
})
