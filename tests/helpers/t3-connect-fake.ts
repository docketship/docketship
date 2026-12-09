// A loopback stand-in for T3 Connect: a relay that checks the DPoP proof the way the real one must, and remote T3s that answer a thread shell read.
// Shared by the bridge test (tests/integration/t3-connect-environments.test.ts) and the `explain` test (tests/integration/explain-cli.test.ts).
import { createHash, createPublicKey, verify } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export const ACCESS_TOKEN = 'relay-access-token'

const minutesAgo = (n: number): string => new Date(Date.now() - n * 60_000).toISOString()

const servers: Server[] = []

/** Closes every server a test started through this file. */
export async function closeFakeServers(): Promise<void> {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))))
}

const b64url = (buffer: Buffer): string => buffer.toString('base64url')

const listen = (server: Server): Promise<string> => {
  servers.push(server)
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)))
}

/** A remote T3 that lists one thread (`running` unless `status` says otherwise, with `latestRunId` `run-1`) and wants `Bearer <credential>`. */
export function remoteT3(thread: string, credential: string, shell: { status?: string; latestRunId?: string } = {}): Promise<string> {
  return listen(
    createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/.well-known/t3/environment') {
        return void res.end(JSON.stringify({ environmentId: `t3-${thread.slice(0, 8)}`, label: 'Remote', platform: { os: 'darwin', arch: 'arm64' }, serverVersion: '0.9.0', orchestrationProtocolVersion: 2, capabilities: {} }))
      }
      if (req.url === '/api/orchestration/shell') {
        if (req.headers.authorization !== `Bearer ${credential}`) return void res.writeHead(401).end('{}')
        return void res.end(
          JSON.stringify({
            schemaVersion: 1, snapshotSequence: 10, projects: [], archivedThreads: [],
            threads: [
              {
                id: thread, projectId: 'proj-1', title: 'Story', branch: 'story/x', worktreePath: '/m/w', createdAt: minutesAgo(10), updatedAt: minutesAgo(1),
                archivedAt: null, deletedAt: null, settledAt: null, settledOverride: null, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: thread },
                pullRequests: [], latestRunId: shell.latestRunId ?? 'run-1', latestRunRequestedAt: minutesAgo(10), activeRunId: 'run-1', status: shell.status ?? 'running', pendingRuntimeRequest: null,
                latestVisibleMessage: { id: 'msg-1', role: 'assistant', text: 'On it.', updatedAt: minutesAgo(1) },
              },
            ],
          }),
        )
      }
      res.writeHead(404).end('{}')
    }),
  )
}

export interface RelayCall {
  method: string
  path: string
  headers: IncomingHttpHeaders
  body: string
  /** Why the DPoP proof on this call is wrong; null when it verifies. */
  dpopProblem: string | null
}

/** A T3 Connect relay that answers only a DPoP-bound access token, and lists `environments`. */
export function relay(environments: Array<{ environmentId: string; label: string; httpBaseUrl: string; credential: string }>): Promise<{ origin: string; calls: RelayCall[] }> {
  const calls: RelayCall[] = []
  const proofProblem = (headers: IncomingHttpHeaders, method: string, url: string, origin: string): string | null => {
    const proof = headers.dpop
    if (typeof proof !== 'string') return 'no dpop header'
    const [h, p, s] = proof.split('.')
    if (h === undefined || p === undefined || s === undefined) return 'dpop is not a JWT'
    const header = JSON.parse(Buffer.from(h, 'base64url').toString()) as { typ?: string; alg?: string; jwk?: JsonWebKey }
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString()) as { htm?: string; htu?: string; ath?: string; jti?: string; iat?: number }
    if (header.typ !== 'dpop+jwt' || header.alg !== 'ES256' || header.jwk === undefined) return `bad dpop header ${JSON.stringify(header)}`
    if ('d' in header.jwk) return 'dpop header carries the private key'
    const ok = verify('sha256', Buffer.from(`${h}.${p}`), { key: createPublicKey({ key: header.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))
    if (!ok) return 'dpop signature does not verify'
    if (payload.htm !== method || payload.htu !== `${origin}${url}`) return `dpop htm/htu ${payload.htm} ${payload.htu}`
    if (payload.ath !== b64url(createHash('sha256').update(ACCESS_TOKEN).digest())) return 'dpop ath does not hash the access token'
    if (typeof payload.jti !== 'string' || typeof payload.iat !== 'number') return 'dpop lacks jti or iat'
    return null
  }
  let origin = ''
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = req.url ?? ''
      const method = req.method ?? 'GET'
      const call: RelayCall = { method, path: url, headers: req.headers, body: Buffer.concat(chunks).toString(), dpopProblem: proofProblem(req.headers, method, url, origin) }
      calls.push(call)
      res.setHeader('content-type', 'application/json')
      if (req.headers.authorization !== `DPoP ${ACCESS_TOKEN}` || call.dpopProblem !== null) return void res.writeHead(401).end('{"error":"unauthorized"}')
      if (method === 'GET' && url === '/v1/environments') {
        return void res.end(JSON.stringify({ environments: environments.map((e) => ({ environmentId: e.environmentId, label: e.label, endpoint: { httpBaseUrl: e.httpBaseUrl, wsBaseUrl: e.httpBaseUrl.replace('http', 'ws'), providerKind: 'manual' }, linkedAt: minutesAgo(100) })) }))
      }
      const connect = /^\/v1\/environments\/([^/]+)\/connect$/.exec(url)
      const env = connect === null ? undefined : environments.find((e) => e.environmentId === connect[1])
      if (method === 'POST' && env !== undefined) {
        return void res.end(JSON.stringify({ environmentId: env.environmentId, endpoint: { httpBaseUrl: env.httpBaseUrl, wsBaseUrl: env.httpBaseUrl.replace('http', 'ws'), providerKind: 'manual' }, credential: env.credential, expiresAt: new Date(Date.now() + 600_000).toISOString() }))
      }
      res.writeHead(404).end('{}')
    })
  })
  return listen(server).then((url) => {
    origin = url
    return { origin: url, calls }
  })
}
