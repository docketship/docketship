// #1069: the ports every node test file starts with (tests/helpers/ports-setup.ts installs them). git, T3's HTTP API, sqlite, the
// clock and the environment stay real. `gh`, other local programs and the T3 desktop app reject. GitHub and other hosts' HTTP
// reach only a loopback address (the fake servers tests start) or a global `fetch` the test stubbed; a request that would leave
// the machine rejects. So no test reaches GitHub, a paid service or the T3 app on the machine running it. The environment hides
// the keys of the shared store and the paid model services, and its home directory has nothing in it, so no test reads the
// OpenCode config of the machine it runs on. A test that runs a real program (a fake `gh` on PATH) installs
// `createPorts()` itself.
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPorts } from '../../src/ports/compose.js'
import type { Env, Fetch, Ports } from '../../src/ports/types.js'
import { STATE_URL_ENV } from '../../src/state/state-store.js'

/** The keys a test bridge must not read from the machine's environment. */
const HIDDEN_ENV_KEYS: readonly string[] = [STATE_URL_ENV, 'OPENROUTER_API_KEY', 'TYPESAFE_API_KEY']

/** #4179: a real program a test starts finds no AWS config or credentials, so it cannot act on this machine's accounts. */
const NO_CLOUD_ENV = { AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true' }

const refuse = (what: string): Error => new Error(`${what} is not run under test; install a fake port (tests/helpers/test-ports.ts)`)
const urlOf = (input: string | URL | Request): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** HTTP that stays on this machine or goes to a test's stubbed global `fetch`; anything else rejects. */
function loopbackFetch(what: string, realFetch: typeof fetch): Fetch {
  return async (input, init) => {
    const url = urlOf(input)
    if (globalThis.fetch !== realFetch || LOOPBACK.has(new URL(url).hostname)) return globalThis.fetch(input, init)
    throw refuse(`${what} ${url}`)
  }
}
const refuseFetch = (what: string): Fetch => async (input) => {
  throw refuse(`${what} ${urlOf(input)}`)
}

export function testPorts(): Ports {
  const real = createPorts()
  const realFetch = globalThis.fetch
  const env: Env = {
    get: (name) => (HIDDEN_ENV_KEYS.includes(name) ? undefined : real.env.get(name)),
    all: () => {
      const visible = { ...real.env.all() }
      for (const key of HIDDEN_ENV_KEYS) delete visible[key]
      return { ...visible, ...NO_CLOUD_ENV }
    },
    home: () => join(tmpdir(), 'docketship-test-home-absent'),
    run: async (file) => {
      throw refuse(file)
    },
    runSync: (file) => {
      throw refuse(file)
    },
    spawnDetached: (file) => {
      throw refuse(file)
    },
    fetch: loopbackFetch('fetch', realFetch),
  }
  return {
    ...real,
    github: {
      run: async (args) => {
        throw refuse(`gh ${args.join(' ')}`)
      },
      runSync: (args) => {
        throw refuse(`gh ${args.join(' ')}`)
      },
      fetch: loopbackFetch('GitHub fetch', realFetch),
    },
    t3: {
      ...real.t3,
      app: {
        open: async (args) => {
          throw refuse(`open ${args.join(' ')}`)
        },
        fetch: refuseFetch('T3 app fetch'),
      },
    },
    env,
  }
}
