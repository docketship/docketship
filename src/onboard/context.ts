import { readEnv } from '../config/env-file.js'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DEFAULT_CONFIG_DIR, loadConfig, type Config } from '../config/config.js'
import { ports } from '../ports/index.js'
import type { GitHubPort } from '../ports/index.js'
import { appWriteGhAsync } from '../github-app/app-write-gh.js'
import { ghPort } from '../producer/issue-graph/fetch.js'
import type { OnboardContext } from './types.js'

const DEFAULT_T3_URL = 'http://127.0.0.1:3773'

/** Where the wizard looks for git checkouts: `DOCKETSHIP_CHECKOUTS` (colon-separated) when set, else the usual code directories that exist. */
export function defaultCheckoutRoots(env: NodeJS.ProcessEnv = ports().env.all(), home: string = homedir()): string[] {
  if (env.DOCKETSHIP_CHECKOUTS !== undefined && env.DOCKETSHIP_CHECKOUTS !== '') return env.DOCKETSHIP_CHECKOUTS.split(':').filter((dir) => dir !== '')
  return ['Sites', 'code', 'src', 'dev', 'projects', 'work'].map((name) => join(home, name)).filter((dir) => existsSync(dir))
}

export interface ContextOptions {
  configPath?: string
  /** A loaded config; absent for a machine with none yet. */
  config?: Pick<Config, 't3Url' | 'registryPath' | 'relay' | 'checkoutRoots'>
  t3Url?: string
  checkoutRoots?: string[]
  env?: NodeJS.ProcessEnv
  /** #1424: the `gh` runner; the bridge passes the one over its read broker. Defaults to the login. */
  gh?: Pick<GitHubPort, 'run'>
}

/** `ctx.fetch` probes the T3 server and signs in at the relay; a request to the T3 server's origin goes through the T3 port, any other through the GitHub port. */
function isT3Request(input: string | URL | Request, t3Url: string): boolean {
  try {
    return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).origin === new URL(t3Url).origin
  } catch {
    return false
  }
}

/** The wizard's view of this machine, from the config when there is one and from defaults when there is not. */
export function buildOnboardContext(opts: ContextOptions = {}): OnboardContext {
  const env = opts.env ?? ports().env.all()
  const configPath = opts.configPath ?? join(DEFAULT_CONFIG_DIR, 'config.json')
  const configDir = dirname(configPath)
  const config = opts.config ?? (existsSync(configPath) ? loadConfig(configPath) : undefined)
  const t3Url = opts.t3Url ?? config?.t3Url ?? env.T3_URL ?? DEFAULT_T3_URL
  const gh = opts.gh ?? ghPort
  return {
    gh,
    writeGh: (repo) => appWriteGhAsync(repo, gh, (text) => void process.stderr.write(text), join(configDir, 'env')),
    configDir,
    configPath,
    registryPath: config?.registryPath ?? join(configDir, 'projects.json'),
    onboardingPath: join(configDir, 'onboarding.json'),
    checkoutRoots: opts.checkoutRoots ?? config?.checkoutRoots ?? defaultCheckoutRoots(env),
    t3Url,
    token: readEnv(env, 'TOKEN'),
    fetch: (input, init) => (isT3Request(input, t3Url) ? ports().t3.fetch : ports().github.fetch)(input, init),
    ...(config?.relay === undefined ? {} : { relay: config.relay }),
  }
}
