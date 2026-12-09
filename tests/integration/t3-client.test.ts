import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { http, HttpResponse, passthrough } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createT3Client } from '../../src/t3/client.js'
import { ProtocolMismatchError, T3Error } from '../../src/t3/errors.js'

const BASE = 'http://127.0.0.1:3773'
const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

/** #494: the shell read runs on a worker thread, which msw (patching this thread's fetch) cannot see, so shell tests answer from a real local server. */
async function withShellServer<R>(status: number, body: unknown, run: (baseUrl: string) => Promise<R>): Promise<R> {
  const shellServer = createServer((_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((listening) => shellServer.listen(0, '127.0.0.1', listening))
  try {
    return await run(`http://127.0.0.1:${(shellServer.address() as AddressInfo).port}`)
  } finally {
    await new Promise((closed) => shellServer.close(closed))
  }
}

const client = () => createT3Client({ baseUrl: BASE, token: 'tok' })

describe('T3 client', () => {
  it('passes the protocol check when the server reports version 2', async () => {
    server.use(
      http.get(`${BASE}/.well-known/t3/environment`, () =>
        HttpResponse.json({ serverVersion: '0.0.46-nightly.20261005.2676', orchestrationProtocolVersion: 2, extra: true }),
      ),
    )
    await expect(client().assertProtocol()).resolves.toBeUndefined()
  })

  it('refuses a server on another protocol version, naming both', async () => {
    server.use(
      http.get(`${BASE}/.well-known/t3/environment`, () =>
        HttpResponse.json({ serverVersion: '0.0.40', orchestrationProtocolVersion: 1 }),
      ),
    )
    const error = await client().assertProtocol().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ProtocolMismatchError)
    expect(String(error)).toContain('protocol 1')
    expect(String(error)).toContain('speaks 2')
  })

  it('sends the bearer token and the orchestration-protocol header to shell (PICKER-53)', async () => {
    // #494: the shell read runs on a worker thread, which msw (patching this thread's fetch) cannot see, so a real local server answers.
    let seen: { auth: string | undefined; protocolHeader: string | undefined } | null = null
    const shellServer = createServer((req, res) => {
      seen = { auth: req.headers.authorization, protocolHeader: req.headers['x-t3-orchestration-protocol'] as string | undefined }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ projects: [], threads: [] }))
    })
    await new Promise<void>((listening) => shellServer.listen(0, '127.0.0.1', listening))
    try {
      const shell = createT3Client({ baseUrl: `http://127.0.0.1:${(shellServer.address() as AddressInfo).port}`, token: 'tok' }).shell()
      await expect(shell).resolves.toEqual({ projects: [], threads: [] })
    } finally {
      await new Promise((closed) => shellServer.close(closed))
    }
    expect(seen).toEqual({ auth: 'Bearer tok', protocolHeader: '2' })
  })

  it('posts project.create to /api/projects/mutate with the bearer token and returns the project (CONFIG-234, #294)', async () => {
    let seen: { auth: string | null; body: unknown } | null = null
    server.use(
      http.post(`${BASE}/api/projects/mutate`, async ({ request }) => {
        seen = { auth: request.headers.get('authorization'), body: await request.json() }
        return HttpResponse.json({ id: 'p-1', workspaceRoot: '/state/clones/docketship', title: 'docketship' })
      }),
    )
    const result = await client().createProject({ commandId: 'c-1', projectId: 'p-1', title: 'docketship', workspaceRoot: '/state/clones/docketship', createdAt: '2026-10-08T12:00:00.000Z' })
    expect(result).toEqual({ id: 'p-1', workspaceRoot: '/state/clones/docketship' })
    expect(seen).toEqual({
      auth: 'Bearer tok',
      body: { type: 'project.create', commandId: 'c-1', projectId: 'p-1', title: 'docketship', workspaceRoot: '/state/clones/docketship', createdAt: '2026-10-08T12:00:00.000Z' },
    })
  })

  it('names the status when project.create fails', async () => {
    server.use(http.post(`${BASE}/api/projects/mutate`, () => HttpResponse.text('nope', { status: 500 })))
    const error = await client().createProject({ commandId: 'c', projectId: 'p', title: 't', workspaceRoot: '/w', createdAt: 'x' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(T3Error)
    expect(String(error)).toContain('500')
  })

  it('mints a WS ticket with the bearer token before dispatching thread.delete over RPC (PICKER-53)', async () => {
    // A successful ticket mint would make deleteThread() open a real /ws connection next
    // (rpc.test.ts covers the plain-object wire shape launchThreadRequest()/deleteThreadRequest()
    // build, with no Effect or transport involved; the live contract test covers the full round
    // trip, Effect schema encode/decode included, against a real protocol-2 T3 server).
    // This test's base URL is not a real server, so the ticket mint must fail here on purpose:
    // that keeps this test from ever reaching a real network socket while still proving the
    // bearer token reaches the ticket-mint request.
    let seen: { auth: string | null; method: string } | null = null
    server.use(
      http.post(`${BASE}/api/auth/websocket-ticket`, ({ request }) => {
        seen = { auth: request.headers.get('authorization'), method: request.method }
        return HttpResponse.json({ error: 'no ticket in this test' }, { status: 401 })
      }),
    )
    const error = await client()
      .deleteThread({ commandId: 'c1', threadId: 't1' })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(T3Error)
    expect(String(error)).toContain('401')
    expect(seen).toEqual({ auth: 'Bearer tok', method: 'POST' })
  })

  it('turns a 200 ticket response with the wrong shape into a T3Error naming the mismatch', async () => {
    server.use(http.post(`${BASE}/api/auth/websocket-ticket`, () => HttpResponse.json({ notATicket: true })))
    const error = await client()
      .deleteThread({ commandId: 'c1', threadId: 't1' })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(T3Error)
    expect(String(error)).toContain('unexpected shape')
  })

  it('turns a rejected token into a T3Error with the status and body', async () => {
    const error = await withShellServer(401, { _tag: 'EnvironmentUnauthorized' }, (baseUrl) => createT3Client({ baseUrl, token: 'tok' }).shell().catch((e: unknown) => e))
    expect(error).toBeInstanceOf(T3Error)
    expect(String(error)).toContain('401')
  })

  it('turns a refused connection into a T3Error naming the server', async () => {
    const offline = createT3Client({ baseUrl: 'http://127.0.0.1:1', token: 'tok' })
    const error = await offline.shell().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(T3Error)
    expect(String(error)).toContain('T3 unreachable at http://127.0.0.1:1')
  })
})

describe('a thread detail read (#863)', () => {
  // An on-thread read reaches the local server through msw; a worker read never meets msw.
  beforeEach(() => server.use(http.get(/^http:\/\/127\.0\.0\.1:\d+\/api\/orchestration\/threads\//, () => passthrough())))

  /** A detail body past 1 MB: 3000 turn items that each carry 400 bytes the cancelled-question read never uses, plus the sibling lists T3 sends. */
  const bigDetail = {
    snapshotSequence: 9,
    projection: {
      runtimeRequests: [{ id: 'r1', kind: 'user_input', status: 'cancelled', createdAt: '2026-10-20T00:00:00.000Z', resolvedAt: '2026-10-20T00:01:00.000Z', payload: 'x'.repeat(300) }],
      turnItems: [
        ...Array.from({ length: 3000 }, (_, i) => ({ type: 'command_execution', id: `i${i}`, output: 'y'.repeat(400) })),
        { type: 'user_input_request', id: 'q1', requestId: 'r1', questions: [{ question: 'Ship it?' }], extra: 'z'.repeat(100) },
      ],
      messages: [{ id: 'm1', role: 'assistant', text: 'Done.', streaming: false, createdAt: '2026-10-20T00:02:00.000Z', updatedAt: '2026-10-20T00:03:00.000Z', attachments: ['v'.repeat(100)] }],
      activities: Array.from({ length: 500 }, (_, i) => ({ id: `a${i}`, summary: 'w'.repeat(400) })),
    },
  }

  it('(#980) reads the receipt id from the target T3 thread projection', async () => {
    const body = { projection: { messages: [{ id: 'receipt', role: 'user', text: 'wake' }, { id: 'reply', role: 'assistant' }] } }
    await withShellServer(200, body, async (baseUrl) => {
      const target = createT3Client({ baseUrl, token: 'tok' })
      expect(await target.messageReceipt!('thread', 'receipt')).toBe('receipt')
      expect(await target.messageReceipt!('thread', 'reply')).toBeNull()
      expect(await target.messageReceipt!('thread', 'missing')).toBeNull()
    })
  })

  it('keeps the runtime requests, turn items and message fields the detail read uses, and nothing else of the projection', async () => {
    const detail = await withShellServer(200, bigDetail, (baseUrl) => createT3Client({ baseUrl, token: 'tok' }).threadDetail!('t1'))
    expect(JSON.stringify(bigDetail).length).toBeGreaterThan(1_000_000)
    expect(Object.keys(detail).sort()).toEqual(['messages', 'runtimeRequests', 'turnItems'])
    expect(detail.runtimeRequests).toEqual([{ id: 'r1', kind: 'user_input', status: 'cancelled', createdAt: '2026-10-20T00:00:00.000Z', resolvedAt: '2026-10-20T00:01:00.000Z' }])
    expect(detail.messages).toEqual([{ id: 'm1', role: 'assistant', text: 'Done.', streaming: false, createdAt: '2026-10-20T00:02:00.000Z', updatedAt: '2026-10-20T00:03:00.000Z' }])
    expect(detail.turnItems).toHaveLength(3001)
    expect(detail.turnItems.at(-1)).toEqual({ type: 'user_input_request', requestId: 'r1', questions: [{ question: 'Ship it?' }] })
  })

  it('does not parse the whole body on this thread', async () => {
    const parse = vi.spyOn(JSON, 'parse')
    try {
      await withShellServer(200, bigDetail, (baseUrl) => createT3Client({ baseUrl, token: 'tok' }).threadDetail!('t1'))
      const longest = Math.max(0, ...parse.mock.calls.map(([text]) => String(text).length))
      // The full body is over 1.7 MB; the worker hands back a few hundred KB at most.
      expect(longest).toBeLessThan(300_000)
    } finally {
      parse.mockRestore()
    }
  })
})
