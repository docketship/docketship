// docketship#3345: the one salt the hub gives every agent in its welcome. An agent with no `usage-salt` file keys each account email with it (`accountKeyOf`), so one account has one key
// on every machine. The salt lives in the shared state store, so a hub restart keeps it and two hubs on one store agree. It is created on the first welcome.
import { randomBytes } from 'node:crypto'
import type { RecordSets } from '../../../src/state/state-store.ts'

const USAGE_SALT_SET = 'usage-salt'
const USAGE_SALT_ID = 'hub'

export interface HubUsageSalt {
  /** The hub's salt: read from the store, or created and saved when the store holds none. A store failure rejects, and the next call tries again. */
  get(): Promise<string>
}

const isSaltRecord = (value: unknown): value is { salt: string } => typeof value === 'object' && value !== null && 'salt' in value && typeof value.salt === 'string' && value.salt !== ''

export function createHubUsageSalt(store: Pick<RecordSets, 'putRecords' | 'getRecords'>, newSalt: () => string = () => randomBytes(32).toString('hex')): HubUsageSalt {
  let known: string | undefined
  // One read-or-create at a time: two agents that connect together share the salt the first one creates.
  let inflight: Promise<string> | undefined
  const load = async (): Promise<string> => {
    const record = (await store.getRecords(USAGE_SALT_SET, [USAGE_SALT_ID]))[USAGE_SALT_ID]
    if (isSaltRecord(record)) return record.salt
    const salt = newSalt()
    await store.putRecords(USAGE_SALT_SET, { [USAGE_SALT_ID]: { salt } })
    return salt
  }
  return {
    async get() {
      if (known !== undefined) return known
      inflight ??= load().finally(() => {
        inflight = undefined
      })
      known = await inflight
      return known
    },
  }
}
