// LIVE-7 (#138): reqts/live-7-relay.md "Bridge side". `docketship relay-login` signs the bridge in once: GitHub's
// device flow for the shared App gives a user token, the relay's POST /session trades it for a session, and the
// session is saved at `relay.sessionPath` (mode 600) for `relay-source.ts` to send on every connect.

import { homedir } from 'node:os'
import { z } from 'zod'
import { loadConfig } from '../config/config.js'
import { ports } from '../ports/index.js'
import { realClock, type Clock } from '../producer/runtime/clock.js'
import { saveSession } from './relay-session.js'
import { expandHome } from './setup.js'
import { userTokenFile, userTokenPathFor } from './user-token-store.js'

import { errorMessage } from '../util/errors.js'
const DEVICE_CODE_URL = 'https://github.com/login/device/code'
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
/** GitHub's rule: a `slow_down` answer lengthens the polling interval by 5 s. */
const SLOW_DOWN_MS = 5000
/** Network errors in a row that a token poll retries, one per poll interval, before the login gives up. */
const MAX_POLL_RETRIES = 3
/** Stands in for `error` when GitHub answers HTTP 404 with no JSON error. */
const HTTP_404 = 'HTTP 404'

export interface RelayLoginOptions {
  relayUrl: string
  /** The shared App's client id. */
  clientId: string
  /** Where the session is saved; a leading `~/` is expanded. */
  sessionPath: string
  log: (message: string) => void
  /** What a leading `~/` in `sessionPath` expands to. Defaults to `os.homedir()`. */
  home?: string
  fetch?: typeof fetch
  /** Defaults to the real clock; a test drives the polling waits by hand. */
  clock?: Clock
}

const DeviceCodeSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().min(1),
  interval: z.number().positive().default(5),
})
const TokenSchema = z.object({
  access_token: z.string().min(1).optional(),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
})
const SessionSchema = z.object({ session: z.string().min(1), login: z.string().min(1) })
const ErrorReplySchema = z.object({ error: z.string().optional(), error_description: z.string().optional() })

/** The request never got an answer: DNS, a dropped connection, a timeout. */
class NetworkError extends Error {
  constructor(
    url: string,
    readonly reason: string,
  ) {
    super(`could not reach ${url} (${reason})`)
  }
}

const reasonOf = (err: unknown): string => errorMessage(err)

/** Resolves to GitHub's reply, which for a refused request is a JSON `error` (sometimes under an HTTP 4xx), not a thrown error. */
async function postForm(doFetch: typeof fetch, url: string, fields: Record<string, string>): Promise<unknown> {
  let res: Response
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
    })
  } catch (err) {
    throw new NetworkError(url, reasonOf(err))
  }
  if (res.ok) return res.json()
  const body: unknown = await res.json().catch(() => undefined)
  if (ErrorReplySchema.safeParse(body).data?.error !== undefined) return body
  if (res.status === 404) return { error: HTTP_404 }
  throw new Error(`${url} answered HTTP ${res.status}`)
}

/** What to tell the user about an `error` GitHub answered, with the fix when the error has one. */
function githubFailure(error: string, description: string | undefined, clientId: string): string {
  if (error === 'device_flow_disabled') return `GitHub answered device_flow_disabled; enable Device Flow in the App's settings, then run relay-login again`
  if (error === 'incorrect_client_credentials' || error === HTTP_404 || error.toLowerCase() === 'not found') {
    return `GitHub does not accept client id ${clientId} (${error}); check relay.clientId in the config`
  }
  return `GitHub answered ${error}${description === undefined ? '' : ` (${description})`}`
}

/** Signs in through the device flow, saves the relay's session, and resolves to the GitHub login it belongs to. */
export async function relayLogin(opts: RelayLoginOptions): Promise<{ login: string }> {
  const doFetch = opts.fetch ?? ports().github.fetch
  const clock = opts.clock ?? realClock
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => void clock.setTimeout(resolve, ms))

  const deviceReply = await postForm(doFetch, DEVICE_CODE_URL, { client_id: opts.clientId })
  const deviceError = ErrorReplySchema.safeParse(deviceReply).data
  if (deviceError?.error !== undefined) throw new Error(githubFailure(deviceError.error, deviceError.error_description, opts.clientId))
  const device = DeviceCodeSchema.parse(deviceReply)
  opts.log(`Open ${device.verification_uri} and enter the code ${device.user_code}`)

  let intervalMs = device.interval * 1000
  let githubToken: string
  let refreshToken: string | undefined
  let expiresAt: number | undefined
  let networkErrors = 0
  for (;;) {
    await sleep(intervalMs)
    let reply: unknown
    try {
      reply = await postForm(doFetch, ACCESS_TOKEN_URL, { client_id: opts.clientId, device_code: device.device_code, grant_type: DEVICE_GRANT })
    } catch (err) {
      if (!(err instanceof NetworkError)) throw err
      networkErrors += 1
      if (networkErrors > MAX_POLL_RETRIES) throw new Error(`lost the connection to GitHub while waiting for authorization (${err.reason}); run relay-login again`)
      continue
    }
    networkErrors = 0
    const token = TokenSchema.parse(reply)
    if (token.access_token !== undefined) {
      githubToken = token.access_token
      refreshToken = token.refresh_token
      expiresAt = token.expires_in === undefined ? undefined : clock.now() + token.expires_in * 1000
      break
    }
    if (token.error === 'authorization_pending') continue
    if (token.error === 'slow_down') {
      intervalMs += SLOW_DOWN_MS
      continue
    }
    if (token.error === 'expired_token') throw new Error('the device code expired before it was entered; run relay-login again')
    if (token.error === 'access_denied') throw new Error('authorization was denied on GitHub')
    throw new Error(token.error === undefined ? 'GitHub answered a response with no token' : githubFailure(token.error, token.error_description, opts.clientId))
  }

  const res = await doFetch(`${opts.relayUrl.replace(/\/+$/, '')}/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // LIVE-7 (#138): only the access token, because a GitHub refresh token is single-use and the bridge keeps the only
    // copy. A relay that refreshed too would rotate it and cut the bridge's own reads off from their token chain.
    body: JSON.stringify({ githubToken }),
  })
  if (res.status !== 201) throw new Error(`the relay answered HTTP ${res.status} to POST /session`)
  const answer = SessionSchema.safeParse(await res.json())
  if (!answer.success) throw new Error('the relay answered POST /session without a session and a login')
  const { session, login } = answer.data
  const sessionPath = expandHome(opts.sessionPath, opts.home ?? homedir())
  saveSession(sessionPath, session)
  // LIVE-159 (#159): the bridge reads GitHub with this same user token when it has no App private key.
  const tokenPath = userTokenPathFor(sessionPath)
  try {
    userTokenFile(tokenPath).write({ accessToken: githubToken, ...(refreshToken === undefined ? {} : { refreshToken }), ...(expiresAt === undefined ? {} : { expiresAt }) })
  } catch (err) {
    throw new Error(`the session is saved at ${sessionPath}, but cannot save the GitHub user token to ${tokenPath} (${reasonOf(err)}); reads stay on the gh login until relay-login succeeds again`)
  }
  opts.log(`Signed in as ${login}; the session is saved at ${sessionPath}`)
  return { login }
}

/** `sessionPath` replaces the config's `relay.sessionPath`: `hub relay-login` saves the hub's own session there. */
type RelayLoginSeams = Partial<Pick<RelayLoginOptions, 'log' | 'home' | 'fetch' | 'clock' | 'sessionPath'>>

/** The `relay-login` command: reads `relay` from the config at `configPath`, runs the flow, and resolves to an exit code. */
export async function relayLoginMain(configPath: string, seams: RelayLoginSeams = {}): Promise<number> {
  const logError = seams.log ?? ((line: string) => console.error(line))
  try {
    const { relay } = loadConfig(configPath)
    if (relay === undefined) {
      logError(`relay-login: ${configPath} has no relay block; add { "relay": { "url": "https://...", "clientId": "..." } }`)
      return 1
    }
    await relayLogin({ ...seams, log: seams.log ?? ((line) => console.log(line)), relayUrl: relay.url, clientId: relay.clientId, sessionPath: seams.sessionPath ?? relay.sessionPath })
    return 0
  } catch (err) {
    logError(`relay-login: ${errorMessage(err)}`)
    return 1
  }
}
