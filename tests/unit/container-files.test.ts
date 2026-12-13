// docketship#101: the hub runs in a container. The compose file binds the port to the host's loopback and keeps config and state on two
// named volumes; the Dockerfile holds no secret name; the health probe exits non-zero on a down store or relay.
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { tmpDir } from '../helpers/tmp.js'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const read = (name: string): string => readFileSync(join(ROOT, name), 'utf8')

interface Compose {
  services: Record<string, { ports?: string[]; volumes?: string[]; env_file?: unknown; restart?: string }>
  volumes: Record<string, unknown>
}

/** Words that name a credential. The Dockerfile holds none of them: the token comes from the env file at run time. */
const SECRET_WORDS = /token|secret|password|private[ _]key|\.pem|relay-session|github-app/i

describe('docker-compose.yml', () => {
  const compose = parse(read('docker-compose.yml')) as Compose
  const hub = compose.services.hub

  it('publishes the hub port on the host loopback only', () => {
    expect(hub?.ports).toEqual(['127.0.0.1:8977:8977'])
  })

  it('keeps the config directory and the state directory on two named volumes', () => {
    const mounts = (hub?.volumes ?? []).map((entry) => entry.split(':'))
    expect(mounts.map(([, target]) => target).sort()).toEqual(['/home/node/.config/docketship', '/home/node/.local/state/docketship'])
    for (const [source] of mounts) {
      expect(source, 'a named volume has no path separator').not.toMatch(/[./~]/)
      expect(Object.keys(compose.volumes)).toContain(source)
    }
  })

  it('reads its settings from hub.env, which a missing file does not block (the config volume can hold the env file)', () => {
    expect(hub?.env_file).toEqual([{ path: 'hub.env', required: false }])
  })

  it('restarts the hub unless it was stopped on purpose', () => {
    expect(hub?.restart).toBe('unless-stopped')
  })
})

describe('Dockerfile', () => {
  const dockerfile = read('Dockerfile')
  const instructions = dockerfile
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))

  it('names no secret, no key file and no env file', () => {
    expect(dockerfile.match(SECRET_WORDS)?.[0]).toBeUndefined()
  })

  it('runs the published package on Node 24 as the non-root node user', () => {
    expect(instructions).toContain('FROM node:24-bookworm-slim')
    expect(instructions.some((line) => /^RUN .*npm install -g /.test(line))).toBe(true)
    expect(instructions).toContain('USER node')
  })

  it('serves on 0.0.0.0 inside the container so the port mapping reaches the hub', () => {
    expect(instructions).toContain('EXPOSE 8977')
    expect(instructions).toContain('CMD ["docketship", "hub", "serve", "--host", "0.0.0.0"]')
  })

  it('declares a health check that runs the probe script', () => {
    expect(instructions.some((line) => /^HEALTHCHECK .*CMD \["node", "\/usr\/local\/lib\/docketship\/healthcheck\.mjs"\]$/.test(line))).toBe(true)
  })

  it('has no syntax directive, so a build fetches no frontend image from docker.io before it starts (done-check item 1 hit DeadlineExceeded there)', () => {
    expect(dockerfile.split('\n').some((line) => /^#\s*syntax\s*=/i.test(line))).toBe(false)
  })

  it('creates the config and state directories owned by node, so a new named volume is writable', () => {
    const run = instructions.find((line) => line.startsWith('RUN mkdir'))
    expect(run).toContain('/home/node/.config/docketship')
    expect(run).toContain('/home/node/.local/state/docketship')
    expect(run).toContain('chown')
  })
})

describe('hub.env.example', () => {
  it('lists the variables the compose file expects, with no value filled in', () => {
    const keys = read('hub.env.example')
      .split('\n')
      .filter((line) => /^[A-Z_]+=/.test(line))
    expect(keys.map((line) => line.split('=')[0])).toEqual(expect.arrayContaining(['DOCKETSHIP_HUB_TOKEN', 'DOCKETSHIP_RELAY_URL', 'DOCKETSHIP_RELAY_CLIENT_ID']))
    for (const line of keys) expect(line.split('=')[1]).toBe('')
  })
})

describe('docker/healthcheck.mjs', () => {
  const SCRIPT = join(ROOT, 'docker', 'healthcheck.mjs')
  let server: Server | undefined
  afterEach(() => {
    server?.close()
    server = undefined
  })

  interface Seen {
    auth: string | undefined
    url: string | undefined
  }

  /** A hub stand-in that answers `/api/system/health` with `status` and `body`, and records what the probe sent. */
  async function hubAnswering(status: number, body: unknown): Promise<{ url: string; seen: Seen[] }> {
    const seen: Seen[] = []
    server = createServer((req: IncomingMessage, res) => {
      seen.push({ auth: req.headers.authorization, url: req.url })
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    return { url: `http://127.0.0.1:${(server?.address() as AddressInfo).port}/api/system/health`, seen }
  }

  const run = (env: Record<string, string>): Promise<{ code: number; stderr: string }> =>
    new Promise((resolve) => {
      execFile(process.execPath, [SCRIPT], { env, timeout: 15_000 }, (error, _stdout, stderr) => {
        resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 99, stderr })
      })
    })

  const up = { store: { status: 'up' }, relay: { status: 'up' } }

  it('exits 0 when the store and the relay are up, and sends the hub token as a bearer', async () => {
    const hub = await hubAnswering(200, up)
    const result = await run({ DOCKETSHIP_HEALTH_URL: hub.url, DOCKETSHIP_HUB_TOKEN: 'shared-secret' })
    expect(result.code).toBe(0)
    expect(hub.seen).toEqual([{ auth: 'Bearer shared-secret', url: '/api/system/health' }])
  })

  it('prefers the named API token over the shared hub token', async () => {
    const hub = await hubAnswering(200, up)
    await run({ DOCKETSHIP_HEALTH_URL: hub.url, DOCKETSHIP_HUB_TOKEN: 'shared', DOCKETSHIP_API_TOKEN: 'named' })
    expect(hub.seen[0]?.auth).toBe('Bearer named')
  })

  it('reads the token from the env file on the config volume when the process has none', async () => {
    const home = tmpDir('healthcheck-home-')
    mkdirSync(join(home, '.config', 'docketship'), { recursive: true })
    writeFileSync(join(home, '.config', 'docketship', 'env'), '# hub\nOTHER=1\nDOCKETSHIP_HUB_TOKEN=from-file\n')
    const hub = await hubAnswering(200, up)
    const result = await run({ DOCKETSHIP_HEALTH_URL: hub.url, HOME: home })
    expect(result.code).toBe(0)
    expect(hub.seen[0]?.auth).toBe('Bearer from-file')
  })

  it('exits 1 naming the store when the hub reports it down', async () => {
    const hub = await hubAnswering(200, { store: { status: 'down' }, relay: { status: 'up' } })
    const result = await run({ DOCKETSHIP_HEALTH_URL: hub.url, DOCKETSHIP_HUB_TOKEN: 't' })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('store is down')
  })

  it('exits 1 naming the relay when the hub reports it down', async () => {
    const hub = await hubAnswering(200, { store: { status: 'up' }, relay: { status: 'down' } })
    const result = await run({ DOCKETSHIP_HEALTH_URL: hub.url, DOCKETSHIP_HUB_TOKEN: 't' })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('relay is down')
  })

  it('treats a relay that is off and a store that is degraded as healthy', async () => {
    const hub = await hubAnswering(200, { store: { status: 'degraded' }, relay: { status: 'off' } })
    expect((await run({ DOCKETSHIP_HEALTH_URL: hub.url, DOCKETSHIP_HUB_TOKEN: 't' })).code).toBe(0)
  })

  it('exits 1 on a 401, without printing the token', async () => {
    const hub = await hubAnswering(401, { error: 'no' })
    const result = await run({ DOCKETSHIP_HEALTH_URL: hub.url, DOCKETSHIP_HUB_TOKEN: 'do-not-print' })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('401')
    expect(result.stderr).not.toContain('do-not-print')
  })

  it('exits 1 when nothing listens on the hub address', async () => {
    const result = await run({ DOCKETSHIP_HEALTH_URL: 'http://127.0.0.1:9/api/system/health', DOCKETSHIP_HUB_TOKEN: 't' })
    expect(result.code).toBe(1)
  })
})
