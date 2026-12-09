// docketship#2346: one-time pairing codes. The setup page's Issue a code (This machine section) issues a code that lives 15 minutes; `npx docketship join <code>` redeems it once for an agent token that belongs to that machine alone (#3154).
// Codes live in this process's memory: a hub restart drops the pending ones and the user presses the button again. A used or expired code stays on record for an hour, so the refusal says which it was.
import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { decodePairingCode, encodePairingCode, NEW_CODE_HINT } from '../../../src/core/pairing-code.ts'

const PAIRING_TTL_MS = 15 * 60_000
export const PAIR_REDEEM_PATH = '/pair/redeem'
/** How long a used or expired code stays on record after it stops working. */
const TOMBSTONE_MS = 60 * 60_000
const BODY_MAX_BYTES = 4 * 1024
const BODY_TIMEOUT_MS = 5000

type RedeemRefusal = 'used' | 'expired' | 'unknown' | 'malformed'

type RedeemResult = { ok: true } | { ok: false; reason: RedeemRefusal; message: string }

export interface Pairing {
  /** A new code for `hubUrl`, and when it stops working. */
  issue(hubUrl: string): { code: string; expiresAt: string }
  /** Marks the code used and answers ok, or answers why it is refused. */
  redeem(code: string): RedeemResult
}

export interface PairingOptions {
  now?: () => Date
  /** The secret part of a code; default: 15 random bytes as base36. */
  newSecret?: () => string
}

interface PairingRecord {
  expiresAt: number
  used: boolean
}

const defaultSecret = (): string => BigInt(`0x${randomBytes(15).toString('hex')}`).toString(36)

export function createPairing(options: PairingOptions = {}): Pairing {
  const now = options.now ?? (() => new Date())
  const newSecret = options.newSecret ?? defaultSecret
  const records = new Map<string, PairingRecord>()
  const prune = (at: number): void => {
    for (const [secret, record] of records) if (at > record.expiresAt + TOMBSTONE_MS) records.delete(secret)
  }
  return {
    issue(hubUrl) {
      const at = now().getTime()
      prune(at)
      const secret = newSecret()
      const expiresAt = at + PAIRING_TTL_MS
      records.set(secret, { expiresAt, used: false })
      return { code: encodePairingCode(hubUrl, secret), expiresAt: new Date(expiresAt).toISOString() }
    },
    redeem(code) {
      const parsed = decodePairingCode(code)
      if (!parsed.ok) return { ok: false, reason: 'malformed', message: parsed.message }
      const at = now().getTime()
      const record = records.get(parsed.secret)
      if (record === undefined) return { ok: false, reason: 'unknown', message: `This hub did not issue that pairing code. ${NEW_CODE_HINT}` }
      if (record.used) return { ok: false, reason: 'used', message: `That pairing code was already used. ${NEW_CODE_HINT}` }
      if (at > record.expiresAt) return { ok: false, reason: 'expired', message: `That pairing code expired (codes last 15 minutes). ${NEW_CODE_HINT}` }
      record.used = true
      return { ok: true }
    },
  }
}

const STATUS: Record<RedeemRefusal, number> = { malformed: 400, unknown: 404, used: 410, expired: 410 }

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(body))
}

const readText = (req: IncomingMessage): Promise<string | null> =>
  new Promise((resolve) => {
    let size = 0
    const chunks: Buffer[] = []
    const timer = setTimeout(() => resolve(null), BODY_TIMEOUT_MS)
    const done = (value: string | null): void => {
      clearTimeout(timer)
      resolve(value)
    }
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > BODY_MAX_BYTES) done(null)
      else chunks.push(chunk)
    })
    req.on('end', () => done(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => done(null))
  })

/**
 * `POST /pair/redeem {code}`: the one route a machine with no token reaches, so it sits before the `/api` bearer check. The code is the credential.
 * It answers once per code with what `mint` made for this redemption alone, or `{error, reason}` with the refusal's status.
 * docketship#3: a body with a `machineName` gets `{apiToken}`, a named `write` API token called after that machine. A body without one (an older `join`) gets `{hubToken}`, a per-machine agent token (docketship#3154).
 */
export const pairRedeemMiddleware = (pairing: Pairing, mint: (machineName: string | undefined) => Promise<{ hubToken: string } | { apiToken: string }>, allowCommands: boolean) =>
  async (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): Promise<void> => {
    try {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST {"code": "<pairing code>"} here' })
      if (!allowCommands) return send(res, 403, { error: 'This hub is read-only: it does not pair new machines' })
      const text = await readText(req)
      const body: unknown = (() => {
        try {
          return text === null ? null : JSON.parse(text)
        } catch {
          return null
        }
      })()
      const code = typeof body === 'object' && body !== null && 'code' in body && typeof body.code === 'string' ? body.code : ''
      const machineName = typeof body === 'object' && body !== null && 'machineName' in body && typeof body.machineName === 'string' ? body.machineName.trim().slice(0, 80) : ''
      const result = pairing.redeem(code)
      if (result.ok) return send(res, 200, await mint(machineName === '' ? undefined : machineName))
      send(res, STATUS[result.reason], { error: result.message, reason: result.reason })
    } catch (error) {
      next(error)
    }
  }
