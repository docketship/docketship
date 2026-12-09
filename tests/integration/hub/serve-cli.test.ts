// #2061, docketship#2367: `hub serve` flag handling. The relay is on by default when the hub's session file exists; `--relay`, `--relay-session` and `--no-relay` override.
import { describe, expect, it } from 'vitest'
import { hubCli, HUB_SERVE_USAGE, type HubCliDeps } from '../../../packages/hub/src/cli.ts'

function run(argv: string[]) {
  const served: Array<{ port: number | undefined; host?: string | undefined; relay: boolean; noRelay: boolean; relaySession: string | undefined; allowCommands: boolean; storePath: string | undefined; incrementalDerive?: boolean }> = []
  const err: string[] = []
  const deps: HubCliDeps = {
    env: {},
    fetch: async () => new Response('{}'),
    out: () => undefined,
    err: (line) => err.push(line),
    pid: 1,
    tmpRoot: '/nonexistent',
    now: () => new Date(0),
    newId: () => 'id',
    untilStopped: () => new Promise<void>(() => undefined),
    serve: async (options) => {
      served.push(options)
      return 0
    },
  }
  return hubCli(argv, deps).then((code) => ({ code, served, err: err.join('\n') }))
}

describe('hub serve flags (#2061, #2367)', () => {
  it('passes no relay flag by default, so serve resolves the default session file', async () => {
    const result = await run(['serve', '--port', '9001'])
    expect(result).toMatchObject({ code: 0, served: [{ port: 9001, relay: false, noRelay: false, relaySession: undefined }] })
  })

  // docketship#5177: setup on a machine without Tailscale binds the hub to every address so the LAN reaches it; the default stays loopback.
  it('passes --host through, leaves it undefined by default, and refuses --host with no value', async () => {
    expect((await run(['serve', '--port', '9001', '--host', '0.0.0.0'])).served[0]?.host).toBe('0.0.0.0')
    expect((await run(['serve'])).served[0]?.host).toBeUndefined()
    const bare = await run(['serve', '--host'])
    expect(bare.code).not.toBe(0)
    expect(bare.err).toContain('--host')
    expect(HUB_SERVE_USAGE).toContain('[--host <address>]')
  })

  it('refuses commands by default and allows them with --allow-commands', async () => {
    expect((await run(['serve'])).served[0]?.allowCommands).toBe(false)
    expect((await run(['serve', '--allow-commands'])).served[0]?.allowCommands).toBe(true)
  })

  it('passes --no-relay through', async () => {
    expect(await run(['serve', '--no-relay'])).toMatchObject({ code: 0, served: [{ relay: false, noRelay: true }] })
  })

  it('exits 2 for --no-relay with --relay or --relay-session and starts nothing', async () => {
    for (const argv of [['serve', '--no-relay', '--relay'], ['serve', '--no-relay', '--relay-session', '/tmp/s']]) {
      const result = await run(argv)
      expect(result.code).toBe(2)
      expect(result.served).toEqual([])
      expect(result.err).toContain('--no-relay')
    }
  })

  it('treats --relay-session alone as an override of the session path', async () => {
    expect(await run(['serve', '--relay-session', '/tmp/s'])).toMatchObject({ code: 0, served: [{ relay: true, relaySession: '/tmp/s' }] })
  })

  it('passes --relay with its own session path through', async () => {
    const result = await run(['serve', '--relay', '--relay-session', '/tmp/hub-relay-session'])
    expect(result).toMatchObject({ code: 0, served: [{ relay: true, relaySession: '/tmp/hub-relay-session' }] })
  })
})

describe('hub serve store flags (#2584 P2)', () => {
  it('leaves the store path to the state directory by default', async () => {
    expect((await run(['serve'])).served[0]).toMatchObject({ storePath: undefined })
  })

  it('passes --store-path through', async () => {
    expect((await run(['serve', '--store-path', '/tmp/hub.sqlite'])).served[0]).toMatchObject({ storePath: '/tmp/hub.sqlite' })
  })

  it('exits 2 for --store-path with no file, and for --store-path outside hub serve', async () => {
    expect((await run(['serve', '--store-path'])).code).toBe(2)
    for (const argv of [['get', '/api/system', '--store-path', '/tmp/x']]) {
      const result = await run(argv)
      expect(result.code).toBe(2)
      expect(result.err).toContain('belongs to hub serve')
    }
  })
})

describe('hub serve --incremental-derive (#2584 P4)', () => {
  it('is on by default, a no-op with the flag, and off with --no-incremental-derive', async () => {
    expect((await run(['serve'])).served[0]).toMatchObject({ incrementalDerive: true })
    expect((await run(['serve', '--incremental-derive'])).served[0]).toMatchObject({ incrementalDerive: true })
    expect((await run(['serve', '--no-incremental-derive'])).served[0]).toMatchObject({ incrementalDerive: false })
  })

  it('exits 2 outside hub serve', async () => {
    const result = await run(['get', '/api/system', '--incremental-derive'])
    expect(result.code).toBe(2)
    expect(result.err).toContain('belongs to hub serve')
  })
})

describe('hub serve retired store flags (docketship#5579)', () => {
  // The hub store is the only writer, so a hub with one always reads from it. A launch agent that still passes the old positive flags keeps starting.
  it('accepts --snapshot-from-store, --threads-from-store and --ledger-from-store as no-ops', async () => {
    const result = await run(['serve', '--snapshot-from-store', '--threads-from-store', '--ledger-from-store'])
    expect(result.code).toBe(0)
    expect(result.served).toHaveLength(1)
  })

  it('exits 2 for a --no- spelling, which no longer exists', async () => {
    for (const flag of ['--no-snapshot-from-store', '--no-threads-from-store', '--no-ledger-from-store']) expect((await run(['serve', flag])).code).toBe(2)
  })

  it('exits 2 outside hub serve', async () => {
    for (const flag of ['--snapshot-from-store', '--threads-from-store', '--ledger-from-store']) {
      const result = await run(['get', '/api/system', flag])
      expect(result.code).toBe(2)
      expect(result.err).toContain(`${flag} belongs to hub serve`)
    }
  })
})

describe('hub serve --state-url (#2634)', () => {
  it('is undefined by default and carries its value when given', async () => {
    expect((await run(['serve'])).served[0]).toMatchObject({ stateUrl: undefined })
    expect((await run(['serve', '--state-url', 'sqlite:/tmp/state.sqlite'])).served[0]).toMatchObject({ stateUrl: 'sqlite:/tmp/state.sqlite' })
  })

  it('exit 2 when the flag has no value', async () => {
    const result = await run(['serve', '--state-url'])
    expect(result.code).toBe(2)
    expect(result.err).toContain('--state-url needs a state store url')
  })

  it('exit 2 outside hub serve', async () => {
    const result = await run(['get', '/api/system', '--state-url', 'sqlite:/tmp/x'])
    expect(result.code).toBe(2)
    expect(result.err).toContain('--state-url belongs to hub serve')
  })

  it('exit 2 for --bridge-state-url: no bridge writes a store the hub copies from (#3899)', async () => {
    const result = await run(['serve', '--state-url', 'sqlite:/tmp/state.sqlite', '--bridge-state-url', 'sqlite:/tmp/bridge.sqlite'])
    expect(result.code).toBe(2)
    expect(result.err).toContain('unknown flag --bridge-state-url')
    expect(HUB_SERVE_USAGE).not.toContain('bridge-state-url')
  })
})

describe('hub relay-login (docketship#2367)', () => {
  it('signs the hub in to its own session file: no flag asks for the default path, --relay-session overrides it', async () => {
    const calls: Array<{ configPath: string | undefined; sessionPath: string | undefined }> = []
    const deps: HubCliDeps = {
      env: {}, fetch: async () => new Response('{}'), out: () => undefined, err: () => undefined, pid: 1, tmpRoot: '/nonexistent', now: () => new Date(0), newId: () => 'id',
      untilStopped: () => new Promise<void>(() => undefined),
      relayLogin: async (options) => {
        calls.push(options)
        return 0
      },
    }
    expect(await hubCli(['relay-login'], deps)).toBe(0)
    expect(await hubCli(['relay-login', '--config', '/tmp/c.json', '--relay-session', '/tmp/hub-sess'], deps)).toBe(0)
    expect(calls).toEqual([{ configPath: undefined, sessionPath: undefined }, { configPath: '/tmp/c.json', sessionPath: '/tmp/hub-sess' }])
  })
})
