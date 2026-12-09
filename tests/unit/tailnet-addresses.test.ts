import { describe, expect, it } from 'vitest'
import { tailnetAddressesOf } from '../../packages/agent/src/tailnet-addresses.js'

const v4 = (address: string, internal = false) => ({ family: 'IPv4', address, internal })

describe('tailnetAddressesOf', () => {
  it('keeps the IPv4 addresses in 100.64.0.0/10 and drops the rest', () => {
    expect(
      tailnetAddressesOf({
        en0: [v4('192.168.1.5'), { family: 'IPv6', address: 'fd7a:115c::1', internal: false }],
        utun4: [v4('100.101.102.103'), v4('100.63.255.255'), v4('100.128.0.1'), v4('100.64.0.1')],
        lo0: [v4('100.100.100.100', true)],
      }),
    ).toEqual(['100.101.102.103', '100.64.0.1'])
  })
})
