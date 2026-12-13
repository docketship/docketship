import { describe, expect, it } from 'vitest'
import { healthProblems, launchdState, machineProblems, parseEnvFile, serviceProblems, standIns, systemdState, tokenDigest } from '../../scripts/install-check.ts'
import { renderSystemdUnit as renderAgentUnit, renderLaunchdPlist as renderAgentPlist } from '../../src/onboard/agent-service.js'
import { renderLaunchdPlist as renderHubPlist, renderSystemdUnit as renderHubUnit } from '../../src/onboard/hub-service.js'

// docketship#5160: the clean-install matrix (`.github/workflows/clean-install.yml`) runs `scripts/install-check.ts` as each fresh user. These tests cover its parsing; the
// service-file cases render real files with the renderers setup uses, so a renderer change that the checker cannot read fails here, not on a costly dispatch.

const HOME = '/home/ci-hub'
const VERSION = '0.1.1'
const FIXED_CLI = `${HOME}/.local/share/docketship/${VERSION}/node_modules/docketship/dist/cli.js`
const NPX_CLI = `${HOME}/.npm/_npx/0123abcd/node_modules/docketship/dist/cli.js`
const PATH_DIRS = ['/usr/bin', `${HOME}/.local/bin`]
const want = { homes: [HOME], version: VERSION }

describe('serviceProblems', () => {
  it('passes a systemd hub unit and agent unit that run the fixed copy with ~/.local/bin on PATH', () => {
    const hub = renderHubUnit({ nodePath: '/usr/bin/node', cliPath: FIXED_CLI, port: 8977, home: HOME, uid: 1001, host: '0.0.0.0', pathDirs: PATH_DIRS })
    const agent = renderAgentUnit({ nodePath: '/usr/bin/node', cliPath: FIXED_CLI, hubUrl: 'http://127.0.0.1:8977', home: HOME, uid: 1001, pathDirs: PATH_DIRS })
    expect(serviceProblems(hub, want)).toEqual([])
    expect(serviceProblems(agent, want)).toEqual([])
  })

  it('passes a launchd plist that runs the fixed copy', () => {
    const hub = renderHubPlist({ nodePath: '/opt/node/bin/node', cliPath: FIXED_CLI, port: 8977, home: HOME, uid: 501, pathDirs: PATH_DIRS })
    const agent = renderAgentPlist({ nodePath: '/opt/node/bin/node', cliPath: FIXED_CLI, hubUrl: 'http://127.0.0.1:8977', home: HOME, uid: 501, pathDirs: PATH_DIRS })
    expect(serviceProblems(hub, want)).toEqual([])
    expect(serviceProblems(agent, want)).toEqual([])
  })

  it('names a unit that still runs the npx cache copy', () => {
    const hub = renderHubUnit({ nodePath: '/usr/bin/node', cliPath: NPX_CLI, port: 8977, home: HOME, uid: 1001, pathDirs: PATH_DIRS })
    expect(serviceProblems(hub, want)).toEqual([`the service runs ${NPX_CLI}, not ${FIXED_CLI}`])
  })

  it('accepts the fixed copy under any of the spellings of HOME (macOS /var and /private/var)', () => {
    const real = '/private/var/folders/x/clean-home'
    const plist = renderHubPlist({ nodePath: '/n/node', cliPath: `${real}/.local/share/docketship/${VERSION}/node_modules/docketship/dist/cli.js`, port: 8977, home: '/var/folders/x/clean-home', uid: 501 })
    expect(serviceProblems(plist, { homes: ['/var/folders/x/clean-home', real], version: VERSION })).toEqual([])
  })

  it('names a file with no PATH line and a file it cannot read a program from', () => {
    const unit = `[Service]\nExecStart="/usr/bin/node" "${FIXED_CLI}" "hub" "serve"\n`
    expect(serviceProblems(unit, want)).toEqual([`the service sets no PATH, so it cannot find ${HOME}/.local/bin`])
    expect(serviceProblems('[Service]\n', want)).toEqual(['the service file names no docketship cli.js', `the service sets no PATH, so it cannot find ${HOME}/.local/bin`])
  })

  it('names a PATH without ~/.local/bin', () => {
    const unit = `[Service]\nExecStart="/usr/bin/node" "${FIXED_CLI}" "hub" "serve"\nEnvironment=PATH=/usr/bin:/bin\n`
    expect(serviceProblems(unit, want)).toEqual([`the service PATH /usr/bin:/bin lacks ${HOME}/.local/bin`])
  })
})

describe('parseEnvFile', () => {
  it('reads KEY=VALUE lines, drops one pair of quotes and skips comments', () => {
    expect(parseEnvFile('# docketship\nDOCKETSHIP_HUB_TOKEN="abc"\nDOCKETSHIP_HUB_URL=http://127.0.0.1:8977\n\nnot a line\n')).toEqual({ DOCKETSHIP_HUB_TOKEN: 'abc', DOCKETSHIP_HUB_URL: 'http://127.0.0.1:8977' })
  })
})

describe('systemdState', () => {
  it('reads ActiveState and NRestarts from systemctl show', () => {
    expect(systemdState('ActiveState=active\nNRestarts=0\n')).toEqual({ active: true, restarts: 0 })
    expect(systemdState('NRestarts=3\nActiveState=activating\n')).toEqual({ active: false, restarts: 3 })
    expect(systemdState('')).toEqual({ active: false, restarts: undefined })
  })
})

describe('launchdState', () => {
  it('reads the state and the run count from launchctl print', () => {
    const print = 'gui/501/com.docketship.docketship-hub = {\n\tactive count = 1\n\tstate = running\n\n\tprogram = /n/node\n\truns = 1\n\tpid = 4242\n}\n'
    expect(launchdState(print)).toEqual({ running: true, runs: 1 })
    expect(launchdState('state = spawn scheduled\nruns = 4\n')).toEqual({ running: false, runs: 4 })
  })
})

describe('machineProblems', () => {
  const page = (ids: string[]) => ({ machines: ids.map((id) => ({ id, label: id, connected: true })) })
  const digest = 'a'.repeat(64)
  const tokens = (...ids: string[]) => ({ tokens: ids.map((id) => ({ id, name: 'runner', scope: 'write', createdAt: '2026-12-13T00:00:00.000Z' })) })

  it('passes a machine whose join token the hub lists, that is connected and on the setup page', () => {
    expect(machineProblems({ machineId: 'runner', connected: true, tokens: 0 }, page(['runner']), tokens('b'.repeat(64), digest), digest, 'runner')).toEqual([])
  })

  it('names each missing part', () => {
    expect(machineProblems({ machineId: 'runner', connected: false, tokens: 0 }, page([]), tokens('b'.repeat(64)), digest, 'runner')).toEqual([
      `GET /api/api-tokens lists no token with the digest ${digest.slice(0, 12)} of the key join wrote for runner`,
      "the machine's agent is not connected",
      'GET /api/setup-page lists no machine runner',
    ])
  })

  it('names an answer that is not a machine (a 404 body) and a token list that is not a list', () => {
    expect(machineProblems({ error: 'not found' }, { machines: 'x' }, { tokens: 'x' }, digest, 'runner')).toEqual([
      'GET /api/machines/runner answered no machine',
      'GET /api/api-tokens answered no tokens list',
      'GET /api/setup-page answered no machines list',
    ])
  })
})

describe('tokenDigest', () => {
  it('is the SHA-256 hex digest the hub uses as a named token id', () => {
    expect(tokenDigest('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})

describe('standIns', () => {
  it('writes t3, claude and a gh wrapper; tailscale only when asked', () => {
    const files = standIns({ agent: true, tailscale: false, login: 'ci-user' })
    expect(Object.keys(files).sort()).toEqual(['claude', 'gh', 't3'])
    expect(files.t3).toContain('{"token":"stand-in","sessionId":"s"}')
    expect(files.gh).toContain('ci-user')
    expect(files.gh).toContain('exec "$real" "$@"')
  })

  it('leaves out t3 and claude for a hub-only machine and adds tailscale on macOS', () => {
    const files = standIns({ agent: false, tailscale: true, login: 'ci-user' })
    expect(Object.keys(files).sort()).toEqual(['gh', 'tailscale'])
    expect(files.tailscale).toContain('"BackendState":"Running"')
    expect(files.tailscale).toContain('ci-mac.tailnet.example.')
  })
})

describe('healthProblems', () => {
  const store = `store up: sqlite ${HOME}/.local/state/docketship/hub-state.sqlite, latency 2 ms, last write 4s ago, 91234 MB free`
  const relay = 'relay off: not configured'
  const hub = 'hub up: http://127.0.0.1:8977, build abc1234'
  const homes = [HOME]

  it('passes the output of a healthy one-machine install', () => {
    expect(healthProblems([store, relay, hub, 'machines up: ci-hub reporting'].join('\n'), homes)).toEqual([])
  })

  it('passes with a relay line that is up', () => {
    expect(healthProblems([store, 'relay up: connected, 1 repo, last delivery 3s ago', hub].join('\n'), homes)).toEqual([])
  })

  it('names output with no store line', () => {
    expect(healthProblems([relay, hub].join('\n'), homes)).toEqual(['the health output has no store line'])
  })

  it('names a store that is down, with its reason', () => {
    expect(healthProblems([`store down: could not open ${HOME}/.local/state/docketship/hub-state.sqlite`, relay].join('\n'), homes)).toEqual([
      `the store line reads down, not up: could not open ${HOME}/.local/state/docketship/hub-state.sqlite`,
    ])
  })

  it('names a store that is not the sqlite file in the fresh home', () => {
    expect(healthProblems(['store up: sqlite /srv/other/hub-state.sqlite, latency 2 ms', relay].join('\n'), homes)).toEqual([
      `the store line names no sqlite file at ${HOME}/.local/state/docketship/hub-state.sqlite: store up: sqlite /srv/other/hub-state.sqlite, latency 2 ms`,
    ])
  })

  it('accepts the store path under any spelling of HOME', () => {
    const real = '/private/var/folders/x/clean-home'
    expect(healthProblems([`store up: sqlite ${real}/.local/state/docketship/hub-state.sqlite, latency 1 ms`, relay].join('\n'), ['/var/folders/x/clean-home', real])).toEqual([])
  })

  it('names output with no relay line', () => {
    expect(healthProblems([store, hub].join('\n'), homes)).toEqual(['the health output has no relay line'])
  })

  it('names a relay that is down', () => {
    expect(healthProblems([store, 'relay down: the relay did not answer: fetch failed'].join('\n'), homes)).toEqual(['the relay line reads down: the relay did not answer: fetch failed'])
  })

  it('names empty output as a missing store line and a missing relay line', () => {
    expect(healthProblems('', homes)).toEqual(['the health output has no store line', 'the health output has no relay line'])
  })
})
