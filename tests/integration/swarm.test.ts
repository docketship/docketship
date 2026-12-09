import { createServer, type Server } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { executeSwarm, type SwarmIo } from '../../src/cli/commands/swarm-cli.js'
import { createJourneyGate, createJourneyHost, type JourneyHostIo } from '../../src/verify/journey-run.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#953, #4012: `docketship swarm` sends each run to the hub as `POST /api/machines/{id}:journey`, which relays it to that machine's agent over the agent link. The hub here is a small
// HTTP server on a free port; the route itself is tested in tests/integration/hub/machine-journey.test.ts, and the agent's command in tests/integration/agent/journey-run.test.ts.
const TOKEN = 'hub-secret'
const SHA = 'b'.repeat(40)
const OTHER_SHA = 'c'.repeat(40)

type Answer = { status: number; body: unknown } | 'hang-up'
const run = (sha: string, ok: boolean, ms: number) => ({ ref: 'start-thread/start-offered', sha, ok, detail: ok ? 'rows >= 1' : 'rows >= 1: the page lists 0 rows', ms, buildMs: 50 })

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

async function hubWith(answer: (request: { path: string; token: string | null; body: unknown }, call: number) => Answer) {
  const seen: Array<{ path: string; token: string | null; body: unknown }> = []
  const server = createServer((req, res) => {
    let text = ''
    req.on('data', (chunk) => (text += String(chunk)))
    req.on('end', () => {
      const request = { path: req.url ?? '', token: req.headers.authorization === undefined ? null : req.headers.authorization.replace('Bearer ', ''), body: JSON.parse(text === '' ? 'null' : text) as unknown }
      seen.push(request)
      const out = answer(request, seen.length)
      if (out === 'hang-up') return void req.socket.destroy()
      res.writeHead(out.status, { 'content-type': 'application/json' }).end(JSON.stringify(out.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const port = (server.address() as { port: number }).port
  return { url: `http://127.0.0.1:${port}`, seen }
}

function io(hubUrl: string | null, over: Partial<SwarmIo> = {}): SwarmIo & { stdout: string; stderr: string } {
  const sink = { stdout: '', stderr: '' }
  return Object.assign(sink, {
    out: (text: string) => void (sink.stdout += text),
    err: (text: string) => void (sink.stderr += text),
    hub: () => (hubUrl === null ? null : { url: hubUrl, token: TOKEN }),
    headSha: () => SHA,
    fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
    timeoutMs: 5000,
    ...over,
  })
}

describe('docketship swarm (#953, #4012)', () => {
  it('prints the pass rate, p50, p95 and the sha of each run', async () => {
    const hub = await hubWith((_r, call) => ({ status: 200, body: run(SHA, true, [100, 200, 300, 400][call - 1] ?? 0) }))
    const out = io(hub.url)
    const code = await executeSwarm(['start-thread/start-offered', '--n', '4', '--env', 'beta', '--parallel', '1'], out)
    expect(code).toBe(0)
    expect(out.stdout).toContain('swarm start-thread/start-offered n=4 env=beta')
    expect(out.stdout).toContain('pass rate: 4/4 (100%), fail 0, gap 0')
    expect(out.stdout).toContain('p50: 200 ms, p95: 400 ms (4 completed runs)')
    expect(out.stdout.match(new RegExp(`sha ${SHA}`, 'g'))).toHaveLength(4)
  })

  it('posts each run to the hub for the machine named by --env, with the hub token, the journey and the sha', async () => {
    const hub = await hubWith(() => ({ status: 200, body: run(SHA, true, 10) }))
    await executeSwarm(['start-thread/start-offered', '--n', '2', '--env', 'beta', '--parallel', '1'], io(hub.url))
    expect(hub.seen).toEqual([
      { path: '/api/machines/beta:journey', token: TOKEN, body: { ref: 'start-thread/start-offered', sha: SHA } },
      { path: '/api/machines/beta:journey', token: TOKEN, body: { ref: 'start-thread/start-offered', sha: SHA } },
    ])
  })

  it('runs the sha given with --sha instead of the checkout head', async () => {
    const hub = await hubWith(() => ({ status: 200, body: run(OTHER_SHA, true, 10) }))
    await executeSwarm(['start-thread/start-offered', '--n', '1', '--env', 'beta', '--sha', OTHER_SHA], io(hub.url))
    expect(hub.seen[0]?.body).toEqual({ ref: 'start-thread/start-offered', sha: OTHER_SHA })
  })

  it('reports a run that drops out as a gap and does not count it as a pass', async () => {
    const hub = await hubWith((_r, call) => (call === 2 ? { status: 500, body: { message: 'the sandbox host fell over' } } : { status: 200, body: run(SHA, true, 100) }))
    const out = io(hub.url)
    const code = await executeSwarm(['start-thread/start-offered', '--n', '3', '--env', 'beta', '--parallel', '1'], out)
    expect(code).toBe(1)
    expect(out.stdout).toContain('pass rate: 2/3 (67%), fail 0, gap 1')
    expect(out.stdout).toMatch(/run 2: gap sha b{40} \(requested\)/)
    expect(out.stdout).toContain('the sandbox host fell over')
    expect(out.stdout).toContain('(2 completed runs)')
  })

  it('counts a failed journey as a fail, not a gap', async () => {
    const hub = await hubWith(() => ({ status: 200, body: run(SHA, false, 90) }))
    const out = io(hub.url)
    expect(await executeSwarm(['start-thread/start-offered', '--n', '2', '--env', 'beta'], out)).toBe(1)
    expect(out.stdout).toContain('pass rate: 0/2 (0%), fail 2, gap 0')
  })

  it('makes every run a gap when the hub is unreachable', async () => {
    const out = io('http://127.0.0.1:1')
    expect(await executeSwarm(['start-thread/start-offered', '--n', '2', '--env', 'beta'], out)).toBe(1)
    expect(out.stdout).toContain('pass rate: 0/2 (0%), fail 0, gap 2')
    expect(out.stdout).toContain('p50: -, p95: - (0 completed runs)')
  })

  it('reports a machine whose agent is not connected (503) as gaps and names the hub\'s message', async () => {
    const hub = await hubWith(() => ({ status: 503, body: { message: 'The agent of machine beta is not connected' } }))
    const out = io(hub.url)
    expect(await executeSwarm(['start-thread/start-offered', '--n', '1', '--env', 'beta'], out)).toBe(1)
    expect(out.stdout).toContain('gap 1')
    expect(out.stdout).toContain('The agent of machine beta is not connected')
  })

  it('exits 2 and names the feature map\'s message for a journey the sha does not hold', async () => {
    const hub = await hubWith(() => ({ status: 404, body: { message: 'the feature map has no journey nope/none' } }))
    const out = io(hub.url)
    expect(await executeSwarm(['nope/none', '--n', '2', '--env', 'beta'], out)).toBe(2)
    expect(out.stderr).toContain('beta: the feature map has no journey nope/none')
  })

  it('exits 2 and names DOCKETSHIP_HUB_URL when no hub is configured', async () => {
    const out = io(null)
    expect(await executeSwarm(['start-thread/start-offered', '--n', '2', '--env', 'beta'], out)).toBe(2)
    expect(out.stderr).toContain('DOCKETSHIP_HUB_URL')
  })

  it('prints the usage line and exits 2 for a bad ref, count or missing environment', async () => {
    const out = io('http://127.0.0.1:1')
    expect(await executeSwarm(['nonsense', '--n', '3', '--env', 'beta'], out)).toBe(2)
    expect(await executeSwarm(['a/b', '--n', '0', '--env', 'beta'], out)).toBe(2)
    expect(await executeSwarm(['a/b', '--n', '3'], out)).toBe(2)
    expect(out.stderr).toContain('usage: docketship swarm')
  })
})

// docketship#953: the agent runs at most `maxRuns` journeys at once; later requests wait their turn.
describe('createJourneyGate (#953, #4012)', () => {
  it('runs at most the limit at once and queues the rest in arrival order', async () => {
    const gate = createJourneyGate(2)
    let inFlight = 0
    let peak = 0
    const order: number[] = []
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        gate(async () => {
          order.push(i)
          inFlight += 1
          peak = Math.max(peak, inFlight)
          await new Promise((r) => setTimeout(r, 20))
          inFlight -= 1
        }),
      ),
    )
    expect(peak).toBe(2)
    expect(order).toEqual([0, 1, 2, 3, 4])
  })

  it('frees the slot when a run throws', async () => {
    const gate = createJourneyGate(1)
    await expect(gate(async () => { throw new Error('boom') })).rejects.toThrow('boom')
    await expect(gate(async () => 'next')).resolves.toBe('next')
  })
})

// docketship#1663: the real `createJourneyHost` over a fake checkout, build and page read.
describe('the journey host builds one checkout per sha (#1663)', () => {
  function host() {
    const calls: string[] = []
    const hostIo: JourneyHostIo = {
      checkoutAt: async (sha) => {
        const dir = tmpDir('swarm-checkout-')
        mkdirSync(join(dir, 'verify', 'features'), { recursive: true })
        writeFileSync(join(dir, 'verify', 'features', 'start-thread.md'), '# F\n\n## Journeys\n\n- start-offered: rows >= 1\n')
        calls.push(`checkout ${sha.slice(0, 1)}`)
        return { dir, cleanup: async () => void calls.push(`cleanup ${sha.slice(0, 1)}`) }
      },
      nodeBinDir: () => null,
      pathExists: () => false,
      build: async () => {
        calls.push('build')
        await new Promise((r) => setTimeout(r, 20))
      },
      page: async () => (calls.push('page'), { rows: [{ section: 'ready', actions: [] }], banners: [] }) as never,
      now: () => Date.now(),
    }
    return { calls, host: createJourneyHost(hostIo) }
  }
  const REF = 'start-thread/start-offered'

  it('runs one build and two page reads for two concurrent requests for one sha', async () => {
    const h = host()
    const [a, b] = await Promise.all([h.host.run({ ref: REF, sha: SHA }), h.host.run({ ref: REF, sha: SHA })])
    expect([a.kind, b.kind]).toEqual(['result', 'result'])
    expect(h.calls.filter((c) => c === 'build')).toHaveLength(1)
    expect(h.calls.filter((c) => c === 'page')).toHaveLength(2)
    expect(h.calls.filter((c) => c.startsWith('checkout'))).toHaveLength(1)
  })

  it('reports buildMs 0 for a run that reused the build', async () => {
    const h = host()
    const first = await h.host.run({ ref: REF, sha: SHA })
    const second = await h.host.run({ ref: REF, sha: SHA })
    expect(first).toMatchObject({ kind: 'result', buildMs: expect.any(Number) })
    expect((first as { buildMs: number }).buildMs).toBeGreaterThan(0)
    expect(second).toMatchObject({ kind: 'result', buildMs: 0 })
  })

  it('builds again for a second sha and removes the idle checkout of the first', async () => {
    const h = host()
    await h.host.run({ ref: REF, sha: SHA })
    await h.host.run({ ref: REF, sha: OTHER_SHA })
    expect(h.calls.filter((c) => c === 'build')).toHaveLength(2)
    expect(h.calls).toContain('cleanup b')
    expect(h.calls).not.toContain('cleanup c')
  })

  it('removes every held checkout when the host closes', async () => {
    const h = host()
    await h.host.run({ ref: REF, sha: SHA })
    expect(h.calls).not.toContain('cleanup b')
    await h.host.close()
    expect(h.calls).toContain('cleanup b')
  })
})
