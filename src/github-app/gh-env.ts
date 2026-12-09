// LIVE-4a (#121): the read broker. #1424: it arrives as an argument, so no read depends on what ran earlier in the process. A read site asks for the environment its `gh` child runs in;
// `undefined` means inherit the login.

import { ports } from '../ports/index.js'
import type { TokenBroker } from './token-broker.js'

const withToken = (token: string | null): NodeJS.ProcessEnv | undefined => (token === null ? undefined : { ...ports().env.all(), GH_TOKEN: token })

interface GhReadEnv {
  /** The env for a read of `repo` (`owner/name`): the process env with `GH_TOKEN` set to the installation token, else `undefined`. */
  env(repo: string): Promise<NodeJS.ProcessEnv | undefined>
  /** `env` for synchronous readers: serves a token a previous async read already minted, never mints one. */
  envSync(repo: string): NodeJS.ProcessEnv | undefined
}

/** The read env over `broker`; a `null` broker leaves every read on the login. `server.ts` builds one from the broker it starts. */
export function createGhReadEnv(broker: TokenBroker | null): GhReadEnv {
  return {
    env: async (repo) => (broker ? withToken(await broker.tokenFor(repo)) : undefined),
    envSync: (repo) => (broker ? withToken(broker.cachedTokenFor(repo)) : undefined),
  }
}
