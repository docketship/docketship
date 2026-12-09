// docketship#5156 (replaces #3291's exit 2): `hub serve` with no usable GitHub App starts, serves `/api/rows`, and polls its repos through the `gh` login.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { realTmpDir } from '../../helpers/tmp.js'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.resetModules()
})

const TOKEN = 'test-hub-token'
const BASE_CONFIG = {
  t3Url: 'http://127.0.0.1:3773',
  registryPath: '/nonexistent/registry.json',
  default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'approval-required', interactionMode: 'default' },
  stateStore: { url: 'memory:' },
}

/** Starts `serveLive` on a temp home and port 0, waits for its listening line, reads `/api/rows`, then stops it. */
async function serveWith(config: Record<string, unknown>, host?: string) {
  const home = realTmpDir('hub-no-app-')
  mkdirSync(join(home, '.config', 'docketship'), { recursive: true })
  writeFileSync(join(home, '.config', 'docketship', 'config.json'), JSON.stringify({ stateDir: join(home, 'state'), ...config }))
  vi.stubEnv('HOME', home)
  vi.stubEnv('DOCKETSHIP_HUB_TOKEN', TOKEN)
  vi.resetModules()
  const logs: string[] = []
  const errors: string[] = []
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void logs.push(String(line)))
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => void errors.push(String(line)))
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const { serveLive } = await import('../../../packages/hub/src/serve-live.ts')
  let stop: () => void = () => undefined
  const stopped = new Promise<void>((resolve) => {
    stop = resolve
  })
  const running = serveLive(
    { port: 0, ...(host === undefined ? {} : { host }), relay: false, noRelay: true, relaySession: undefined, allowCommands: false, storePath: join(home, 'hub.sqlite'), automationClasses: [], defaultMachine: undefined } as never,
    () => stopped,
    () => undefined,
  )
  const listening = async (): Promise<string | undefined> => {
    const deadline = Date.now() + 15_000
    for (;;) {
      const line = logs.find((entry) => entry.includes('hub listening on '))
      if (line !== undefined) return /hub listening on (\S+)/.exec(line)?.[1]
      if (Date.now() > deadline) return undefined
      const early = await Promise.race([running.then((code) => code), new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 25))])
      if (early !== undefined) return undefined
    }
  }
  const url = await listening()
  const rows = url === undefined ? undefined : await fetch(`${url}/api/rows`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  stop()
  const code = await running
  return { url, rowsStatus: rows?.status, code, logs, errors: errors.join('\n') }
}

describe('hub serve with no GitHub App (#5156)', () => {
  it('listens, serves /api/rows, and logs one line naming polling through the gh login', async () => {
    const result = await serveWith(BASE_CONFIG)
    expect(result.errors).not.toContain('no GitHub App: run docketship setup')
    expect(result.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(result.rowsStatus).toBe(200)
    expect(result.code).toBe(0)
    expect(result.logs.filter((line) => line.includes('through the gh login'))).toEqual([
      expect.stringContaining('no GitHub App: the hub polls each tracked repo through the gh login every 15 minutes; docketship github-app register adds events within seconds'),
    ])
  }, 30_000)

  it('treats an App whose key file is missing as no App: one line names the key path, and the hub listens', async () => {
    const result = await serveWith({ ...BASE_CONFIG, githubApp: { appId: 1, privateKeyPath: '/nonexistent/docketship-app.pem' } })
    expect(result.rowsStatus).toBe(200)
    expect(result.errors.split('\n').filter((line) => line.includes('/nonexistent/docketship-app.pem'))).toHaveLength(1)
    expect(result.logs.filter((line) => line.includes('through the gh login'))).toHaveLength(1)
  }, 30_000)
})

describe('hub serve logs the address it bound (#5215)', () => {
  it('--host 0.0.0.0 logs 0.0.0.0, not loopback', async () => {
    const result = await serveWith(BASE_CONFIG, '0.0.0.0')
    expect(result.url).toMatch(/^http:\/\/0\.0\.0\.0:\d+$/)
    expect(result.code).toBe(0)
  }, 30_000)
})
