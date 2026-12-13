// #135: `docketship doctor` requests a repo token through the hub's `repos/:owner/:name:token` route with each credential kind the machine's env file holds,
// and fails naming the kind and the route when the hub refuses one. On 2026-12-10 the route refused `api-write` with 403 and `health` still read every machine up.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runDoctor } from '../../src/cli/commands/doctor-cli.js'
import type { DoctorProbes } from '../../src/cli/commands/doctor-machine.js'
import { SUPPORTED_T3 } from '../../src/t3/supported.js'
import { T3_READ_SCHEMA } from '../../src/t3/read-schema.js'
import { DOCKETSHIP_LABELS } from '../../src/core/docketship-labels.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'

const API_TOKEN = 'dk_api_write_secret_value'
const MACHINE_TOKEN = 'machine_secret_value'

const servers: Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })
})

/** A hub whose token route answers each bearer from `answers` (a status, or 200 with an installation token); any other route answers 404. Records each request line. */
async function hubRig(answers: Record<string, number>): Promise<{ url: string; requests: string[] }> {
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '')
    const status = req.url === '/api/repos/acme/app:token' ? (answers[bearer] ?? 401) : 404
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(status === 200 ? JSON.stringify({ token: 'ghs_installation', expiresAt: '2026-12-13T21:00:00.000Z' }) : JSON.stringify({ message: 'forbidden' }))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests }
}

function registry(): string {
  const path = join(tmpDir('docketship-doctor-repo-token-'), 'projects.json')
  writeFileSync(path, JSON.stringify([{ name: 'app', dir: '/work/app', tracker: 'github acme/app' }]))
  return path
}

function probes(repoToken: DoctorProbes['repoToken']): DoctorProbes {
  return {
    nodeVersion: '24.1.0',
    nodeRange: '>=24',
    run: async (file) => (file === 'tailscale' ? JSON.stringify({ Self: { DNSName: 'hub.example.test.' } }) : `${file} 1.0.0`),
    t3Environment: async () => ({ serverVersion: '0.1.8', orchestrationProtocolVersion: SUPPORTED_T3.protocol }),
    t3DbPath: '/home/u/.t3/userdata/statev2.sqlite',
    t3Columns: (table) => (T3_READ_SCHEMA as Record<string, readonly string[]>)[table]?.slice() ?? null,
    t3Url: 'http://127.0.0.1:3773',
    hubToken: 'set',
    config: { githubApp: true, stateStore: 'sqlite', relay: false },
    repoToken,
  }
}

async function doctor(repoToken: DoctorProbes['repoToken']): Promise<{ code: number; text: string }> {
  const lines: string[] = []
  const out = (line: string): void => void lines.push(line)
  const code = await runDoctor(['--registry', registry()], { out, err: out, gh: fakeGitHub({ run: async (args) => (args.includes('--paginate') ? DOCKETSHIP_LABELS.map((label) => label.name).join('\n') : 'acme/app\n') }), machine: probes(repoToken) })
  return { code, text: lines.join('\n') }
}

describe('docketship doctor: repo-token (#135)', () => {
  it('fails naming the credential kind and the route when the hub refuses api-write on the token route', async () => {
    const hub = await hubRig({ [API_TOKEN]: 403, [MACHINE_TOKEN]: 200 })
    const { code, text } = await doctor({ hubUrl: hub.url, credentials: [{ name: 'DOCKETSHIP_API_TOKEN', value: API_TOKEN }, { name: 'DOCKETSHIP_HUB_TOKEN', value: MACHINE_TOKEN }], fetch })

    expect(code).toBe(1)
    expect(text).toMatch(/^fail repo-token DOCKETSHIP_API_TOKEN: POST \/api\/repos\/acme\/app:token answered 403; fix: .+$/m)
    expect(text).toMatch(/^ok repo-token DOCKETSHIP_HUB_TOKEN: POST \/api\/repos\/acme\/app:token returned a token$/m)
    expect(hub.requests).toEqual(['POST /api/repos/acme/app:token', 'POST /api/repos/acme/app:token'])
  })

  it('passes once per credential kind in the env file when each gets a token, and prints no credential value', async () => {
    const hub = await hubRig({ [API_TOKEN]: 200, [MACHINE_TOKEN]: 200 })
    const { code, text } = await doctor({ hubUrl: hub.url, credentials: [{ name: 'DOCKETSHIP_API_TOKEN', value: API_TOKEN }, { name: 'DOCKETSHIP_HUB_TOKEN', value: MACHINE_TOKEN }], fetch })

    expect(code).toBe(0)
    expect(text.match(/^ok repo-token /gm)).toHaveLength(2)
    expect(text).toContain('ok repo-token DOCKETSHIP_API_TOKEN:')
    expect(text).toContain('ok repo-token DOCKETSHIP_HUB_TOKEN:')
    for (const secret of [API_TOKEN, MACHINE_TOKEN, 'ghs_installation']) expect(text).not.toContain(secret)
  })

  it('fails when the hub is unreachable and names the route', async () => {
    const { code, text } = await doctor({ hubUrl: 'http://127.0.0.1:1', credentials: [{ name: 'DOCKETSHIP_API_TOKEN', value: API_TOKEN }], fetch })

    expect(code).toBe(1)
    expect(text).toMatch(/^fail repo-token DOCKETSHIP_API_TOKEN: POST \/api\/repos\/acme\/app:token could not reach the hub/m)
    expect(text).not.toContain(API_TOKEN)
  })

  it('skips with the missing piece named when the env file holds no hub URL or no credential', async () => {
    const noUrl = await doctor({ hubUrl: undefined, credentials: [{ name: 'DOCKETSHIP_API_TOKEN', value: API_TOKEN }], fetch })
    expect(noUrl.code).toBe(0)
    expect(noUrl.text).toContain('skip repo-token: DOCKETSHIP_HUB_URL is not set')

    const noCredential = await doctor({ hubUrl: 'http://127.0.0.1:1', credentials: [], fetch })
    expect(noCredential.code).toBe(0)
    expect(noCredential.text).toContain('skip repo-token: neither DOCKETSHIP_API_TOKEN nor DOCKETSHIP_HUB_TOKEN is set')
  })

  it('does not run the check when the machine checks carry no repo-token probe', async () => {
    const { text } = await doctor(undefined)
    expect(text).not.toContain('repo-token')
  })
})
