// docketship#3154: the agent tokens a pairing code redeems to. Each token belongs to one machine, so the hub can revoke one machine's token and leave the others connected.
// The hub keeps a SHA-256 digest per token in the shared `machine-tokens` record set and never the token itself, so a copy of the store cannot open the agent link.
// A token is minted unbound; the first hello that arrives on a socket opened with it names the machine, and the token answers to that machine from then on.
import { createHash, randomBytes } from 'node:crypto'
import type { RecordSets } from '../../../src/state/state-store.ts'

const MACHINE_TOKENS_SET = 'machine-tokens'

interface TokenRecord {
  /** The machine this token opened the agent link for first; null until that first hello. */
  machineId: string | null
  issuedAt: string
}

interface MachineToken {
  /** The record id: the SHA-256 hex digest of the token. */
  id: string
  machineId: string | null
}

export interface MachineTokens {
  /** A new unbound token. The answer holds the only copy of the token. */
  mint(): Promise<string>
  /** The record for a presented token; undefined when the hub never issued it or revoked it. */
  lookup(presented: string): Promise<MachineToken | undefined>
  /** The record with this id; undefined when it was revoked. */
  get(id: string): Promise<MachineToken | undefined>
  /** Binds an unbound token to `machineId`. A token bound to another machine is left alone and the answer is false. */
  bind(id: string, machineId: string): Promise<boolean>
  /** Deletes every token bound to `machineId` and answers their ids. */
  revoke(machineId: string): Promise<string[]>
  /** How many tokens are bound to `machineId`. */
  count(machineId: string): Promise<number>
}

export interface MachineTokensOptions {
  now?: () => Date
  /** The token's text; default: 32 random bytes as base64url. */
  newToken?: () => string
}

const digestOf = (token: string): string => createHash('sha256').update(token).digest('hex')

const isRecord = (value: unknown): value is TokenRecord =>
  typeof value === 'object' && value !== null && 'machineId' in value && (value.machineId === null || typeof value.machineId === 'string') && 'issuedAt' in value && typeof value.issuedAt === 'string'

export function createMachineTokens(store: Pick<RecordSets, 'putRecords' | 'deleteRecords' | 'getRecords' | 'getAllRecords'>, options: MachineTokensOptions = {}): MachineTokens {
  const now = options.now ?? (() => new Date())
  const newToken = options.newToken ?? (() => randomBytes(32).toString('base64url'))
  const read = async (id: string): Promise<MachineToken | undefined> => {
    const record = (await store.getRecords(MACHINE_TOKENS_SET, [id]))[id]
    return isRecord(record) ? { id, machineId: record.machineId } : undefined
  }
  const bound = async (): Promise<Array<{ id: string; machineId: string }>> =>
    Object.entries(await store.getAllRecords(MACHINE_TOKENS_SET)).flatMap(([id, record]) => (isRecord(record) && record.machineId !== null ? [{ id, machineId: record.machineId }] : []))
  return {
    async mint() {
      const token = newToken()
      await store.putRecords(MACHINE_TOKENS_SET, { [digestOf(token)]: { machineId: null, issuedAt: now().toISOString() } satisfies TokenRecord })
      return token
    },
    lookup: (presented) => (presented === '' ? Promise.resolve(undefined) : read(digestOf(presented))),
    get: read,
    async bind(id, machineId) {
      const record = (await store.getRecords(MACHINE_TOKENS_SET, [id]))[id]
      if (!isRecord(record)) return false
      if (record.machineId === machineId) return true
      if (record.machineId !== null) return false
      await store.putRecords(MACHINE_TOKENS_SET, { [id]: { ...record, machineId } satisfies TokenRecord })
      return true
    },
    async revoke(machineId) {
      const ids = (await bound()).filter((token) => token.machineId === machineId).map((token) => token.id)
      if (ids.length > 0) await store.deleteRecords(MACHINE_TOKENS_SET, ids)
      return ids
    },
    async count(machineId) {
      return (await bound()).filter((token) => token.machineId === machineId).length
    },
  }
}
