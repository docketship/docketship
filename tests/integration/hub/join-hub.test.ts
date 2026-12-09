// docketship#2346: `join` against a live hub. The real redeem call (src/adapters/join-live.ts) talks to a hub app on a socket; the T3 CLI, env file and service install are fakes.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { fixedInstallStore } from '../../../src/adapters/fixed-install-live.js'
import { mergeEnvFile, redeemPairing, writeConfigIfAbsent } from '../../../src/adapters/join-live.js'
import { loadConfig } from '../../../src/config/config.js'
import { decodePairingCode } from '../../../src/core/pairing-code.js'
import { joinMachine, type JoinDeps } from '../../../src/onboard/join.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'hub-agent-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function startHub(): Promise<string> {
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({ token: TOKEN, version: '1', github: createHubGithub({ store: createMemoryStateStore(), repos: [] }), link, allowCommands: true })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    link.close()
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return base
}

/** A code the hub issues, with the hub URL it carries replaced by `base` (the test hub listens on loopback, so the page's own origin is the URL). */
async function issue(base: string): Promise<string> {
  const res = await fetch(`${base}/api/setup-page:pair`, { method: 'POST', headers: auth, body: JSON.stringify({ hubUrl: base }) })
  return ((await res.json()) as { code: string }).code
}

function fakes(over: Partial<JoinDeps> = {}): { deps: JoinDeps; written: Array<Record<string, string>>; installed: string[]; err: string[]; revoked: string[] } {
  const revoked: string[] = []
  const written: Array<Record<string, string>> = []
  const installed: string[] = []
  const err: string[] = []
  const deps: JoinDeps = {
    platform: 'linux',
    existingEnv: () => ({}),
    mintT3Token: async () => ({ ok: true, token: 't3-session', sessionId: 'sess-1' }),
    revokeT3Session: async (sessionId) => { revoked.push(sessionId); return { ok: true } },
    machineName: () => 'mac-mini',
    redeem: (hubUrl, code, machineName) => redeemPairing(hubUrl, code, machineName),
    writeEnv: (entries) => { written.push(entries) },
    writeConfig: () => ({ path: '/unused/config.json', written: false }),
    installAgent: async (hubUrl) => { installed.push(hubUrl); return { ok: true, detail: 'enabled' } },
    cliPath: '/opt/docketship/dist/cli.js',
    fixedInstall: fixedInstallStore('/unused: a global install copies nothing'),
    out: () => undefined,
    err: (line) => err.push(line),
    ...over,
  }
  return { deps, written, installed, err, revoked }
}

describe('join against a hub', () => {
  it('exchanges the code for a token of this machine\'s own, writes it and installs the agent for the hub URL in the code', async () => {
    const base = await startHub()
    const code = await issue(base)
    const f = fakes()
    expect(await joinMachine(code, f.deps)).toBe(0)
    expect(f.written).toEqual([{ DOCKETSHIP_HUB_URL: base, DOCKETSHIP_API_TOKEN: expect.any(String), DOCKETSHIP_TOKEN: 't3-session' }])
    expect(f.written[0]?.DOCKETSHIP_API_TOKEN).not.toBe(TOKEN)
    expect(f.installed).toEqual([base])
    expect(f.revoked).toEqual([])
  })

  // docketship#3: the written token is a named write token called after the machine; revoking it in Settings ends that machine's CLI access.
  it('writes a named write token called after the machine, and revoking it rejects the CLI of that machine', async () => {
    const base = await startHub()
    const f = fakes()
    expect(await joinMachine(await issue(base), f.deps)).toBe(0)
    const token = f.written[0]?.DOCKETSHIP_API_TOKEN ?? ''
    const listed = (await (await fetch(`${base}/api/api-tokens`, { headers: auth })).json()) as { tokens: Array<{ id: string; name: string; scope: string }> }
    expect(listed.tokens).toMatchObject([{ name: 'mac-mini', scope: 'write' }])
    const cli = (): Promise<Response> => fetch(`${base}/api/system`, { headers: { Authorization: `Bearer ${token}` } })
    expect((await cli()).status).toBe(200)
    expect((await fetch(`${base}/api/api-tokens/${listed.tokens[0]?.id}:revoke`, { method: 'POST', headers: auth, body: '{}' })).status).toBe(200)
    expect((await cli()).status).toBe(401)
  })

  it('refuses a code the second time, installs nothing, and says how to get a new code', async () => {
    const base = await startHub()
    const code = await issue(base)
    await joinMachine(code, fakes().deps)
    const second = fakes()
    expect(await joinMachine(code, second.deps)).toBe(1)
    expect(second.installed).toEqual([])
    expect(second.written).toEqual([])
    expect(second.err.join('\n')).toMatch(/already used.*This machine.*Issue a code/)
    expect(second.revoked).toEqual(['sess-1'])
  })

  it('says the hub cannot be reached when nothing listens at the URL in the code', async () => {
    const base = await startHub()
    const code = await issue(base)
    const dead = code.replace(/^dsp1\.[^.]+/, `dsp1.${Buffer.from('http://127.0.0.1:1').toString('base64url')}`)
    expect(decodePairingCode(dead)).toMatchObject({ ok: true, hubUrl: 'http://127.0.0.1:1' })
    const f = fakes()
    expect(await joinMachine(dead, f.deps)).toBe(1)
    expect(f.err.join('\n')).toContain('Could not reach the hub at http://127.0.0.1:1')
    expect(f.revoked).toEqual(['sess-1'])
  })
})

// docketship#5222: the agent join installs reads config.json at start, so join leaves one there; an owner's own file stays as it is.
describe('join and config.json', () => {
  it('writes a config.json that loadConfig accepts on a machine with none, and a second join keeps an existing one byte for byte', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'join-config-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const configPath = join(dir, 'docketship', 'config.json')
    const base = await startHub()
    const out: string[] = []
    const first = fakes({ writeConfig: () => writeConfigIfAbsent(configPath), out: (line) => out.push(line) })
    expect(await joinMachine(await issue(base), first.deps)).toBe(0)
    expect(loadConfig(configPath).t3Url).toBe('http://127.0.0.1:3773')
    expect(out.join('\n')).toContain(configPath)
    const mine = '{ "t3Url": "http://127.0.0.1:4000",   "default": { "modelSelection": { "instanceId": "x", "model": "y" }, "runtimeMode": "auto", "interactionMode": "plan" } }'
    writeFileSync(configPath, mine)
    const second = fakes({ writeConfig: () => writeConfigIfAbsent(configPath) })
    expect(await joinMachine(await issue(base), second.deps)).toBe(0)
    expect(readFileSync(configPath, 'utf8')).toBe(mine)
  })

  it('the real join deps write config.json in ~/.config/docketship', async () => {
    const home = mkdtempSync(join(tmpdir(), 'join-config-home-'))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    vi.stubEnv('HOME', home)
    vi.resetModules()
    cleanups.push(() => void vi.unstubAllEnvs())
    const { realJoinDeps } = await import('../../../src/adapters/join-live.js')
    const path = join(home, '.config', 'docketship', 'config.json')
    expect(realJoinDeps(() => undefined, () => undefined).writeConfig()).toEqual({ path, written: true })
    expect(loadConfig(path).default.runtimeMode).toBe('approval-required')
  })
})

describe('mergeEnvFile', () => {
  it('replaces a key in place, appends a new one, keeps other lines and creates the file owner-only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'join-env-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'config', 'env')
    mergeEnvFile(path, { DOCKETSHIP_HUB_URL: 'http://a' })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    writeFileSync(path, '# mine\nOTHER=1\nDOCKETSHIP_HUB_URL=http://old\n')
    mergeEnvFile(path, { DOCKETSHIP_HUB_URL: 'http://new', DOCKETSHIP_HUB_TOKEN: 'tok' })
    expect(readFileSync(path, 'utf8')).toBe('# mine\nOTHER=1\nDOCKETSHIP_HUB_URL=http://new\nDOCKETSHIP_HUB_TOKEN=tok\n')
  })
})
