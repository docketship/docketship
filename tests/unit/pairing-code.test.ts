// docketship#2346: a pairing code carries the hub's URL and a one-time secret, so `npx docketship join <code>` needs no second argument.
import { describe, expect, it } from 'vitest'
import { decodePairingCode, encodePairingCode } from '../../src/core/pairing-code.js'

const SECRET = 'q7c2k9m4x8v1b5n3d6f0h2j4'

describe('pairing code', () => {
  it.each([
    ['a LAN address', 'http://192.168.1.20:8977'],
    ['a tailnet name', 'https://alpha.tailnet-example.ts.net:8977'],
    ['public HTTPS', 'https://hub.example.com'],
    ['public HTTPS with a path', 'https://example.com/docketship'],
  ])('round-trips the hub URL of %s', (_name, hubUrl) => {
    const code = encodePairingCode(hubUrl, SECRET)
    expect(decodePairingCode(code)).toEqual({ ok: true, hubUrl, secret: SECRET })
  })

  it('has no characters a shell or a chat client splits on', () => {
    expect(encodePairingCode('https://alpha.tailnet-example.ts.net:8977/x?y=1', SECRET)).toMatch(/^dsp1\.[A-Za-z0-9_-]+\.[a-z0-9]+$/)
  })

  it('drops a trailing slash so the hub URL and the redeem path join cleanly', () => {
    expect(decodePairingCode(encodePairingCode('https://hub.example.com/', SECRET))).toEqual({ ok: true, hubUrl: 'https://hub.example.com', secret: SECRET })
  })

  it.each([
    ['an empty string', ''],
    ['no prefix', 'abc.def'],
    ['a wrong prefix', 'dsp9.aHR0cDovL2E.abc'],
    ['no secret', 'dsp1.aHR0cDovL2E'],
    ['a URL that is not http or https', `dsp1.${Buffer.from('ftp://hub.example.com').toString('base64url')}.${SECRET}`],
    ['a URL that does not parse', `dsp1.${Buffer.from('not a url').toString('base64url')}.${SECRET}`],
  ])('refuses %s with a message that says how to get a new code', (_name, code) => {
    const result = decodePairingCode(code)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.message).toContain('Issue a code')
      expect(result.message).toContain('This machine')
      expect(result.message).not.toContain('Add a machine')
    }
  })
})
