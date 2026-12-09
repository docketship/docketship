// #2825: `docketship agent run` exits 0 within 5 s of SIGTERM. The real CLI build runs as a child process against a fake hub and a fixture statev2.sqlite.
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { builtCliPath } from '../../helpers/built-cli.js'
import { tmpDir } from '../../helpers/tmp.js'
import { createFixture, T1 } from './agent-fixture.js'
import { startFakeHub, type FakeHub } from './fake-hub.js'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const exitOf = (child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> =>
  new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))

describe('agent run exits on SIGTERM (#2825)', () => {
  it('exits with code 0 within 5 s of SIGTERM after its open-threads worker has answered', async () => {
    const cli = builtCliPath()
    const fixture = createFixture()
    cleanups.push(() => fixture.close())
    fixture.thread('thr-a', T1)
    const hub: FakeHub = await startFakeHub()
    cleanups.push(() => hub.close())
    const home = tmpDir('agent-sigterm-home-')
    // The agent loads the bridge's config file; the copy of config.example.json under the temp HOME keeps it off the real one.
    mkdirSync(join(home, '.config', 'docketship'), { recursive: true })
    writeFileSync(join(home, '.config', 'docketship', 'config.json'), readFileSync(join(import.meta.dirname, '..', '..', '..', 'config.example.json'), 'utf8'))
    const child = spawn(process.execPath, [cli, 'agent', 'run', '--hub', hub.url], {
      env: { PATH: process.env.PATH ?? '', HOME: home, T3_STATE_DB: fixture.dbPath, DOCKETSHIP_HUB_TOKEN: 'sigterm-token', DOCKETSHIP_TOKEN: 'fake-t3-token' },
      stdio: 'ignore',
    })
    cleanups.push(() => void child.kill('SIGKILL'))
    const exited = exitOf(child)
    // A hub that accepts samples makes the agent take its activity sample at once; that read starts the open-threads worker and keeps it for later reads.
    await hub.waitFor((message) => message.kind === 'hello')
    hub.send({ v: 1, kind: 'welcome', accepts: ['samples'] })
    await hub.waitFor((message) => message.kind === 'samples' && message.activity !== undefined)
    const sentAt = Date.now()
    child.kill('SIGTERM')
    const result = await Promise.race([exited, new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 5000))])
    expect(result).toEqual({ code: 0, signal: null })
    expect(Date.now() - sentAt).toBeLessThan(5000)
  }, 90_000)
})
