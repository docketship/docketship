// docketship#133: `setup` writes the state store URL to DOCKETSHIP_STATE_URL in the env file, not to config.json, and its closing readiness run must see it.
// The clean-install job failed on `state-store: not configured` right after `setup --yes` installed the hub.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MINIMAL_CONFIG } from '../../src/config/config.js'
import { ports, type Ports } from '../../src/ports/index.js'
import { liveReadiness } from '../../src/readiness/live.js'
import { installPorts } from '../helpers/install-ports.js'

let dir: string
let restore: Ports | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'readiness-live-'))
  const base = { ...ports() }
  restore = installPorts({
    ...base,
    env: {
      ...base.env,
      get: () => undefined,
      all: () => ({}),
      run: async (file) => ({ stdout: `${file} 1.0.0`, stderr: '', exitCode: 0 }),
      fetch: async () => new Response('{}', { status: 200 }),
    },
  })
})

afterEach(() => {
  if (restore !== undefined) installPorts(restore)
  rmSync(dir, { recursive: true, force: true })
})

const configPath = (): string => join(dir, 'config.json')

describe('liveReadiness: the state-store check', () => {
  it('reads the store setup named in the env file when config.json names none', async () => {
    writeFileSync(configPath(), JSON.stringify(MINIMAL_CONFIG))
    writeFileSync(join(dir, 'env'), `DOCKETSHIP_STATE_URL=sqlite:${join(dir, 'hub-state.sqlite')}\n`)
    const report = await liveReadiness({ hubUrl: 'http://127.0.0.1:8977', expect: { stateStore: true } }, configPath())
    expect(report.results['state-store']).toMatchObject({ status: 'ok', summary: 'state-store sqlite' })
  })

  it("lets the config's stateStore.url beat the env file", async () => {
    writeFileSync(configPath(), JSON.stringify({ ...MINIMAL_CONFIG, stateStore: { url: 'memory:' } }))
    writeFileSync(join(dir, 'env'), `DOCKETSHIP_STATE_URL=sqlite:${join(dir, 'hub-state.sqlite')}\n`)
    const report = await liveReadiness({ hubUrl: 'http://127.0.0.1:8977', expect: { stateStore: true } }, configPath())
    expect(report.results['state-store']).toMatchObject({ status: 'ok', summary: 'state-store memory' })
  })

  it('still fails with the fix when neither the config nor the env file names a store', async () => {
    writeFileSync(configPath(), JSON.stringify(MINIMAL_CONFIG))
    const report = await liveReadiness({ hubUrl: 'http://127.0.0.1:8977', expect: { stateStore: true } }, configPath())
    expect(report.results['state-store']).toMatchObject({ status: 'fail', summary: 'state-store: not configured' })
  })
})
