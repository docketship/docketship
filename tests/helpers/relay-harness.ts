// LIVE-7 (#138): builds relay/src/index.ts with esbuild and runs it in Miniflare, with a fake GitHub behind
// outboundService. Plain vitest drives it because @cloudflare/vitest-pool-workers needs vitest 4.

import { createHmac } from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { z } from 'zod'
import { FakeGithub } from './relay-fake-github.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const WEBHOOK_SECRET = 'whsec-test'
export const GITHUB_CLIENT_ID = 'Iv1.test-client'
export const GITHUB_CLIENT_SECRET = 'client-secret-test'

interface CloseInfo {
  code: number
  reason: string
}

export interface BridgeClient {
  /** Every text frame received so far, in arrival order. */
  readonly frames: string[]
  /** Resolves once the upgrade succeeds; rejects when the relay refuses it. */
  readonly opened: Promise<void>
  readonly closed: Promise<CloseInfo>
  /** Resolves with the first `count` frames parsed as JSON (a non-JSON frame such as `pong` stays a string). */
  waitFor(count: number): Promise<unknown[]>
  send(text: string): void
  close(): void
}

/** A bridge that reads the relay's WebSocket frames itself; see `connectRaw`. */
export interface RawBridge {
  /** Resolves with the code of the first Close frame the relay sends. */
  readonly closeCode: Promise<number>
  /** Resolves once the first text frame (`ready`) has arrived. */
  readonly ready: Promise<void>
}

export interface DeliverOptions {
  id: string
  /** `null` sends a body with no `repository`, as GitHub's `ping` event does. */
  repo: string | null
  event?: string
  /** Secret that signs the body: the real one by default, another string for a forged signature, `null` for no header. */
  signWith?: string | null
  /** Sent instead of the signed body, so the signature no longer matches. */
  tamperedBody?: string
  /** The JSON body to sign, instead of the default for `repo`. */
  payload?: Record<string, unknown>
}

export interface RelayOptions {
  /** Milliseconds between the relay's repo-set alarms; the relay's default is one hour. */
  resyncIntervalMs?: number
  /** Replaces the Durable Object with a class whose constructor throws, so a request that wakes it answers 500. */
  wakeTripwire?: boolean
  /** Wraps the Durable Object's storage so the `/health` probe statement throws; every other statement runs. */
  storageFault?: boolean
}

const SessionReply = z.object({ session: z.string(), login: z.string() })

export class RelayHarness {
  private readonly clients = new Set<BridgeClient>()
  private readonly rawSockets = new Set<Duplex>()
  private readonly logged = new Set<string>()
  private newest: string | null = null
  private counter = 0

  constructor(
    readonly url: string,
    readonly github: FakeGithub,
    private readonly mf: Miniflare,
    /** Every line the relay worker logged, console.error included. */
    readonly logs: string[],
  ) {}

  /** The id of the newest delivery this harness sent that the relay logged; what the relay's `ready.head` holds. */
  get head(): string | null {
    return this.newest
  }

  /** Resolves with the first log line after index `from` that matches `pattern`; rejects after 3 seconds. */
  async waitForLog(pattern: RegExp, from = 0): Promise<string> {
    const deadline = Date.now() + 3_000
    for (;;) {
      const line = this.logs.slice(from).find((candidate) => pattern.test(candidate))
      if (line !== undefined) return line
      if (Date.now() > deadline) throw new Error(`no log line matched ${pattern}; saw: ${this.logs.slice(from).join(' | ')}`)
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  /** A string no other call to `uid` with the same prefix returns, so tests share one relay without sharing state. */
  uid(prefix: string): string {
    this.counter += 1
    return `${prefix}-${this.counter}`
  }

  async postSession(body: unknown): Promise<Response> {
    return fetch(`${this.url}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  async signIn(githubToken: string, refreshToken?: string): Promise<{ session: string; login: string }> {
    const response = await this.postSession({ githubToken, refreshToken })
    if (response.status !== 201) throw new Error(`POST /session answered ${response.status}`)
    return SessionReply.parse(await response.json())
  }

  async deliver(options: DeliverOptions): Promise<Response> {
    const { id, repo, event = 'push', signWith = WEBHOOK_SECRET, tamperedBody, payload } = options
    const signed = JSON.stringify(
      payload ?? (repo === null ? { zen: 'Keep it logically awesome.' } : { action: 'x', repository: { full_name: repo } }),
    )
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-github-delivery': id,
      'x-github-event': event,
    }
    if (signWith !== null) headers['x-hub-signature-256'] = `sha256=${createHmac('sha256', signWith).update(signed).digest('hex')}`
    const response = await fetch(`${this.url}/github/webhook`, {
      method: 'POST',
      headers,
      body: tamperedBody ?? signed,
      signal: AbortSignal.timeout(10_000),
    })
    const logged = response.status === 202 && repo !== null && tamperedBody === undefined && signWith === WEBHOOK_SECRET
    if (logged && !this.logged.has(id)) {
      this.logged.add(id)
      this.newest = id
    }
    return response
  }

  /** Sends a WebSocket upgrade request for `/bridge` and resolves with the HTTP status the relay answers (101 on success). */
  upgradeStatus(authorization?: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const request = http.request(`${this.url}/bridge`, {
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          ...(authorization === undefined ? {} : { Authorization: authorization }),
        },
      })
      request.on('response', (response) => {
        response.resume()
        resolve(response.statusCode ?? 0)
      })
      request.on('upgrade', (response, socket) => {
        socket.destroy()
        resolve(response.statusCode ?? 0)
      })
      request.on('error', reject)
      request.end()
    })
  }

  /** Opens `GET /bridge` with the session as a bearer token; the client closes in `stop` if a test leaves it open. */
  connect(session: string | null, after?: string): BridgeClient {
    const query = after === undefined ? '' : `?after=${encodeURIComponent(after)}`
    const headers = session === null ? {} : { Authorization: `Bearer ${session}` }
    // @ts-expect-error Node's WebSocket (undici) takes { headers }; the DOM typing offers only protocols.
    const socket = new WebSocket(`${this.url.replace(/^http/, 'ws')}/bridge${query}`, { headers })
    const frames: string[] = []
    const waiting = new Set<() => void>()
    socket.addEventListener('message', (event) => {
      frames.push(String(event.data))
      for (const wake of waiting) wake()
    })
    const opened = new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve())
      socket.addEventListener('error', () => reject(new Error('the relay refused the upgrade')))
    })
    opened.catch(() => {})
    // Node 22 (undici 6.22) fires `error` and never `close` when the upgrade gets a non-101 reply; Node 24 fires `error`,
    // then `close` 1006. The first of the two settles `closed`, as code 1006 for an error.
    const closed = new Promise<CloseInfo>((resolve) => {
      socket.addEventListener('error', () => resolve({ code: 1006, reason: '' }))
      socket.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason }))
    })
    const client: BridgeClient = {
      frames,
      opened,
      closed,
      waitFor: (count) =>
        new Promise((resolve, reject) => {
          const check = () => {
            if (frames.length < count) return
            clearTimeout(timer)
            waiting.delete(check)
            resolve(frames.slice(0, count).map(parseFrame))
          }
          const timer = setTimeout(() => {
            waiting.delete(check)
            reject(new Error(`expected ${count} frames, got ${frames.length}: ${frames.join(' | ')}`))
          }, 5_000)
          waiting.add(check)
          check()
        }),
      send: (text) => socket.send(text),
      close: () => socket.close(),
    }
    this.clients.add(client)
    return client
  }

  /**
   * Opens `GET /bridge` on a bare socket and reads the frames itself. Node's WebSocket reports a close only when the
   * TCP stream ends, and workerd ends it about 10 seconds after a hibernatable object sent the Close frame; the frame
   * itself arrives at once. The bridge echoes the Close frame, as a WebSocket client does, unless `echoClose` is false:
   * the relay's socket then stays in the closing state.
   */
  connectRaw(session: string, after?: string, options: { echoClose?: boolean } = {}): RawBridge {
    const query = after === undefined ? '' : `?after=${encodeURIComponent(after)}`
    let onText = () => {}
    const ready = new Promise<void>((resolve) => {
      onText = resolve
    })
    const closeCode = new Promise<number>((resolve, reject) => {
      const request = http.request(`${this.url}/bridge${query}`, {
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          Authorization: `Bearer ${session}`,
        },
      })
      request.on('response', (response) => reject(new Error(`the relay answered ${response.statusCode} instead of upgrading`)))
      request.on('error', reject)
      request.on('upgrade', (_response, socket, head) => {
        this.rawSockets.add(socket)
        let pending = Buffer.from(head)
        const drain = () => {
          for (let frame = readFrame(pending); frame !== null; frame = readFrame(pending)) {
            pending = pending.subarray(frame.size)
            if (frame.opcode === 0x1) onText()
            if (frame.opcode === 0x8) {
              const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005
              if (options.echoClose !== false) socket.end(maskedCloseFrame(code))
              resolve(code)
            }
          }
        }
        socket.on('data', (chunk: Buffer) => {
          pending = Buffer.concat([pending, chunk])
          drain()
        })
        socket.on('error', () => {})
        drain()
      })
      request.end()
    })
    closeCode.catch(() => {})
    return { ready, closeCode }
  }

  /** Closes every bridge a test left open and waits for the relay to see it. */
  async closeBridges(): Promise<void> {
    for (const socket of this.rawSockets) socket.destroy()
    this.rawSockets.clear()
    const open = [...this.clients]
    this.clients.clear()
    for (const client of open) client.close()
    await Promise.all(open.map((client) => client.closed))
  }

  async stop(): Promise<void> {
    await this.closeBridges()
    await this.mf.dispose()
  }
}

/** One WebSocket frame from the relay (unmasked, as servers send them), or null when `buffer` holds only part of one. */
function readFrame(buffer: Buffer): { opcode: number; payload: Buffer; size: number } | null {
  if (buffer.length < 2) return null
  const opcode = (buffer[0] ?? 0) & 0x0f
  let length = (buffer[1] ?? 0) & 0x7f
  let offset = 2
  if (length === 126) {
    if (buffer.length < 4) return null
    length = buffer.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (buffer.length < 10) return null
    length = Number(buffer.readBigUInt64BE(2))
    offset = 10
  }
  if (buffer.length < offset + length) return null
  return { opcode, payload: buffer.subarray(offset, offset + length), size: offset + length }
}

function maskedCloseFrame(code: number): Buffer {
  const mask = Buffer.from([1, 2, 3, 4])
  const payload = Buffer.alloc(2)
  payload.writeUInt16BE(code)
  return Buffer.concat([Buffer.from([0x88, 0x82]), mask, Buffer.from(payload.map((byte, index) => byte ^ (mask[index % 4] ?? 0)))])
}

function parseFrame(frame: string): unknown {
  try {
    return JSON.parse(frame)
  } catch {
    return frame
  }
}

/** A Relay whose sql.exec throws on the health probe statement, so the real probe code path meets a failing storage call. */
function storageFault(entry: string): string {
  const schema = JSON.stringify(path.join(root, 'relay/src/schema.ts'))
  return `import { Relay as Healthy } from ${JSON.stringify(entry)}
import { HEALTH_PROBE } from ${schema}
export { default } from ${JSON.stringify(entry)}
const wrapSql = (sql) => new Proxy(sql, { get: (target, key) => key === 'exec'
  ? (statement, ...bindings) => { if (statement === HEALTH_PROBE) throw new Error('storage fault: disk gone'); return target.exec(statement, ...bindings) }
  : typeof target[key] === 'function' ? target[key].bind(target) : target[key] })
const wrapStorage = (storage) => new Proxy(storage, { get: (target, key) => key === 'sql' ? wrapSql(target.sql) : typeof target[key] === 'function' ? target[key].bind(target) : target[key] })
export class Relay extends Healthy {
  constructor(ctx, env) {
    super(ctx, env)
    const faulty = new Proxy(ctx, { get: (target, key) => key === 'storage' ? wrapStorage(target.storage) : typeof target[key] === 'function' ? target[key].bind(target) : target[key] })
    Object.defineProperty(this, 'ctx', { value: faulty })
  }
}`
}

export async function startRelay(options: RelayOptions = {}): Promise<RelayHarness> {
  const entry = path.join(root, 'relay/src/index.ts')
  const tripwire = `export { default } from ${JSON.stringify(entry)}\nexport class Relay { constructor() { throw new Error('the Durable Object woke') } }`
  const wrapper = options.wakeTripwire === true ? tripwire : options.storageFault === true ? storageFault(entry) : null
  const bundle = await build({
    ...(wrapper === null ? { entryPoints: [entry] } : { stdin: { contents: wrapper, resolveDir: root, loader: 'ts' as const } }),
    outfile: 'relay.mjs',
    write: false,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:*'],
    logLevel: 'silent',
  })
  const github = new FakeGithub({ clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_CLIENT_SECRET })
  const logs: string[] = []
  const script = bundle.outputFiles[0]?.text
  if (script === undefined) throw new Error('esbuild produced no output for relay/src/index.ts')
  // Miniflare 5 takes a workers[] config; convertV4MiniflareOptions maps the single-worker v4 shape onto it.
  // The script is passed as text: a scriptPath outside the working directory fails to start workerd.
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: '2026-10-01',
      durableObjects: { RELAY: { className: 'Relay', useSQLite: true } },
      bindings: {
        WEBHOOK_SECRET,
        GITHUB_CLIENT_ID,
        GITHUB_CLIENT_SECRET,
        ...(options.resyncIntervalMs === undefined ? {} : { RESYNC_INTERVAL_MS: String(options.resyncIntervalMs) }),
      },
      outboundService: github.handle,
      handleStructuredLogs: (entry) => logs.push(`${entry.level}: ${entry.message}`),
    }),
  )
  const url = (await mf.ready).toString().replace(/\/$/, '')
  return new RelayHarness(url, github, mf, logs)
}
