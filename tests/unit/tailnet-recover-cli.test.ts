import { describe, expect, it } from 'vitest'
import { tailnetMain, type TailnetRecoverPorts } from '../../src/cli/commands/tailnet-recover-cli.js'

// docketship#2386: `docketship tailnet recover [--dry-run] [--json]` walks a ladder (tailscale up, restart Tailscale.app by captured pid,
// tailnet-serve sync) and stops at the first step after which alpha and beta answer ping and https /health.

type Step = 'A' | 'B' | 'C'

interface WorldOptions {
  backend?: string
  /** `tailscale status --json` fails until a step brings the peers back, as when the daemon or the app is down. */
  cliDown?: boolean
  /** The step after which the peers answer. `null`: no step helps. `'none'`: the peers answer from the start. */
  fixedBy?: Step | 'none' | null
  self?: string
  /** `Self.HostName` when the OS host name differs from the tailnet name (the real iPhone reports `localhost`). */
  selfOsName?: string
  /** Peer `HostName` per tailnet name, when it differs. */
  peerOsNames?: Record<string, string>
  /** Does the app take this many appPid() polls to exit after the kill? */
  slowExit?: number
  appPid?: number | null
  /** Host names the control plane reports `Online: false` in `tailscale status --json` (a peer machine asleep or off). */
  offlinePeers?: string[]
  /** Tailnet names of the peers in `tailscale status --json`. Default: alpha and beta (this machine is dropped when it is in the list). */
  peers?: string[]
  /** The tailnet's MagicDNS suffix. Default: tailnet-example.ts.net. */
  domain?: string
  /** Extra `Peer` entries: phones, shared nodes. */
  extraNodes?: Array<Record<string, unknown>>
  /** Per tailnet name, the only port that answers `/health` (a refused connection elsewhere). Names not listed answer on every port. */
  healthPorts?: Record<string, number>
  /** Per tailnet name, the HTTP status every `/health` probe gets, as when `tailscale serve` answers 502 for a dead T3 behind it. */
  httpStatus?: Record<string, number>
}

interface World {
  ports: TailnetRecoverPorts
  /** Every side-effecting call, in order. Reads (status, ping, probe) are not listed. */
  actions: string[]
  sleeps: number[]
  log: string[]
  probes: string[]
  pings: string[]
  /** appPid() calls made after the kill. */
  appPolls: number
}

function world(options: WorldOptions = {}): World {
  const fixedBy = options.fixedBy === undefined ? null : options.fixedBy
  const state = { peersUp: fixedBy === 'none', backend: options.backend ?? 'Running' }
  let killedAt: number | null = null
  const w: World = { ports: undefined as never, actions: [], sleeps: [], log: [], probes: [], pings: [], appPolls: 0 }
  const apply = (step: Step): void => {
    w.actions.push(`step ${step}`)
    if (fixedBy === step) state.peersUp = true
  }
  w.ports = {
    async tailscale(args) {
      const line = args.join(' ')
      if (line === 'status --json') {
        if (options.cliDown && !state.peersUp) throw new Error('failed to connect to local tailscaled')
        const domain = options.domain ?? 'tailnet-example.ts.net'
        const self = options.self ?? 'mac-mini'
        const peerNames = (options.peers ?? ['alpha', 'beta']).filter((name) => name !== self)
        return JSON.stringify({
          BackendState: state.backend,
          MagicDNSSuffix: domain,
          Self: { HostName: options.selfOsName ?? self, DNSName: `${self}.${domain}.`, OS: 'macOS', Online: true },
          Peer: {
            ...Object.fromEntries(
              peerNames.map((name) => [
                `nodekey:${name}`,
                { HostName: options.peerOsNames?.[name] ?? name, DNSName: `${name}.${domain}.`, OS: 'macOS', Online: !(options.offlinePeers ?? []).includes(name) },
              ]),
            ),
            ...Object.fromEntries((options.extraNodes ?? []).map((node, index) => [`nodekey:extra${index}`, node])),
          },
        })
      }
      if (line === 'serve status --json') return JSON.stringify({ TCP: { '3000': { HTTPS: true }, '3773': { HTTPS: true } } })
      if (line === 'up') {
        w.actions.push('tailscale up')
        state.backend = 'Running'
        apply('A')
        return ''
      }
      if (args[0] === 'ping') {
        w.pings.push(args.join(' '))
        if (!state.peersUp) throw new Error('no reply')
        return 'pong'
      }
      throw new Error(`unscripted tailscale ${line}`)
    },
    async probeHealth(url) {
      w.probes.push(url)
      const { hostname, port } = new URL(url)
      const only = options.healthPorts?.[hostname.split('.')[0] ?? '']
      if (only !== undefined && Number(port) !== only) return null
      const fixed = options.httpStatus?.[hostname.split('.')[0] ?? '']
      if (fixed !== undefined) return fixed
      return state.peersUp ? 200 : null
    },
    async appPid() {
      if (killedAt !== null) {
        w.appPolls += 1
        if (w.appPolls > (options.slowExit ?? 0)) return null
      }
      return options.appPid === undefined ? 4242 : options.appPid
    },
    async killPid(pid) {
      w.actions.push(`kill ${pid}`)
      killedAt = pid
    },
    async openApp() {
      w.actions.push('open -a Tailscale')
      apply('B')
    },
    async runServeSync() {
      w.actions.push('tailnet-serve sync')
      apply('C')
    },
    async sleep(ms) {
      w.sleeps.push(ms)
    },
    now: () => new Date(Date.UTC(2026, 10, 7, 12, 0, 0)),
    async appendLog(line) {
      w.log.push(line)
    },
  }
  return w
}

async function run(args: string[], w: World): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = []
  const err: string[] = []
  const code = await tailnetMain(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, w.ports)
  return { code, out, err }
}

const STEP_D = 't3_environment_link'

describe('tailnet recover', () => {
  it('prints healthy, exits 0 and acts on nothing when both peers answer', async () => {
    const w = world({ fixedBy: 'none' })
    const { code, out } = await run(['recover'], w)
    expect(code).toBe(0)
    expect(out).toContain('healthy')
    expect(w.actions).toEqual([])
    expect(w.sleeps).toEqual([])
    expect(w.probes).toEqual(['https://alpha.tailnet-example.ts.net:3773/health', 'https://beta.tailnet-example.ts.net:3773/health'])
    expect(w.pings).toEqual(['ping -c 1 alpha', 'ping -c 1 beta'])
    expect(out.join('\n')).not.toContain(STEP_D)
    expect(w.log).toEqual(['2026-11-07T12:00:00.000Z none healthy'])
  })

  it('reports healthy with no recovery step when Beta answers /health only on :3778 (docketship#2664)', async () => {
    const w = world({ fixedBy: 'none', healthPorts: { beta: 3778 } })
    const { code, out } = await run(['recover'], w)
    expect(code).toBe(0)
    expect(out).toContain('healthy')
    expect(w.actions).toEqual([])
    expect(w.sleeps).toEqual([])
    expect(w.probes).toEqual([
      'https://alpha.tailnet-example.ts.net:3773/health',
      'https://beta.tailnet-example.ts.net:3773/health',
      'https://beta.tailnet-example.ts.net:3778/health',
    ])
    expect(w.log).toEqual(['2026-11-07T12:00:00.000Z none healthy'])
  })

  it('a peer that answers on no T3 port is unhealthy and every port was tried (docketship#2664)', async () => {
    const w = world({ fixedBy: null, healthPorts: { beta: 3000 } })
    const { out } = await run(['recover', '--dry-run'], w)
    expect(out.join('\n')).toMatch(/dry-run: would take step B/)
    expect(w.probes).toContain('https://beta.tailnet-example.ts.net:3773/health')
    expect(w.probes).toContain('https://beta.tailnet-example.ts.net:3778/health')
  })

  it('a peer the control plane reports offline is not a tailscale fault: no step runs, exit 0, the peer is named', async () => {
    const w = world({ fixedBy: null, self: 'beta', offlinePeers: ['alpha'] })
    const { code, out } = await run(['recover'], w)
    expect(code).toBe(0)
    expect(w.actions).toEqual([])
    expect(w.sleeps).toEqual([])
    expect(out.join('\n')).toContain('alpha: offline')
    expect(w.log).toEqual(['2026-11-07T12:00:00.000Z none peer-offline'])
  })

  it('a peer that pings and answers 502 takes no step, and the report names its T3 as down (docketship#2486)', async () => {
    const w = world({ fixedBy: 'none', httpStatus: { beta: 502 } })
    const { code, out } = await run(['recover'], w)
    expect(code).toBe(0)
    expect(w.actions).toEqual([])
    expect(w.sleeps).toEqual([])
    expect(out.join('\n')).toContain('beta: T3 down (https 502')
    expect(out).toContain('alpha: ping ok, https 200')
    expect(out.join('\n')).not.toContain('would take')
    expect(w.log).toEqual(['2026-11-07T12:00:00.000Z none peer-t3-down'])
  })

  it('--dry-run on a peer that answers 502 names the T3 and would take no step; --json carries the peer flag', async () => {
    const w = world({ fixedBy: 'none', httpStatus: { beta: 502 } })
    const { code, out } = await run(['recover', '--dry-run', '--json'], w)
    expect(code).toBe(0)
    const report = JSON.parse(out[0] ?? '{}') as { outcome: string; wouldTake?: string; peers: Array<{ name: string; t3Down: boolean; ok: boolean }> }
    expect(report.outcome).toBe('peer-t3-down')
    expect(report.wouldTake).toBeUndefined()
    expect(report.peers.find((peer) => peer.name === 'beta')).toMatchObject({ t3Down: true, ok: true })
    expect(report.peers.find((peer) => peer.name === 'alpha')).toMatchObject({ t3Down: false })
  })

  it('a peer whose ping fails and whose https answers 502 still walks the ladder', async () => {
    const w = world({ fixedBy: null, httpStatus: { beta: 502 } })
    const { out } = await run(['recover', '--dry-run'], w)
    expect(out.join('\n')).toMatch(/dry-run: would take step B/)
  })

  it('still repairs when one peer is offline and the other is online but dead', async () => {
    const w = world({ fixedBy: 'B', self: 'mac-mini', offlinePeers: ['alpha'] })
    const { code } = await run(['recover'], w)
    expect(code).toBe(0)
    expect(w.actions).toEqual(['kill 4242', 'open -a Tailscale', 'step B'])
    expect(w.pings.every((line) => line === 'ping -c 1 beta')).toBe(true)
  })

  it('skips this machine when its OS host name differs from its tailnet name', async () => {
    const w = world({ fixedBy: 'none', self: 'alpha', selfOsName: 'localhost' })
    await run(['recover'], w)
    expect(w.pings).toEqual(['ping -c 1 beta'])
  })

  it('matches an offline peer by its tailnet name when its OS host name differs', async () => {
    const w = world({ fixedBy: null, self: 'beta', offlinePeers: ['alpha'], peerOsNames: { alpha: 'localhost' } })
    const { code } = await run(['recover'], w)
    expect(code).toBe(0)
    expect(w.actions).toEqual([])
  })

  it('a healthy run prints BackendState, the peer lines and the serve mapping count', async () => {
    const w = world({ fixedBy: 'none' })
    const { out } = await run(['recover', '--dry-run'], w)
    expect(out).toContain('healthy')
    expect(out).toContain('BackendState: Running')
    expect(out).toContain('alpha: ping ok, https 200')
    expect(out).toContain('serve mappings: 2')
  })

  it('takes its peers and its tailnet domain from tailscale status, whatever the machines are called (#2423)', async () => {
    const w = world({ fixedBy: 'none', self: 'delta', peers: ['alpha', 'beta', 'delta'], domain: 'tail1234.ts.net' })
    const { code } = await run(['recover'], w)
    expect(code).toBe(0)
    expect(w.pings).toEqual(['ping -c 1 alpha', 'ping -c 1 beta'])
    expect(w.probes).toEqual(['https://alpha.tail1234.ts.net:3773/health', 'https://beta.tail1234.ts.net:3773/health'])
  })

  it('probes no phone and no shared node: they run no T3 server (#2423)', async () => {
    const w = world({
      fixedBy: 'none',
      peers: ['alpha'],
      domain: 'tail1234.ts.net',
      extraNodes: [
        { HostName: 'localhost', DNSName: 'phone.tail1234.ts.net.', OS: 'iOS', Online: true },
        { HostName: 'pixel', DNSName: 'pixel.tail1234.ts.net.', OS: 'android', Online: true },
        { HostName: 'friend', DNSName: 'friend.other.ts.net.', OS: 'linux', Online: true, ShareeNode: true },
      ],
    })
    const { code } = await run(['recover'], w)
    expect(code).toBe(0)
    expect(w.pings).toEqual(['ping -c 1 alpha'])
  })

  it('a tailnet with no other machine is healthy and runs no step (#2423)', async () => {
    const w = world({ fixedBy: null, self: 'solo', peers: ['solo'], domain: 'tail1234.ts.net' })
    const { code, out } = await run(['recover'], w)
    expect(code).toBe(0)
    expect(out[0]).toBe('healthy')
    expect(w.actions).toEqual([])
    expect(w.probes).toEqual([])
  })

  it('step D names each unreachable peer', async () => {
    const w = world({ fixedBy: null })
    const { out } = await run(['recover'], w)
    expect(out.join('\n')).toMatch(/t3_environment_link.*alpha, beta/)
  })

  it('step B polls until the killed app has exited before it reopens the app', async () => {
    const w = world({ fixedBy: 'B', appPid: 4242, slowExit: 3 })
    await run(['recover'], w)
    expect(w.actions).toEqual(['kill 4242', 'open -a Tailscale', 'step B'])
    expect(w.appPolls).toBe(4)
  })

  it('step B reports that nothing was terminated when no single app pid is found', async () => {
    const w = world({ fixedBy: 'B', appPid: null })
    const { out } = await run(['recover'], w)
    expect(out.join('\n')).toContain('step B: opened only; no single Tailscale.app pid')
  })

  it('skips the peer that is this machine', async () => {
    const w = world({ fixedBy: 'none', self: 'Alpha' })
    await run(['recover'], w)
    expect(w.pings).toEqual(['ping -c 1 beta'])
    expect(w.probes).toEqual(['https://beta.tailnet-example.ts.net:3773/health'])
  })

  it('Stopped: runs tailscale up and stops there when the peers answer afterwards', async () => {
    const w = world({ backend: 'Stopped', fixedBy: 'A' })
    const { code, out } = await run(['recover'], w)
    expect(code).toBe(0)
    expect(w.actions).toEqual(['tailscale up', 'step A'])
    expect(out.join('\n')).toContain('recovered')
    expect(out.join('\n')).toContain(STEP_D)
    expect(w.log).toEqual(['2026-11-07T12:00:00.000Z A recovered'])
  })

  it('Running with dead peers: waits 60 s in 5 s polls, then terminates the captured Tailscale.app pid and reopens it', async () => {
    const w = world({ backend: 'Running', fixedBy: 'B', appPid: 4242 })
    const { code } = await run(['recover'], w)
    expect(code).toBe(0)
    // No `tailscale up` for a Running node; the app restart follows the wait; tailnet-serve never runs.
    expect(w.actions).toEqual(['kill 4242', 'open -a Tailscale', 'step B'])
    expect(w.sleeps.slice(0, 12)).toEqual(Array(12).fill(5000))
    expect(w.log).toEqual(['2026-11-07T12:00:00.000Z B recovered'])
  })

  it('opens the app without a kill when no Tailscale.app pid is found', async () => {
    const w = world({ fixedBy: 'B', appPid: null })
    await run(['recover'], w)
    expect(w.actions).toEqual(['open -a Tailscale', 'step B'])
  })

  it('runs the tailnet-serve sync after the app restart fails to help, and stops when it works', async () => {
    const w = world({ fixedBy: 'C' })
    const { code } = await run(['recover'], w)
    expect(code).toBe(0)
    expect(w.actions).toEqual(['kill 4242', 'open -a Tailscale', 'step B', 'tailnet-serve sync', 'step C'])
    expect(w.log).toEqual(['2026-11-07T12:00:00.000Z B+C recovered'])
  })

  it('Stopped and nothing helps: runs A, B and C, prints step D, exits 1', async () => {
    const w = world({ backend: 'Stopped', fixedBy: null })
    const { code, out } = await run(['recover'], w)
    expect(code).toBe(1)
    expect(w.actions).toEqual(['tailscale up', 'step A', 'kill 4242', 'open -a Tailscale', 'step B', 'tailnet-serve sync', 'step C'])
    const text = out.join('\n')
    expect(text).toContain('not recovered')
    expect(text).toContain(STEP_D)
    expect(w.log).toEqual(['2026-11-07T12:00:00.000Z A+B+C not-recovered'])
  })

  it('NeedsLogin: acts on nothing, tells James to sign in, exits 3', async () => {
    const w = world({ backend: 'NeedsLogin', fixedBy: null })
    const { code, out } = await run(['recover'], w)
    expect(code).toBe(3)
    expect(w.actions).toEqual([])
    expect(w.sleeps).toEqual([])
    expect(out.join('\n')).toMatch(/James must sign in/)
    expect(w.log).toEqual(['2026-11-07T12:00:00.000Z none needs-login'])
  })

  it('NoState is treated like NeedsLogin', async () => {
    const w = world({ backend: 'NoState', fixedBy: null })
    const { code } = await run(['recover'], w)
    expect(code).toBe(3)
    expect(w.actions).toEqual([])
  })

  it('tailscale CLI unreachable: skips `tailscale up` and goes to the app restart', async () => {
    const w = world({ cliDown: true, fixedBy: 'B' })
    const { code, out } = await run(['recover'], w)
    expect(code).toBe(0)
    expect(w.actions).toEqual(['kill 4242', 'open -a Tailscale', 'step B'])
    expect(out.join('\n')).toContain('unreachable')
  })

  it('--dry-run prints the step it would take and has no side effects, no log line', async () => {
    const w = world({ backend: 'Stopped', fixedBy: 'A' })
    const { code, out } = await run(['recover', '--dry-run'], w)
    expect(code).toBe(0)
    expect(w.actions).toEqual([])
    expect(w.sleeps).toEqual([])
    expect(w.log).toEqual([])
    expect(out.join('\n')).toMatch(/dry-run: would take step A/)
  })

  it('--dry-run on a Running node with dead peers names step B', async () => {
    const w = world({ fixedBy: null })
    const { code, out } = await run(['recover', '--dry-run'], w)
    expect(code).toBe(0)
    expect(w.actions).toEqual([])
    expect(out.join('\n')).toMatch(/dry-run: would take step B/)
  })

  it('--json prints one parseable object with the outcome and each step', async () => {
    const w = world({ backend: 'Stopped', fixedBy: 'A' })
    const { code, out } = await run(['recover', '--json'], w)
    expect(code).toBe(0)
    expect(out).toHaveLength(1)
    const report = JSON.parse(out[0]!) as { outcome: string; backendState: string; steps: Array<{ step: string; result: string }> }
    expect(report.outcome).toBe('recovered')
    // docketship#3716: the field holds the state read after step A (`tailscale up` leaves the daemon Running), not the Stopped read that chose step A.
    expect(report.backendState).toBe('Running')
    expect(report.steps).toEqual([{ step: 'A', result: 'ok' }])
  })

  it('--json on a run that ends not-recovered prints the backendState read after the last step', async () => {
    const w = world({ backend: 'Stopped', fixedBy: null })
    const { out } = await run(['recover', '--json'], w)
    const report = JSON.parse(out[0]!) as { outcome: string; backendState: string }
    expect(report.outcome).toBe('not-recovered')
    expect(report.backendState).toBe('Running')
  })

  it('--dry-run --json keeps the backendState of the only probe, because no step ran (docketship#2486)', async () => {
    const w = world({ backend: 'Stopped', fixedBy: null })
    const { out } = await run(['recover', '--dry-run', '--json'], w)
    const report = JSON.parse(out[0]!) as { outcome: string; backendState: string }
    expect(report.outcome).toBe('dry-run')
    expect(report.backendState).toBe('Stopped')
  })

  // docketship#2856: a daemon that comes back with no peers after an unreachable first probe proves nothing, and a run that took no step is not `recovered`.
  it('an unreachable backend that answers with no peers does not end the wait, and recovered is never reported with no step taken', async () => {
    const w = world({ peers: [], fixedBy: null })
    let statusCalls = 0
    const status = w.ports.tailscale
    // The first status call fails (daemon down); every later one answers Running with no peers, as a daemon that has just restarted does.
    w.ports.tailscale = async (args) => {
      if (args.join(' ') === 'status --json' && statusCalls++ === 0) throw new Error('failed to connect to local tailscaled')
      return status(args)
    }
    const { out } = await run(['recover', '--json'], w)
    const report = JSON.parse(out[0]!) as { outcome: string; steps: unknown[] }
    // The peerless answer proves nothing about the peers, so the full wait runs and step B follows.
    expect(w.actions[0]).toBe('kill 4242')
    expect(report.outcome === 'recovered' ? report.steps.length > 0 : true).toBe(true)
  })

  // docketship#2881: after step B the replacement daemon answers `tailscale status --json` with no peers yet. `every` on an empty list is true, so
  // `recover` printed `recovered` with `peers: []` before any peer was probed.
  it('a status that parses with an empty peer list after a step does not return recovered (docketship#2881)', async () => {
    const w = world({ fixedBy: 'B' })
    let stepRan = false
    const status = w.ports.tailscale
    w.ports.tailscale = async (args) => {
      if (args.join(' ') === 'status --json' && w.actions.includes('step B')) {
        stepRan = true
        return JSON.stringify({ BackendState: 'Running', MagicDNSSuffix: 'tailnet-example.ts.net', Self: { HostName: 'mac-mini', DNSName: 'mac-mini.tailnet-example.ts.net.', OS: 'macOS', Online: true }, Peer: {} })
      }
      return status(args)
    }
    const { code, out } = await run(['recover', '--json'], w)
    const report = JSON.parse(out[0]!) as { outcome: string; peers: unknown[]; steps: Array<{ step: string }> }
    expect(stepRan).toBe(true)
    expect(report.steps.map((s) => s.step)).toEqual(['B', 'C'])
    expect(report.outcome).toBe('not-recovered')
    expect(code).toBe(1)
  })

  it('a status whose peers all answer after a step still returns recovered, with the peers listed (docketship#2881)', async () => {
    const w = world({ fixedBy: 'B' })
    const { code, out } = await run(['recover', '--json'], w)
    const report = JSON.parse(out[0]!) as { outcome: string; peers: Array<{ name: string; ok: boolean }> }
    expect(report.outcome).toBe('recovered')
    expect(report.peers.map((p) => p.name)).toEqual(['alpha', 'beta'])
    expect(report.peers.every((p) => p.ok)).toBe(true)
    expect(code).toBe(0)
  })

  it('a daemon that answers with its peers during the wait, and no step ran, is healthy and runs no step', async () => {
    const w = world({ fixedBy: null })
    let statusCalls = 0
    const status = w.ports.tailscale
    const ping = (args: readonly string[]): Promise<string> => (args[0] === 'ping' ? Promise.resolve('pong') : status(args))
    w.ports.tailscale = async (args) => {
      if (args.join(' ') === 'status --json' && statusCalls++ < 2) throw new Error('failed to connect to local tailscaled')
      return ping(args)
    }
    w.ports.probeHealth = async () => 200
    const { code, out } = await run(['recover', '--json'], w)
    const report = JSON.parse(out[0]!) as { outcome: string; steps: unknown[] }
    expect(report.outcome).toBe('healthy')
    expect(report.steps).toEqual([])
    expect(w.actions).toEqual([])
    expect(code).toBe(0)
  })

  it('a wedged daemon whose every tailscale call takes the 15 s timeout reaches step B within 75 s of the run start (fake clock)', async () => {
    const w = world({ fixedBy: 'B', cliDown: true })
    let clock = Date.UTC(2026, 10, 10, 3, 0, 0)
    const start = clock
    let killedAt: number | null = null
    w.ports.tailscale = async () => {
      clock += 15_000
      throw new Error('timed out after 15000 ms')
    }
    w.ports.sleep = async (ms) => {
      clock += ms
    }
    w.ports.now = () => new Date(clock)
    w.ports.killPid = async () => {
      killedAt = clock
    }
    w.ports.openApp = async () => {}
    await run(['recover'], w)
    expect(killedAt).not.toBeNull()
    expect((killedAt as unknown as number) - start).toBeLessThanOrEqual(75_000)
  })

  it('exits 2 with usage on a bad subcommand or flag', async () => {
    for (const args of [[], ['nope'], ['recover', '--bogus']]) {
      const w = world({ fixedBy: 'none' })
      const { code, err } = await run(args, w)
      expect(code).toBe(2)
      expect(err[0]).toMatch(/^usage: tailnet recover/)
      expect(w.actions).toEqual([])
    }
  })
})
