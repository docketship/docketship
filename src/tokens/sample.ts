// FRAME-14 (#1728), #2364: one `cswap list` reading and the retained pooled-headroom samples, shared by the agent and the hub.
import { parseCswapList, type ParsedAccount } from './cswap-parse.js'
import { pooledHeadroomOf, SAMPLE_WINDOW_MS, type TokenSample } from './outlook.js'

/** The shared state key that holds the retained samples; the bridge and the hub both write it. */
export const TOKEN_SAMPLES_KEY = 'frame:token-samples'

/** What one `cswap list` run read: the accounts (no email; a `key` each when `keyOf` is given) and the pooled headroom sample. Rejects when the runner fails or the text lists no account. */
export async function readTokenSample(run: () => Promise<string>, now: Date, keyOf?: (email: string) => string): Promise<{ accounts: ParsedAccount[]; sample: TokenSample }> {
  const accounts = parseCswapList(await run(), now, keyOf)
  if (accounts.length === 0) throw new Error('cswap list had no account')
  return { accounts, sample: { at: now.toISOString(), pooled: pooledHeadroomOf(accounts) } }
}

function isTokenSample(value: unknown): value is TokenSample {
  return typeof value === 'object' && value !== null && 'at' in value && typeof value.at === 'string' && 'pooled' in value && typeof value.pooled === 'number'
}

/** The stored samples still inside the window at `now`. */
export function tokenSamplesIn(stored: unknown, now: Date): TokenSample[] {
  return (Array.isArray(stored) ? stored.filter(isTokenSample) : []).filter((s) => Date.parse(s.at) >= now.getTime() - SAMPLE_WINDOW_MS)
}
