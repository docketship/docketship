// #651: the addresses another device on the tailnet opens the picker at. Read-only: the bridge never creates or changes a `tailscale serve` mapping.
import { LOOPBACK_HOSTNAMES } from './loopback-guard.js'

interface TailnetAddress {
  /** `ip`: the tailnet IPv4 address (loads where a `*.ts.net` name does not resolve, e.g. Brave on iOS). `hostname`: the MagicDNS name. */
  kind: 'ip' | 'hostname'
  /** `http://<host>:<port>` for a plain TCP forward, `https://<hostname>:<port>` for a `tailscale serve --https` proxy; no path. The page adds `/?project=…`. */
  origin: string
}

export interface TailnetAccess {
  /**
   * `ready`: at least one address is listed. `tailscale-stopped`: `tailscale status` shows no running node. `no-serve-mapping`: no `tailscale serve`
   * TCP forward or HTTPS proxy reaches the bridge port. `host-not-allowed`: a mapping exists but `allowedHosts` lacks every host that would reach it.
   */
  state: 'ready' | 'tailscale-stopped' | 'no-serve-mapping' | 'host-not-allowed'
  bridgePort: number
  addresses: TailnetAddress[]
  /** Hosts of the mapping that the bridge would refuse (403) because `allowedHosts` lacks them. */
  missingAllowedHosts: string[]
}

export interface TailnetInputs {
  /** Parsed `tailscale status --json`; `null` when the command failed or printed no JSON. */
  status: unknown
  /** Parsed `tailscale serve status --json`; `null` when the command failed or printed no JSON. */
  serve: unknown
  bridgePort: number
  allowedHosts: readonly string[]
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** `Self.TailscaleIPs` and `Self.DNSName` of a running node; `null` when the node is not running. */
function selfOf(status: unknown): { ip: string | null; hostname: string | null } | null {
  if (!isRecord(status) || status.BackendState !== 'Running' || !isRecord(status.Self)) return null
  const ips = Array.isArray(status.Self.TailscaleIPs) ? status.Self.TailscaleIPs.filter((v): v is string => typeof v === 'string') : []
  const dns = typeof status.Self.DNSName === 'string' ? status.Self.DNSName.replace(/\.$/, '') : ''
  return { ip: ips.find((ip) => IPV4.test(ip)) ?? null, hostname: dns === '' ? null : dns }
}

/** The tailnet ports whose plain-TCP forward (no TLS termination) lands on the bridge port, ascending. */
function forwardPorts(serve: unknown, bridgePort: number): number[] {
  if (!isRecord(serve) || !isRecord(serve.TCP)) return []
  const ports: number[] = []
  for (const [port, handler] of Object.entries(serve.TCP)) {
    if (!isRecord(handler) || typeof handler.TCPForward !== 'string' || handler.TerminateTLS !== undefined) continue
    const target = /^(.*):(\d+)$/.exec(handler.TCPForward)
    if (target !== null && LOOPBACK_HOSTNAMES.has(target[1] ?? '') && Number(target[2]) === bridgePort && /^\d+$/.test(port)) ports.push(Number(port))
  }
  return ports.sort((a, b) => a - b)
}

/** The tailnet ports whose `tailscale serve --https` web handler for `hostname` proxies `/` to the bridge port, ascending. */
function httpsPorts(serve: unknown, hostname: string | null, bridgePort: number): number[] {
  if (hostname === null || !isRecord(serve) || !isRecord(serve.TCP) || !isRecord(serve.Web)) return []
  const ports: number[] = []
  for (const [port, handler] of Object.entries(serve.TCP)) {
    if (!isRecord(handler) || handler.HTTPS !== true || !/^\d+$/.test(port)) continue
    const web = serve.Web[`${hostname}:${port}`]
    const root = isRecord(web) && isRecord(web.Handlers) ? web.Handlers['/'] : undefined
    const target = isRecord(root) && typeof root.Proxy === 'string' ? /^https?:\/\/([^/:]+):(\d+)\/?$/.exec(root.Proxy) : null
    if (target !== null && LOOPBACK_HOSTNAMES.has(target[1] ?? '') && Number(target[2]) === bridgePort) ports.push(Number(port))
  }
  return ports.sort((a, b) => a - b)
}

export function buildTailnetAccess({ status, serve, bridgePort, allowedHosts }: TailnetInputs): TailnetAccess {
  const empty = { bridgePort, addresses: [], missingAllowedHosts: [] }
  const self = selfOf(status)
  if (self === null) return { state: 'tailscale-stopped', ...empty }
  const ports = forwardPorts(serve, bridgePort)
  const secure = httpsPorts(serve, self.hostname, bridgePort)
  if (ports.length === 0 && secure.length === 0) return { state: 'no-serve-mapping', ...empty }

  const allowed = new Set(allowedHosts.map((h) => h.toLowerCase()))
  const hosts: { kind: TailnetAddress['kind']; host: string }[] = []
  if (self.ip !== null) hosts.push({ kind: 'ip', host: self.ip })
  if (self.hostname !== null) hosts.push({ kind: 'hostname', host: self.hostname })

  // The tailnet certificate names the MagicDNS host, so an HTTPS proxy is listed under the hostname only.
  const httpsHosts = self.hostname === null ? [] : [{ kind: 'hostname' as const, host: self.hostname }]
  const isAllowed = ({ host }: { host: string }): boolean => allowed.has(host.toLowerCase())
  const addresses = [
    ...(ports.length === 0 ? [] : hosts).filter(isAllowed).flatMap(({ kind, host }) => ports.map((port) => ({ kind, origin: `http://${host}:${port}` }))),
    ...httpsHosts.filter(isAllowed).flatMap(({ kind, host }) => secure.map((port) => ({ kind, origin: `https://${host}:${port}` }))),
  ]
  const missingAllowedHosts = (ports.length === 0 ? httpsHosts : hosts).filter((h) => !isAllowed(h)).map(({ host }) => host)
  return { state: addresses.length === 0 ? 'host-not-allowed' : 'ready', bridgePort, addresses, missingAllowedHosts }
}

export interface TailnetReader {
  /** Runs `tailscale <args>` and resolves its stdout; rejects when the command fails. */
  run(args: readonly string[]): Promise<string>
  bridgePort: number
  allowedHosts: readonly string[]
}

async function readJson(run: TailnetReader['run'], args: readonly string[]): Promise<unknown> {
  try {
    return JSON.parse(await run(args)) as unknown
  } catch {
    return null
  }
}

export async function readTailnetAccess({ run, bridgePort, allowedHosts }: TailnetReader): Promise<TailnetAccess> {
  const [status, serve] = await Promise.all([readJson(run, ['status', '--json']), readJson(run, ['serve', 'status', '--json'])])
  return buildTailnetAccess({ status, serve, bridgePort, allowedHosts })
}

/**
 * The local port the picker page is served on: the hub's port when `hub` (the URL the agent reports to) is a loopback address, since the hub
 * serves the page; else `fallback`, the configured port. The bridge that once served the page on `config.port` is gone (#2368).
 */
export function pickerPort(hub: string, fallback: number): number {
  let url: URL
  try {
    url = new URL(hub)
  } catch {
    return fallback
  }
  return LOOPBACK_HOSTNAMES.has(url.hostname) && url.port !== '' ? Number(url.port) : fallback
}
