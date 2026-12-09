// LIVE-4a (#121): startup wiring from `config.githubApp` to the read broker.

import { createPrivateKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Config } from '../config/config.js'
import { ports } from '../ports/index.js'
import { createTokenBroker, type TokenBroker } from './token-broker.js'

import { errorMessage } from '../util/errors.js'
export interface GithubAppSetupSeams {
  /** Broker lines: a repo the App cannot cover, a failed mint. */
  log: (message: string) => void
  /** The unusable-key line. Defaults to `log`. */
  logError?: (message: string) => void
  /** What a leading `~/` in `privateKeyPath` expands to. Defaults to `os.homedir()`. */
  home?: string
  fetch?: typeof fetch
  now?: () => number
}

/** `~` or `~/rest` under `home`; any other path is returned as given. */
export function expandHome(path: string, home: string): string {
  if (path === '~') return home
  return path.startsWith('~/') ? join(home, path.slice(2)) : path
}

/**
 * Reads the App key and returns the broker it built (or `null`). An absent `githubApp`
 * builds nothing and logs nothing. An unreadable or malformed key
 * reports one line naming the path (never the contents), builds no broker, and leaves reads on the
 * `gh` login; the bridge never fails for it.
 */
export function startGithubAppBroker(app: Config['githubApp'], seams: GithubAppSetupSeams): TokenBroker | null {
  if (app === undefined) return null
  const keyPath = expandHome(app.privateKeyPath, seams.home ?? homedir())
  try {
    const privateKey = readFileSync(keyPath, 'utf8')
    createPrivateKey(privateKey)
    const broker = createTokenBroker({ appId: app.appId, privateKey, fetch: seams.fetch ?? ports().github.fetch, now: seams.now ?? (() => ports().clock.now()), log: seams.log })
    return broker
  } catch (err) {
    ;(seams.logError ?? seams.log)(`github-app: cannot use ${keyPath} (${errorMessage(err)}); reading on the gh login`)
    return null
  }
}

