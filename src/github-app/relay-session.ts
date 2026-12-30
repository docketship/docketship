// LIVE-7 (#138): the bridge's answer to the relay's close code 4401. `relay-login` gives the relay only the access
// token, so the bridge holds the one copy of the single-use refresh token (`github-user-token.json`); when the relay's
// stored token expires it cannot refresh, and the bridge refreshes its own token and trades it for a new session here.
// The new session replaces the saved one, so a restart reconnects with it too.

import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { z } from 'zod'
import { expandHome } from './setup.js'
import { refreshUserTokenRecord } from './token-broker.js'
import { userTokenFile, userTokenPathFor } from './user-token-store.js'

import { errorMessage } from '../util/errors.js'
/** A token this close to its expiry is refreshed before it is traded for a session. */
const REFRESH_MARGIN_MS = 60_000

const SessionSchema = z.object({ session: z.string().min(1), login: z.string().min(1) })

const reasonOf = (err: unknown): string => errorMessage(err)

/** Writes through a temporary file so a session already on disk never sits there with wider permissions. */
export function saveSession(path: string, session: string): void {
  const tmp = `${path}.tmp`
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(tmp, session, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, path)
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // The save failure below is the one to report.
    }
    throw new Error(`cannot save the relay session to ${path} (${reasonOf(err)}); the relay already issued a session that is now unsaved, so run relay-login again once the path is writable`)
  }
}

/**
 * Refreshes the saved GitHub user token when it is spent, posts it to `<relay>/session`, and saves the session the
 * relay returns. Answers `null`, with one log line naming the fix, when it cannot: no saved token, no refresh token, a
 * refused refresh, or a relay answer other than 201.
 */
export async function renewRelaySession(opts: {
  relayUrl: string
  /** The shared App's client id; a GitHub App's refresh grant needs no client secret. */
  clientId: string
  sessionPath: string
  log: (message: string) => void
  fetch: typeof fetch
  /** Epoch milliseconds. */
  now: () => number
  /** What a leading `~/` in `sessionPath` expands to. Defaults to `os.homedir()`. */
  home?: string
}): Promise<string | null> {
  const sessionPath = expandHome(opts.sessionPath, opts.home ?? homedir())
  const store = userTokenFile(userTokenPathFor(sessionPath))
  let record = store.read()
  if (record === null) {
    opts.log(`relay: no GitHub user token at ${userTokenPathFor(sessionPath)} to renew the session; run relay-login`)
    return null
  }
  const msLeft = record.expiresAt === undefined ? Infinity : record.expiresAt - opts.now()
  if (msLeft <= REFRESH_MARGIN_MS) {
    if (record.refreshToken === undefined) {
      opts.log('relay: the saved GitHub user token expired and has no refresh token; run relay-login')
      return null
    }
    try {
      // GitHub has already spent the old refresh token, so an unsaved record leaves a dead one on disk. The new access token still buys this session.
      const onSaveError = (err: unknown): void =>
        opts.log(`relay: cannot save the refreshed GitHub user token to ${userTokenPathFor(sessionPath)} (${reasonOf(err)}); the refresh token on disk is spent, so run relay-login once the path is writable`)
      record = await refreshUserTokenRecord({ clientId: opts.clientId, store, fetch: opts.fetch, now: opts.now, onSaveError }, { ...record, refreshToken: record.refreshToken })
    } catch (err) {
      // The read broker refreshes the same file; if it won the race, use the newer token it saved.
      const current = store.read()
      if (current === null || current.accessToken === record.accessToken) {
        opts.log(`relay: cannot refresh the GitHub user token (${reasonOf(err)}); run relay-login`)
        return null
      }
      record = current
    }
  }

  let res: Response
  try {
    res = await opts.fetch(`${opts.relayUrl.replace(/\/+$/, '')}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ githubToken: record.accessToken }),
    })
  } catch (err) {
    opts.log(`relay: cannot reach the relay to renew the session (${reasonOf(err)})`)
    return null
  }
  if (res.status !== 201) {
    opts.log(`relay: the relay answered HTTP ${res.status} to POST /session; the session is not renewed`)
    return null
  }
  const answer = SessionSchema.safeParse(await res.json().catch(() => null))
  if (!answer.success) {
    opts.log('relay: the relay answered POST /session without a session and a login; the session is not renewed')
    return null
  }
  try {
    saveSession(sessionPath, answer.data.session)
  } catch (err) {
    opts.log(reasonOf(err))
    return null
  }
  opts.log(`relay: signed in again as ${answer.data.login}`)
  return answer.data.session
}
