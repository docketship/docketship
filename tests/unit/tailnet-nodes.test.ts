import { describe, expect, it } from 'vitest'
import { healthUrls, parseTailnetStatus } from '../../src/core/tailnet-nodes.js'

// docketship#2423: the hosts and the domain that t3-health and `tailnet recover` probe come from `tailscale status --json`.

const status = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    BackendState: 'Running',
    MagicDNSSuffix: 'tail1234.ts.net',
    Self: { HostName: 'Delta-Mac', DNSName: 'delta.tail1234.ts.net.', OS: 'macOS', Online: true },
    Peer: {
      'nodekey:a': { HostName: 'alpha', DNSName: 'alpha.tail1234.ts.net.', OS: 'macOS', Online: true },
      'nodekey:b': { HostName: 'beta', DNSName: 'beta.tail1234.ts.net.', OS: 'linux', Online: false },
      'nodekey:p': { HostName: 'localhost', DNSName: 'phone.tail1234.ts.net.', OS: 'iOS', Online: true },
      'nodekey:q': { HostName: 'pixel', DNSName: 'pixel.tail1234.ts.net.', OS: 'android', Online: true },
      'nodekey:s': { HostName: 'friend', DNSName: 'friend.other.ts.net.', OS: 'linux', Online: true, ShareeNode: true },
    },
    ...extra,
  })

describe('parseTailnetStatus', () => {
  it('reads the domain, this machine and the peers that can run T3, lowercase, by DNSName label', () => {
    expect(parseTailnetStatus(status())).toEqual({
      domain: 'tail1234.ts.net',
      self: 'delta',
      peers: [
        { name: 'alpha', online: true },
        { name: 'beta', online: false },
      ],
    })
  })

  it('takes the domain from Self.DNSName when MagicDNSSuffix is missing', () => {
    const raw = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'delta.tail9.ts.net.' }, Peer: {} })
    expect(parseTailnetStatus(raw)?.domain).toBe('tail9.ts.net')
  })

  it('returns null for output that is not a status object', () => {
    expect(parseTailnetStatus('not json')).toBeNull()
    expect(parseTailnetStatus('[]')).toBeNull()
    expect(parseTailnetStatus('{}')).toBeNull()
  })

  it('builds the T3 health urls from a name and the domain: :3773 (t3 serve) first, then :3778 (the desktop app) (docketship#2664)', () => {
    expect(healthUrls('alpha', 'tail1234.ts.net')).toEqual(['https://alpha.tail1234.ts.net:3773/health', 'https://alpha.tail1234.ts.net:3778/health'])
  })
})
