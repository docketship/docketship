// #1069: six ports wrap the bridge's I/O, `createPorts` is the one place that builds them, and the test harness installs
// ports in which `gh`, other local programs, other hosts' HTTP and the T3 desktop app reject.
import { describe, expect, it } from 'vitest'
import { createPorts } from '../../../src/ports/compose.js'
import { ports } from '../../../src/ports/index.js'
import { installPorts } from '../../helpers/install-ports.js'
import type { Clock } from '../../../src/ports/types.js'
import { STATE_URL_ENV } from '../../../src/state/state-store.js'

describe('createPorts', () => {
  it('builds the six ports', () => {
    expect(Object.keys(createPorts()).sort()).toEqual(['clock', 'env', 'git', 'github', 'state', 't3'])
  })

  it('lays an override over the real adapters', () => {
    const clock: Clock = { now: () => 42, setTimeout: () => () => undefined }
    const built = createPorts({ clock })
    expect(built.clock.now()).toBe(42)
    expect(typeof built.git.run).toBe('function')
  })

  it('runs git through the real git port', async () => {
    const { stdout } = await createPorts().git.run(['--version'])
    expect(stdout).toMatch(/^git version /)
  })
})

describe('installPorts', () => {
  it('replaces what ports() returns and hands back the previous set', () => {
    const clockBefore = ports().clock
    const fixed = createPorts({ clock: { now: () => 7, setTimeout: () => () => undefined } })
    const previous = installPorts(fixed)
    expect(previous.clock).toBe(clockBefore)
    expect(ports().clock.now()).toBe(7)
    installPorts(previous)
    expect(ports().clock).toBe(clockBefore)
  })
})

describe('the test harness ports', () => {
  it('reject gh, other local programs, other hosts and the T3 desktop app', async () => {
    await expect(ports().github.run(['auth', 'status'])).rejects.toThrow(/not run under test/)
    expect(() => ports().github.runSync(['auth', 'status'])).toThrow(/not run under test/)
    await expect(ports().github.fetch('https://api.github.com/user')).rejects.toThrow(/not run under test/)
    await expect(ports().env.run('claude-swap', ['list'])).rejects.toThrow(/not run under test/)
    await expect(ports().env.fetch('https://openrouter.ai/api/v1/key')).rejects.toThrow(/not run under test/)
    await expect(ports().t3.app.open(['-a', 'T3 Code'])).rejects.toThrow(/not run under test/)
    await expect(ports().t3.app.fetch('http://127.0.0.1:9333/json')).rejects.toThrow(/not run under test/)
  })

  it('hide the shared store URL and still read the other environment variables', () => {
    process.env[STATE_URL_ENV] = 'sqlite:/elsewhere/state.sqlite'
    process.env.DOCKETSHIP_PORTS_PROBE = 'seen'
    try {
      expect(ports().env.get(STATE_URL_ENV)).toBeUndefined()
      expect(ports().env.all()[STATE_URL_ENV]).toBeUndefined()
      expect(ports().env.get('DOCKETSHIP_PORTS_PROBE')).toBe('seen')
    } finally {
      delete process.env[STATE_URL_ENV]
      delete process.env.DOCKETSHIP_PORTS_PROBE
    }
  })
})
