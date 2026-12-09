// #3299: what the owner signs in with besides the hub token: passkeys (WebAuthn, checked against `hub.origin`) and one password (scrypt hash). The hub keeps both in its state store.
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/server'
import { decodeClientDataJSON, isoBase64URL } from '@simplewebauthn/server/helpers'
import { z } from 'zod'
import type { StateStore } from '../../../src/state/state-store.ts'

type CredentialStore = Pick<StateStore, 'get' | 'set' | 'putRecords' | 'getAllRecords'>

/** The store key of the password hash: `scrypt$<N>$<r>$<p>$<salt hex>$<hash hex>`. */
const PASSWORD_KEY = 'page:password'
/** The record set of registered passkeys, keyed by credential id (base64url). */
const PASSKEYS_SET = 'page-passkeys'
export const PASSWORD_MIN_LENGTH = 12
/** A longer password is refused before scrypt runs, so a request cannot make the hub hash megabytes. */
const PASSWORD_MAX_LENGTH = 256
const SCRYPT = { N: 16384, r: 8, p: 1, keyLength: 64 } as const
/** A challenge answers once and lives this long. */
const CHALLENGE_TTL_MS = 5 * 60_000
/** Pending challenges are held in memory; past this many, the oldest are dropped. */
const CHALLENGES_MAX = 200
const RP_NAME = 'docketship hub'
/** The hub has one owner, so every passkey belongs to one fixed, non-identifying user handle. */
const USER_HANDLE = new TextEncoder().encode('docketship-owner')

interface PasskeyRecord {
  /** The public key, base64url of its COSE encoding. */
  publicKey: string
  counter: number
  transports: string[]
  createdAt: string
  lastUsedAt: string | null
}

const isPasskeyRecord = (value: unknown): value is PasskeyRecord =>
  typeof value === 'object' && value !== null && 'publicKey' in value && typeof value.publicKey === 'string' && 'counter' in value && typeof value.counter === 'number' && 'transports' in value && Array.isArray(value.transports)
  && 'createdAt' in value && typeof value.createdAt === 'string' && 'lastUsedAt' in value && (value.lastUsedAt === null || typeof value.lastUsedAt === 'string')

/** The JSON a browser sends after `navigator.credentials.create`. A response that does not match this shape is a 400 before any crypto runs. */
export const RegistrationResponseSchema = z.object({
  id: z.string().min(1),
  rawId: z.string().min(1),
  type: z.literal('public-key'),
  response: z.object({ clientDataJSON: z.string().min(1), attestationObject: z.string().min(1), transports: z.array(z.string()).optional() }).passthrough(),
  clientExtensionResults: z.record(z.string(), z.unknown()),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
})

/** The JSON a browser sends after `navigator.credentials.get`. */
export const AuthenticationResponseSchema = z.object({
  id: z.string().min(1),
  rawId: z.string().min(1),
  type: z.literal('public-key'),
  response: z.object({ clientDataJSON: z.string().min(1), authenticatorData: z.string().min(1), signature: z.string().min(1), userHandle: z.string().optional() }).passthrough(),
  clientExtensionResults: z.record(z.string(), z.unknown()),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
})

export type RegistrationResponse = z.infer<typeof RegistrationResponseSchema>
export type AuthenticationResponse = z.infer<typeof AuthenticationResponseSchema>

const scryptAsync = (password: string, salt: Buffer, keyLength: number, options: { N: number; r: number; p: number }): Promise<Buffer> =>
  new Promise((resolve, reject) => scrypt(password, salt, keyLength, options, (error, key) => (error === null ? resolve(key) : reject(error))))

const hashPassword = async (password: string): Promise<string> => {
  const salt = randomBytes(16)
  const key = await scryptAsync(password, salt, SCRYPT.keyLength, SCRYPT)
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('hex'), key.toString('hex')].join('$')
}

/** A hash of a password nobody holds, checked when none is set so a sign-in takes as long either way. */
const DECOY = hashPassword(randomBytes(16).toString('hex'))

const passwordMatches = async (password: string, stored: string): Promise<boolean> => {
  const [scheme, n, r, p, salt, hash] = stored.split('$')
  if (scheme !== 'scrypt' || salt === undefined || hash === undefined) return false
  const parameters = { N: Number(n), r: Number(r), p: Number(p) }
  if (![parameters.N, parameters.r, parameters.p].every((value) => Number.isInteger(value) && value > 0)) return false
  const expected = Buffer.from(hash, 'hex')
  const given = await scryptAsync(password, Buffer.from(salt, 'hex'), expected.length, parameters)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** The base64url `challenge` a response's clientDataJSON carries, or undefined when it does not decode. */
const challengeOf = (clientDataJSON: string): string | undefined => {
  try {
    const { challenge } = decodeClientDataJSON(clientDataJSON)
    return typeof challenge === 'string' ? challenge : undefined
  } catch {
    return undefined
  }
}

/** The relying-party ID of `origin`: its host name. */
const rpIdOf = (origin: string): string => new URL(origin).hostname

/**
 * `origin` is `hub.origin` (for example `https://hub.example.com:8977`); without it the passkey methods answer `undefined` and the password still works.
 * Every passkey check passes `origin` as the expected origin and its host name as the expected relying-party ID; the request's own `Host` and `Origin` headers never decide either.
 */
export const createPageCredentials = (store: CredentialStore, origin: string | undefined, now: () => number = Date.now) => {
  if (origin !== undefined && new URL(origin).origin !== origin) throw new Error(`hub.origin must be an origin with no path: ${origin}`)
  const rpID = origin === undefined ? undefined : rpIdOf(origin)
  const challenges = new Map<string, { kind: 'register' | 'login'; expiresAt: number }>()
  const remember = (challenge: string, kind: 'register' | 'login'): void => {
    for (const [held, entry] of challenges) if (entry.expiresAt <= now()) challenges.delete(held)
    while (challenges.size >= CHALLENGES_MAX) {
      const oldest = challenges.keys().next().value
      if (oldest === undefined) break
      challenges.delete(oldest)
    }
    challenges.set(challenge, { kind, expiresAt: now() + CHALLENGE_TTL_MS })
  }
  /** Spends a challenge: true once for a live one of `kind`, false for an unknown, spent, expired or other-kind one. */
  const spend = (challenge: string | undefined, kind: 'register' | 'login'): boolean => {
    if (challenge === undefined) return false
    const entry = challenges.get(challenge)
    challenges.delete(challenge)
    return entry !== undefined && entry.kind === kind && entry.expiresAt > now()
  }
  const passkeys = async (): Promise<Map<string, PasskeyRecord>> => {
    const all = await store.getAllRecords(PASSKEYS_SET)
    return new Map(Object.entries(all).flatMap(([id, record]) => (isPasskeyRecord(record) ? [[id, record] as const] : [])))
  }
  return {
    /** The host name passkeys are bound to, or undefined when `hub.origin` is unset. */
    rpID,
    origin,
    async hasPassword(): Promise<boolean> {
      const stored = await store.get(PASSWORD_KEY)
      return typeof stored === 'string' && stored !== ''
    },
    /** Stores the scrypt hash of `password`, replacing any earlier one. The caller checks the length first (`PASSWORD_MIN_LENGTH`). */
    async setPassword(password: string): Promise<void> {
      await store.set(PASSWORD_KEY, await hashPassword(password))
    },
    async checkPassword(password: string): Promise<boolean> {
      const stored = await store.get(PASSWORD_KEY)
      const real = typeof stored === 'string' && stored !== ''
      if (password.length > PASSWORD_MAX_LENGTH) return false
      const matched = await passwordMatches(password, real ? stored : await DECOY)
      return real && matched
    },
    async passkeyCount(): Promise<number> {
      return (await passkeys()).size
    },
    /** Options for `navigator.credentials.create`, or undefined when `hub.origin` is unset. */
    async registrationOptions(): Promise<PublicKeyCredentialCreationOptionsJSON | undefined> {
      if (rpID === undefined) return undefined
      const held = await passkeys()
      const options = await generateRegistrationOptions({
        rpName: RP_NAME,
        rpID,
        userName: 'owner',
        userID: USER_HANDLE,
        attestationType: 'none',
        excludeCredentials: [...held].map(([id, record]) => ({ id, transports: record.transports })),
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      })
      remember(options.challenge, 'register')
      return options
    },
    /** Verifies a registration against `hub.origin` and stores the passkey. False for a response that fails; throws when `hub.origin` is unset. */
    async register(response: RegistrationResponse): Promise<boolean> {
      if (origin === undefined || rpID === undefined) throw new Error('hub.origin is not configured')
      const challenge = challengeOf(response.response.clientDataJSON)
      if (!spend(challenge, 'register') || challenge === undefined) return false
      try {
        const verified = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true })
        if (!verified.verified) return false
        const { credential } = verified.registrationInfo
        const at = new Date(now()).toISOString()
        const record: PasskeyRecord = { publicKey: isoBase64URL.fromBuffer(credential.publicKey), counter: credential.counter, transports: credential.transports ?? [], createdAt: at, lastUsedAt: null }
        await store.putRecords(PASSKEYS_SET, { [credential.id]: record })
        return true
      } catch {
        return false
      }
    },
    /** Options for `navigator.credentials.get` listing the registered passkeys, or undefined when `hub.origin` is unset or none is registered. */
    async authenticationOptions(): Promise<PublicKeyCredentialRequestOptionsJSON | undefined> {
      if (rpID === undefined) return undefined
      const held = await passkeys()
      if (held.size === 0) return undefined
      const options = await generateAuthenticationOptions({ rpID, allowCredentials: [...held].map(([id, record]) => ({ id, transports: record.transports })), userVerification: 'required' })
      remember(options.challenge, 'login')
      return options
    },
    /** True when `response` is a fresh assertion by a registered passkey, made for `hub.origin`. The challenge is spent whether or not it verifies. */
    async verifyLogin(response: AuthenticationResponse): Promise<boolean> {
      if (origin === undefined || rpID === undefined) return false
      const challenge = challengeOf(response.response.clientDataJSON)
      if (!spend(challenge, 'login') || challenge === undefined) return false
      const record = (await passkeys()).get(response.id)
      if (record === undefined) return false
      try {
        const verified = await verifyAuthenticationResponse({
          response,
          expectedChallenge: challenge,
          expectedOrigin: origin,
          expectedRPID: rpID,
          credential: { id: response.id, publicKey: isoBase64URL.toBuffer(record.publicKey), counter: record.counter, transports: record.transports },
          requireUserVerification: true,
        })
        if (!verified.verified) return false
        await store.putRecords(PASSKEYS_SET, { [response.id]: { ...record, counter: verified.authenticationInfo.newCounter, lastUsedAt: new Date(now()).toISOString() } satisfies PasskeyRecord })
        return true
      } catch {
        return false
      }
    },
  }
}

export type PageCredentials = ReturnType<typeof createPageCredentials>
