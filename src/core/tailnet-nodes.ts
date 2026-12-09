// docketship#2423: the hosts and the domain that t3-health and `docketship tailnet recover` probe come from `tailscale status --json`. No I/O.

/** The ports a node's T3 answers `/health` on, in probe order: `t3 serve` (and a `tailscale serve` rule) on 3773, the T3 desktop app on 3778 (Mini). One list for every node; a node answers on one of them. */
const T3_PORTS: readonly number[] = [3773, 3778]

interface TailnetNode {
  /** The first label of the node's `DNSName`, lowercase. */
  name: string
  /** `Online` from the control plane; a node that omits it counts as online. */
  online: boolean
}

export interface TailnetNodes {
  /** The MagicDNS suffix (`<tailnet>.ts.net`), or `null` when the status names none. */
  domain: string | null
  /** This machine's name, or `null` when the status has no `Self`. */
  self: string | null
  /** Peers that can run a T3 server: phones (`iOS`, `android`) and shared nodes (`ShareeNode`) are left out. */
  peers: TailnetNode[]
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The first label of a `DNSName` (the tailnet name); the OS `HostName` differs for some nodes (the iPhone reports `localhost`). */
function nodeName(node: Record<string, unknown>): string | null {
  const dns = typeof node.DNSName === 'string' ? (node.DNSName.split('.')[0] ?? '') : ''
  const host = typeof node.HostName === 'string' ? node.HostName : ''
  const name = dns !== '' ? dns : host
  return name === '' ? null : name.toLowerCase()
}

function domainOf(status: Record<string, unknown>, self: Record<string, unknown> | null): string | null {
  const suffix = isRecord(status.CurrentTailnet) ? status.CurrentTailnet.MagicDNSSuffix : status.MagicDNSSuffix
  if (typeof suffix === 'string' && suffix !== '') return suffix.replace(/\.$/, '')
  const dns = self !== null && typeof self.DNSName === 'string' ? self.DNSName : ''
  const rest = dns.split('.').slice(1).join('.').replace(/\.$/, '')
  return rest === '' ? null : rest
}

const runsT3 = (peer: Record<string, unknown>): boolean => peer.OS !== 'iOS' && peer.OS !== 'android' && peer.ShareeNode !== true

/** The nodes of `tailscale status --json` output; `null` when the text is not a status object. */
export function parseTailnetStatus(raw: string): TailnetNodes | null {
  let status: unknown
  try {
    status = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(status) || typeof status.BackendState !== 'string') return null
  const self = isRecord(status.Self) ? status.Self : null
  const peers: TailnetNode[] = []
  if (isRecord(status.Peer)) {
    for (const peer of Object.values(status.Peer)) {
      if (!isRecord(peer) || !runsT3(peer)) continue
      const name = nodeName(peer)
      if (name !== null) peers.push({ name, online: peer.Online !== false })
    }
  }
  return { domain: domainOf(status, self), self: self === null ? null : nodeName(self), peers }
}

/** The T3 health urls of one node, one per port in `T3_PORTS`. */
export const healthUrls = (name: string, domain: string): string[] => T3_PORTS.map((port) => `https://${name}.${domain}:${port}/health`)
