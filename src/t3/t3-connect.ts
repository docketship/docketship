import { createHash, createPrivateKey, randomUUID, sign } from 'node:crypto'
import { z } from 'zod'
import type { T3ConnectConfig } from '../config/config.js'
import type { Fetch } from '../ports/types.js'
import { createT3Client, type T3Client } from './client.js'
import type { EnvironmentClient } from './environments.js'

import { errorMessage } from '../util/errors.js'
// docketship#1342 (epic #961 story 6): T3 Connect (`https://relay.t3.codes`) lists the environments linked to an account and mints a short-lived credential
// for each. The relay wants a DPoP-bound access token: `authorization: DPoP <token>` plus a `dpop` proof JWT signed with the key the token is bound to.
// The shapes below are the ones T3 0.1.5's own client declares (`GET /v1/environments`, `POST /v1/environments/:environmentId/connect`).

const ListSchema = z.object({
  environments: z.array(z.object({ environmentId: z.string(), label: z.string(), endpoint: z.object({ httpBaseUrl: z.string() }) })),
})
const ConnectSchema = z.object({ credential: z.string(), expiresAt: z.string(), endpoint: z.object({ httpBaseUrl: z.string() }) })
const PrivateJwkSchema = z.object({ kty: z.literal('EC'), crv: z.literal('P-256'), x: z.string(), y: z.string(), d: z.string() })

interface ConnectedEnvironment {
  environmentId: string
  label: string
  httpBaseUrl: string
  credential: string
  expiresAt: number
}

interface T3ConnectClient {
  /** The environments linked to the account, each with a credential minted just now. */
  environments(): Promise<ConnectedEnvironment[]>
}

const b64url = (value: Buffer | string): string => Buffer.from(value).toString('base64url')

/** A T3 Connect client for one account. Throws when `privateKeyJson` is not an ES256 (P-256) private JWK. */
function createT3ConnectClient(opts: { origin: string; accessToken: string; privateKeyJson: string; fetch: Fetch; now: () => number }): T3ConnectClient {
  const jwk = PrivateJwkSchema.parse(JSON.parse(opts.privateKeyJson))
  const key = createPrivateKey({ key: jwk, format: 'jwk' })
  const publicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }
  // RFC 7638: the SHA-256 of the public JWK's required members in lexicographic order.
  const thumbprint = b64url(createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest())
  const origin = opts.origin.replace(/\/+$/, '')

  const proof = (method: string, path: string): string => {
    const header = b64url(JSON.stringify({ typ: 'dpop+jwt', alg: 'ES256', jwk: publicJwk }))
    const payload = b64url(JSON.stringify({ jti: randomUUID(), htm: method, htu: `${origin}${path}`, iat: Math.floor(opts.now() / 1000), ath: b64url(createHash('sha256').update(opts.accessToken).digest()) }))
    return `${header}.${payload}.${b64url(sign('sha256', Buffer.from(`${header}.${payload}`), { key, dsaEncoding: 'ieee-p1363' }))}`
  }

  const call = async <T>(schema: z.ZodType<T>, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
    const res = await opts.fetch(`${origin}${path}`, {
      method,
      headers: { authorization: `DPoP ${opts.accessToken}`, dpop: proof(method, path), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}`)
    return schema.parse(await res.json())
  }

  return {
    async environments() {
      const listed = await call(ListSchema, 'GET', '/v1/environments')
      const settled = await Promise.allSettled(
        listed.environments.map(async (e) => {
          const minted = await call(ConnectSchema, 'POST', `/v1/environments/${encodeURIComponent(e.environmentId)}/connect`, { clientProofKeyThumbprint: thumbprint })
          return { environmentId: e.environmentId, label: e.label, httpBaseUrl: minted.endpoint.httpBaseUrl, credential: minted.credential, expiresAt: Date.parse(minted.expiresAt) }
        }),
      )
      const connected: ConnectedEnvironment[] = []
      for (const [index, result] of settled.entries()) {
        if (result.status === 'fulfilled') connected.push(result.value)
        else throw new Error(`environment ${listed.environments[index]?.environmentId ?? '?'}: ${errorMessage(result.reason)}`)
      }
      return connected
    },
  }
}

/** The T3 client of each connected environment; its id is `connect-<environmentId>`, so it cannot collide with a `config.environments` id. */
function clientsOf(connected: readonly ConnectedEnvironment[], factory: (opts: { baseUrl: string; token: string }) => T3Client): EnvironmentClient[] {
  return connected.map((e) => ({ id: `connect-${e.environmentId}`, label: e.label, t3Url: e.httpBaseUrl, client: factory({ baseUrl: e.httpBaseUrl, token: e.credential }) }))
}

/**
 * docketship#1376: the environments linked to the T3 Connect account, each with a credential minted just now, for a one-off read such as `docketship explain`.
 * Throws when the token or key variable is unset, the key is no ES256 JWK, or the relay does not answer; no message carries the token, the key or a credential.
 */
export async function readT3ConnectEnvironments(deps: { config: T3ConnectConfig; env: NodeJS.ProcessEnv; fetch: Fetch; now?: () => number; factory?: (opts: { baseUrl: string; token: string }) => T3Client }): Promise<EnvironmentClient[]> {
  const { config, env } = deps
  const accessToken = env[config.accessTokenEnv]
  const privateKeyJson = env[config.dpopKeyEnv]
  if (accessToken === undefined || accessToken === '' || privateKeyJson === undefined || privateKeyJson === '') throw new Error(`${config.accessTokenEnv} or ${config.dpopKeyEnv} is unset or empty`)
  let client: T3ConnectClient
  try {
    client = createT3ConnectClient({ origin: config.origin, accessToken, privateKeyJson, fetch: deps.fetch, now: deps.now ?? Date.now })
  } catch {
    // A JSON.parse message quotes the start of the text it could not parse, which here is the key.
    throw new Error(`${config.dpopKeyEnv} is not an ES256 private JWK`)
  }
  const connected = await client.environments().catch((error: unknown) => {
    const message = errorMessage(error)
    throw new Error([accessToken, privateKeyJson].reduce((text, secret) => text.replaceAll(secret, '***'), message))
  })
  return clientsOf(connected, deps.factory ?? ((o) => createT3Client(o)))
}

