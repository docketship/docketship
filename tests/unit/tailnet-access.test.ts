// #651: the Settings view lists the addresses another device on the tailnet opens the picker at.
import { describe, expect, it } from 'vitest'
import { buildTailnetAccess, pickerPort, readTailnetAccess } from '../../src/host/tailnet-access.js'

const IP = '100.122.199.85'
const HOST = 'beta.tailnet-example.ts.net'

const running = { BackendState: 'Running', Self: { DNSName: `${HOST}.`, TailscaleIPs: [IP, 'fd7a:115c:a1e0::6d01:c78f'] } }
// The shape `tailscale serve status --json` prints on this Mac: 8975 forwards plain TCP to the bridge, 8976 is an HTTPS web proxy to it.
const serve = {
  TCP: { '8974': { HTTPS: true }, '8975': { TCPForward: '127.0.0.1:8974' }, '8976': { HTTPS: true } },
  Web: { [`${HOST}:8976`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8974' } } } },
}
const base = { status: running, serve, bridgePort: 8974, allowedHosts: [IP, HOST] }

describe('buildTailnetAccess', () => {
  it('lists the tailnet IPv4 form first and the hostname form second, both on the TCP-forward port', () => {
    const access = buildTailnetAccess(base)
    expect(access.state).toBe('ready')
    expect(access.addresses.slice(0, 2)).toEqual([
      { kind: 'ip', origin: `http://${IP}:8975` },
      { kind: 'hostname', origin: `http://${HOST}:8975` },
    ])
    expect(access.missingAllowedHosts).toEqual([])
  })

  it('shows no address when Tailscale is not running', () => {
    expect(buildTailnetAccess({ ...base, status: { ...running, BackendState: 'Stopped' } })).toMatchObject({ state: 'tailscale-stopped', addresses: [] })
  })

  it('shows no address when `tailscale status` printed nothing (not installed, or the daemon is down)', () => {
    expect(buildTailnetAccess({ ...base, status: null })).toMatchObject({ state: 'tailscale-stopped', addresses: [] })
  })

  it('shows no address when no serve mapping forwards to the bridge port', () => {
    const elsewhere = { TCP: { '8975': { TCPForward: '127.0.0.1:9999' } } }
    expect(buildTailnetAccess({ ...base, serve: elsewhere })).toMatchObject({ state: 'no-serve-mapping', addresses: [] })
    expect(buildTailnetAccess({ ...base, serve: {} })).toMatchObject({ state: 'no-serve-mapping', addresses: [] })
    expect(buildTailnetAccess({ ...base, serve: null })).toMatchObject({ state: 'no-serve-mapping', addresses: [] })
  })

  it('lists an HTTPS web mapping as the https hostname address only, since the tailnet certificate names the host and not the IP', () => {
    const httpsOnly = { TCP: { '8976': { HTTPS: true } }, Web: serve.Web }
    expect(buildTailnetAccess({ ...base, serve: httpsOnly })).toMatchObject({ state: 'ready', addresses: [{ kind: 'hostname', origin: `https://${HOST}:8976` }] })
  })

  it('lists the HTTPS address after the plain TCP ones when both reach the port', () => {
    expect(buildTailnetAccess(base).addresses.map((a) => a.origin)).toEqual([`http://${IP}:8975`, `http://${HOST}:8975`, `https://${HOST}:8976`])
  })

  it('does not count an HTTPS web mapping whose proxy targets another port', () => {
    const other = { TCP: { '8976': { HTTPS: true } }, Web: { [`${HOST}:8976`]: { Handlers: { '/': { Proxy: 'http://localhost:9999' } } } } }
    expect(buildTailnetAccess({ ...base, serve: other })).toMatchObject({ state: 'no-serve-mapping', addresses: [] })
  })

  it('does not count a TCP forward that terminates TLS', () => {
    const tls = { TCP: { '8975': { TCPForward: '127.0.0.1:8974', TerminateTLS: HOST } } }
    expect(buildTailnetAccess({ ...base, serve: tls })).toMatchObject({ state: 'no-serve-mapping', addresses: [] })
  })

  it('withholds an IP address that allowedHosts lacks and names it, keeping the hostname form', () => {
    const access = buildTailnetAccess({ ...base, allowedHosts: [HOST] })
    expect(access.state).toBe('ready')
    expect(access.addresses).toEqual([{ kind: 'hostname', origin: `http://${HOST}:8975` }, { kind: 'hostname', origin: `https://${HOST}:8976` }])
    expect(access.missingAllowedHosts).toEqual([IP])
  })

  it('is host-not-allowed with no address when allowedHosts lacks every host', () => {
    const access = buildTailnetAccess({ ...base, allowedHosts: [] })
    expect(access).toMatchObject({ state: 'host-not-allowed', addresses: [], missingAllowedHosts: [IP, HOST] })
  })

  it('matches allowedHosts without regard to case', () => {
    expect(buildTailnetAccess({ ...base, allowedHosts: [IP, HOST.toUpperCase()] }).addresses).toHaveLength(3)
  })
})

describe('readTailnetAccess', () => {
  const runner = (outputs: Record<string, string | Error>) => async (args: readonly string[]): Promise<string> => {
    const out = outputs[args.join(' ')]
    if (out === undefined || out instanceof Error) throw out ?? new Error(`unexpected ${args.join(' ')}`)
    return out
  }

  it('reads `tailscale status --json` and `tailscale serve status --json`', async () => {
    const run = runner({ 'status --json': JSON.stringify(running), 'serve status --json': JSON.stringify(serve) })
    const access = await readTailnetAccess({ run, bridgePort: 8974, allowedHosts: [IP, HOST] })
    expect(access.addresses.map((a) => a.origin)).toEqual([`http://${IP}:8975`, `http://${HOST}:8975`, `https://${HOST}:8976`])
  })

  it('reports Tailscale stopped when the status command fails', async () => {
    const run = runner({ 'status --json': new Error('spawn tailscale ENOENT'), 'serve status --json': JSON.stringify(serve) })
    expect(await readTailnetAccess({ run, bridgePort: 8974, allowedHosts: [IP, HOST] })).toMatchObject({ state: 'tailscale-stopped', addresses: [] })
  })

  it('reports no mapping when the serve command prints text that is not JSON', async () => {
    const run = runner({ 'status --json': JSON.stringify(running), 'serve status --json': 'No serve config' })
    expect(await readTailnetAccess({ run, bridgePort: 8974, allowedHosts: [IP, HOST] })).toMatchObject({ state: 'no-serve-mapping', addresses: [] })
  })
})

describe('pickerPort', () => {
  it('is the hub port when the agent reports to a hub on this machine, since the hub serves the picker page', () => {
    expect(pickerPort('http://127.0.0.1:8977', 8974)).toBe(8977)
    expect(pickerPort('ws://localhost:8977/agent', 8974)).toBe(8977)
  })

  it('keeps the configured port for a hub on another machine, or a hub URL with no port', () => {
    expect(pickerPort('https://hub-mac.tailnet-example.ts.net:8977', 8974)).toBe(8974)
    expect(pickerPort('http://127.0.0.1', 8974)).toBe(8974)
    expect(pickerPort('not a url', 8974)).toBe(8974)
  })
})
