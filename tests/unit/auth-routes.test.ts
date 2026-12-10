// #3300: `packages/hub/src/auth-routes.ts` is the one table that maps each credential kind to its routes.
// A route the hub registers and the table omits fails here, so a new route cannot ship open to every credential.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { AUTH_ROUTES, credentialsFor, renderSecurityDoc, routeKey } from '../../packages/hub/src/auth-routes.ts'
import { declaredMethods, declaredServices } from '../../packages/hub/src/schemas.ts'

const registered = (): string[] => declaredServices().flatMap((service) => declaredMethods(service).map((method) => routeKey(service, method)))

describe('the credential table (#3300)', () => {
  it('lists every route the hub registers', () => {
    const missing = registered().filter((key) => !(key in AUTH_ROUTES))
    expect(missing, `routes the hub registers and auth-routes.ts omits: ${missing.join(', ')}`).toEqual([])
  })

  it('lists no route the hub does not register', () => {
    const known = new Set(registered())
    const stale = Object.keys(AUTH_ROUTES).filter((key) => !known.has(key))
    expect(stale, `auth-routes.ts rows with no registered route: ${stale.join(', ')}`).toEqual([])
  })

  it('never lists an API token on a hub-credential route', () => {
    for (const key of ['api-tokens:create', 'api-tokens:find', 'api-tokens:revoke', 'machines:revoke', 'sessions:revoke', 'system:revoke']) {
      expect(credentialsFor(key), key).not.toContain('api-read')
      expect(credentialsFor(key), key).not.toContain('api-write')
    }
  })

  // docketship#21: `join` writes a named `write` token since docketship#3, and that token opens /agent-link, so it is a machine's credential.
  it('lets a write token and a machine token reach the installation token route, and no read token or session', () => {
    expect([...credentialsFor('repos/:owner/:name:token')].sort()).toEqual(['api-write', 'machine'])
  })

  it('gives a read token no verb and no write', () => {
    const open = Object.entries(AUTH_ROUTES).filter(([key, kinds]) => kinds.includes('api-read') && !/:(find|get)$/.test(key))
    expect(open.map(([key]) => key)).toEqual([])
  })

  it('names every credential kind of a route in docs/security.md, generated from the table', () => {
    expect(readFileSync(new URL('../../docs/security.md', import.meta.url), 'utf8')).toBe(renderSecurityDoc())
  })
})
