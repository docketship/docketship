// LIVE-7 (#138): reqts/live-7-relay.md "Bridge side". `docketship relay-login` runs the GitHub App's device flow,
// posts the tokens to the relay's POST /session, and saves the session it returns at mode 600.
import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { parseArgs } from '../../../src/cli.js'
import { relayLogin, relayLoginMain } from '../../../src/github-app/relay-login.js'
import { fakeClock, type FakeClock } from '../../helpers/fake-clock.js'
import { realTmpDir } from '../../helpers/tmp.js'

const RELAY = 'https://relay.example.dev'
const START = 5_000_000

interface Call {
  url: string
  method: string
  headers: Headers
  body: string
  at: number
}

let dir: string
let sessionPath: string
let clock: FakeClock
let calls: Call[]
let lines: string[]

beforeEach(() => {
  dir = realTmpDir('relay-login-')
  sessionPath = path.join(dir, 'nested', 'relay-session')
  clock = fakeClock(START)
  calls = []
  lines = []
})
const DEVICE = { device_code: 'dev-code', user_code: 'WDJB-MJHT', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }
const TOKENS = { access_token: 'ghu_access', refresh_token: 'ghr_refresh', token_type: 'bearer' }

/**
 * Answers GitHub's two device-flow endpoints from `polls` (one entry per token poll; an Error rejects the fetch like a
 * dropped connection) and the relay's /session from `session`. `device` replaces the device-code reply.
 */
function fakeFetch(
  polls: unknown[],
  session: Response | (() => Response) = Response.json({ session: 'relay-sess-1', login: 'octo' }, { status: 201 }),
  device: () => Response = () => Response.json(DEVICE),
): typeof fetch {
  let poll = 0
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push({ url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: String(init?.body ?? ''), at: clock.now() })
    if (url === 'https://github.com/login/device/code') return device()
    if (url === 'https://github.com/login/oauth/access_token') {
      const next = polls[Math.min(poll, polls.length - 1)]
      poll += 1
      if (next instanceof Error) throw next
      if (next instanceof Response) return next
      return Response.json(next)
    }
    if (url === `${RELAY}/session`) return typeof session === 'function' ? session() : session.clone()
    return new Response('unexpected', { status: 500 })
  }
}

/** Runs `promise` to completion on the fake clock: every wait the code starts is fired in order. */
async function drive<T>(promise: Promise<T>): Promise<T> {
  let done = false
  void promise.then(
    () => (done = true),
    () => (done = true),
  )
  for (let i = 0; i < 200 && !done; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (!done) clock.fireNext()
  }
  return promise
}

const login = (fetchImpl: typeof fetch) => relayLogin({ relayUrl: RELAY, clientId: 'Iv1.client', sessionPath, fetch: fetchImpl, clock, log: (l) => lines.push(l) })
const form = (call: Call): Record<string, string> => Object.fromEntries(new URLSearchParams(call.body))
const polled = (): Call[] => calls.filter((c) => c.url === 'https://github.com/login/oauth/access_token')

describe('relayLogin', () => {
  it('asks GitHub for a device code with the client id and shows the user code and verification URL', async () => {
    await drive(login(fakeFetch([TOKENS])))
    const first = calls[0]!
    expect(first.url).toBe('https://github.com/login/device/code')
    expect(first.method).toBe('POST')
    expect(first.headers.get('accept')).toBe('application/json')
    expect(form(first)).toEqual({ client_id: 'Iv1.client' })
    expect(lines.join('\n')).toContain('WDJB-MJHT')
    expect(lines.join('\n')).toContain('https://github.com/login/device')
  })

  it('polls the token endpoint with the device code after the interval and keeps polling while authorization is pending', async () => {
    await drive(login(fakeFetch([{ error: 'authorization_pending' }, { error: 'authorization_pending' }, TOKENS])))
    expect(polled()).toHaveLength(3)
    expect(form(polled()[0]!)).toEqual({ client_id: 'Iv1.client', device_code: 'dev-code', grant_type: 'urn:ietf:params:oauth:grant-type:device_code' })
    expect(polled().map((c) => (c.at - START) / 1000)).toEqual([5, 10, 15])
  })

  it('adds 5 s to the interval on slow_down and keeps that interval afterwards', async () => {
    await drive(login(fakeFetch([{ error: 'slow_down', interval: 10 }, { error: 'authorization_pending' }, TOKENS])))
    expect(polled().map((c) => (c.at - START) / 1000)).toEqual([5, 15, 25])
  })

  it('ends on expired_token without posting to the relay or writing a session', async () => {
    await expect(drive(login(fakeFetch([{ error: 'authorization_pending' }, { error: 'expired_token' }])))).rejects.toThrow(/expired/)
    expect(polled()).toHaveLength(2)
    expect(calls.some((c) => c.url === `${RELAY}/session`)).toBe(false)
    expect(fs.existsSync(sessionPath)).toBe(false)
  })

  it('ends on access_denied without posting to the relay or writing a session', async () => {
    await expect(drive(login(fakeFetch([{ error: 'access_denied' }])))).rejects.toThrow(/denied/)
    expect(calls.some((c) => c.url === `${RELAY}/session`)).toBe(false)
    expect(fs.existsSync(sessionPath)).toBe(false)
  })

  it('ends on any other GitHub error and names it with its description', async () => {
    await expect(drive(login(fakeFetch([{ error: 'unsupported_grant_type', error_description: 'The grant type is not supported' }])))).rejects.toThrow(
      'GitHub answered unsupported_grant_type (The grant type is not supported)',
    )
    expect(fs.existsSync(sessionPath)).toBe(false)
  })

  const DEVICE_FLOW_OFF = "GitHub answered device_flow_disabled; enable Device Flow in the App's settings, then run relay-login again"
  const WRONG_CLIENT = (why: string): string => `GitHub does not accept client id Iv1.client (${why}); check relay.clientId in the config`

  it('names the fix when the device-code reply says device_flow_disabled', async () => {
    const device = () => Response.json({ error: 'device_flow_disabled', error_description: 'Device flow must be explicitly enabled for this App' })
    await expect(drive(login(fakeFetch([TOKENS], undefined, device)))).rejects.toThrow(DEVICE_FLOW_OFF)
    expect(polled()).toHaveLength(0)
  })

  it('names the fix when a token poll says device_flow_disabled', async () => {
    await expect(drive(login(fakeFetch([{ error: 'device_flow_disabled' }])))).rejects.toThrow(DEVICE_FLOW_OFF)
  })

  it('names relay.clientId when the device-code reply says incorrect_client_credentials', async () => {
    const device = () => Response.json({ error: 'incorrect_client_credentials', error_description: 'The client_id passed is incorrect.' })
    await expect(drive(login(fakeFetch([TOKENS], undefined, device)))).rejects.toThrow(WRONG_CLIENT('incorrect_client_credentials'))
  })

  it('names relay.clientId when a token poll says incorrect_client_credentials', async () => {
    await expect(drive(login(fakeFetch([{ error: 'incorrect_client_credentials' }])))).rejects.toThrow(WRONG_CLIENT('incorrect_client_credentials'))
  })

  it('names relay.clientId when GitHub answers the device-code request with a 404 and a Not Found error', async () => {
    const device = () => Response.json({ error: 'Not Found' }, { status: 404 })
    await expect(drive(login(fakeFetch([TOKENS], undefined, device)))).rejects.toThrow(WRONG_CLIENT('Not Found'))
  })

  it('names relay.clientId when GitHub answers the device-code request with a 404 and no JSON', async () => {
    const device = () => new Response('Not Found', { status: 404 })
    await expect(drive(login(fakeFetch([TOKENS], undefined, device)))).rejects.toThrow(WRONG_CLIENT('HTTP 404'))
  })

  it('retries a network error while polling, at the poll interval', async () => {
    await drive(login(fakeFetch([new TypeError('fetch failed'), new TypeError('fetch failed'), TOKENS])))
    expect(polled().map((c) => (c.at - START) / 1000)).toEqual([5, 10, 15])
    expect(fs.readFileSync(sessionPath, 'utf8').trim()).toBe('relay-sess-1')
  })

  it('gives up on the fourth network error in a row and says the connection to GitHub was lost', async () => {
    const down = new TypeError('fetch failed')
    await expect(drive(login(fakeFetch([down, down, down, down, TOKENS])))).rejects.toThrow(
      'lost the connection to GitHub while waiting for authorization (fetch failed); run relay-login again',
    )
    expect(polled()).toHaveLength(4)
    expect(fs.existsSync(sessionPath)).toBe(false)
  })

  it('counts only network errors in a row, so a pending answer between them resets the count', async () => {
    const down = new TypeError('fetch failed')
    await drive(login(fakeFetch([down, down, down, { error: 'authorization_pending' }, down, down, down, TOKENS])))
    expect(polled()).toHaveLength(8)
  })

  it('does not retry an HTTP error from the token endpoint', async () => {
    await expect(drive(login(fakeFetch([new Response('Bad Gateway', { status: 502 }), TOKENS])))).rejects.toThrow(
      'https://github.com/login/oauth/access_token answered HTTP 502',
    )
    expect(polled()).toHaveLength(1)
  })

  it('throws a message naming the session path when the save fails, says the relay already issued a session, and leaves no temporary file', async () => {
    fs.mkdirSync(sessionPath, { recursive: true })
    const err = await drive(login(fakeFetch([TOKENS]))).then(
      () => new Error('login resolved'),
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(Error)
    const text = (err as Error).message
    expect(text.startsWith(`cannot save the relay session to ${sessionPath} (`)).toBe(true)
    expect(text.endsWith('); the relay already issued a session that is now unsaved, so run relay-login again once the path is writable')).toBe(true)
    expect(fs.existsSync(`${sessionPath}.tmp`)).toBe(false)
    expect(lines.join('\n')).not.toContain('Signed in')
  })

  it('posts { githubToken } alone to <relay>/session, so only the bridge holds the single-use refresh token, and writes the returned session with mode 600', async () => {
    const result = await drive(login(fakeFetch([TOKENS])))
    const post = calls.find((c) => c.url === `${RELAY}/session`)!
    expect(post.method).toBe('POST')
    expect(post.headers.get('content-type')).toBe('application/json')
    expect(JSON.parse(post.body)).toEqual({ githubToken: 'ghu_access' })
    expect(result).toEqual({ login: 'octo' })
    expect(fs.readFileSync(sessionPath, 'utf8').trim()).toBe('relay-sess-1')
    expect(fs.statSync(sessionPath).mode & 0o777).toBe(0o600)
    expect(lines.join('\n')).toContain('octo')
    expect(lines.join('\n')).not.toContain('relay-sess-1')
    expect(lines.join('\n')).not.toContain('ghu_access')
  })

  // LIVE-159 (#159): the bridge reads GitHub with the same user token, so it keeps it.
  it('saves the GitHub user token and refresh token at mode 600 beside the session, with the expiry from expires_in', async () => {
    await drive(login(fakeFetch([{ ...TOKENS, expires_in: 28_800, refresh_token_expires_in: 15_897_600 }])))
    const tokenPath = path.join(path.dirname(sessionPath), 'github-user-token.json')
    expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8'))).toEqual({ accessToken: 'ghu_access', refreshToken: 'ghr_refresh', expiresAt: polled()[0]!.at + 28_800_000 })
    expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600)
    expect(lines.join('\n')).not.toContain('ghr_refresh')
  })

  it('saves a user token with no expiry when GitHub sent no expires_in', async () => {
    await drive(login(fakeFetch([{ access_token: 'ghu_only', token_type: 'bearer' }])))
    expect(JSON.parse(fs.readFileSync(path.join(path.dirname(sessionPath), 'github-user-token.json'), 'utf8'))).toEqual({ accessToken: 'ghu_only' })
  })

  it('writes no user token file when the relay refuses the session', async () => {
    await expect(drive(login(fakeFetch([TOKENS], new Response('{}', { status: 401 }))))).rejects.toThrow(/401/)
    expect(fs.existsSync(path.join(path.dirname(sessionPath), 'github-user-token.json'))).toBe(false)
  })

  it('narrows a session file that already exists with wider permissions to mode 600', async () => {
    fs.mkdirSync(path.dirname(sessionPath), { recursive: true })
    fs.writeFileSync(sessionPath, 'old-session', { mode: 0o644 })
    await drive(login(fakeFetch([TOKENS])))
    expect(fs.readFileSync(sessionPath, 'utf8').trim()).toBe('relay-sess-1')
    expect(fs.statSync(sessionPath).mode & 0o777).toBe(0o600)
  })

  it('leaves refreshToken out of the relay request when GitHub issued none', async () => {
    await drive(login(fakeFetch([{ access_token: 'ghu_only', token_type: 'bearer' }])))
    const post = calls.find((c) => c.url === `${RELAY}/session`)!
    expect(JSON.parse(post.body)).toEqual({ githubToken: 'ghu_only' })
  })

  it('fails without writing a session when the relay answers 401', async () => {
    await expect(drive(login(fakeFetch([TOKENS], new Response('{}', { status: 401 }))))).rejects.toThrow(/401/)
    expect(fs.existsSync(sessionPath)).toBe(false)
  })

  it('fails without writing a session when the relay answers something that is not a session', async () => {
    await expect(drive(login(fakeFetch([TOKENS], Response.json({ nope: true }, { status: 201 }))))).rejects.toThrow(/session/)
    expect(calls.some((c) => c.url === `${RELAY}/session`)).toBe(true)
    expect(fs.existsSync(sessionPath)).toBe(false)
  })
})

describe('relayLoginMain', () => {
  const config = (extra: Record<string, unknown>): string => {
    const configPath = path.join(dir, 'config.json')
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        t3Url: 'http://127.0.0.1:3773',
        default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
        ...extra,
      }),
    )
    return configPath
  }

  it('reads the relay block from the config, logs in, and exits 0', async () => {
    const configPath = config({ relay: { url: RELAY, clientId: 'Iv1.client', sessionPath } })
    const code = await drive(relayLoginMain(configPath, { fetch: fakeFetch([TOKENS]), clock, log: (l) => lines.push(l) }))
    expect(code).toBe(0)
    expect(fs.readFileSync(sessionPath, 'utf8').trim()).toBe('relay-sess-1')
  })

  it('exits 1 and says the config needs a relay block when it has none', async () => {
    const configPath = config({})
    const code = await relayLoginMain(configPath, { fetch: fakeFetch([TOKENS]), clock, log: (l) => lines.push(l) })
    expect(code).toBe(1)
    expect(lines).toEqual([`relay-login: ${configPath} has no relay block; add { "relay": { "url": "https://...", "clientId": "..." } }`])
    expect(calls).toEqual([])
  })

  it('exits 1 and prints the failure when the login fails', async () => {
    const configPath = config({ relay: { url: RELAY, clientId: 'Iv1.client', sessionPath } })
    const code = await drive(relayLoginMain(configPath, { fetch: fakeFetch([{ error: 'access_denied' }]), clock, log: (l) => lines.push(l) }))
    expect(code).toBe(1)
    expect(lines.at(-1)).toBe('relay-login: authorization was denied on GitHub')
  })
})

describe('parseArgs relay-login', () => {
  it('routes relay-login with the rest of argv', () => {
    expect(parseArgs(['relay-login'])).toEqual({ command: 'relay-login', args: [] })
    expect(parseArgs(['relay-login', '--config', '/tmp/c.json'])).toEqual({ command: 'relay-login', args: ['--config', '/tmp/c.json'] })
  })
})
