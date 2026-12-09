// #3300: `docketship hub get` and `hub call` send a named API token (`DOCKETSHIP_API_TOKEN`); the shared `DOCKETSHIP_HUB_TOKEN` works for one more minor version and prints a deprecation line.
import { describe, expect, it } from 'vitest'
import { hubCli, type HubCliDeps } from '../../packages/hub/src/cli.ts'

function run(argv: string[], env: Record<string, string>) {
  const auth: Array<string | null> = []
  const err: string[] = []
  const deps: HubCliDeps = {
    env: { DOCKETSHIP_HUB_URL: 'http://h:1', ...env },
    fetch: async (_input, init) => {
      auth.push(new Headers(init?.headers).get('authorization'))
      return new Response('{}', { status: 200 })
    },
    out: () => undefined,
    err: (line) => err.push(line),
    pid: 1,
    tmpRoot: '/nonexistent',
    now: () => new Date(0),
    newId: () => 'id',
    untilStopped: () => new Promise<void>(() => undefined),
  }
  return hubCli(argv, deps).then((code) => ({ code, auth, err }))
}

describe('hub cli credentials (#3300)', () => {
  it('sends DOCKETSHIP_API_TOKEN and prints nothing about deprecation', async () => {
    const result = await run(['get', '/api/system'], { DOCKETSHIP_API_TOKEN: 'dsk_named', DOCKETSHIP_HUB_TOKEN: 'shared' })
    expect(result.auth).toEqual(['Bearer dsk_named'])
    expect(result.err).toEqual([])
  })

  it('falls back to DOCKETSHIP_HUB_TOKEN with one deprecation line', async () => {
    const result = await run(['get', '/api/system'], { DOCKETSHIP_HUB_TOKEN: 'shared' })
    expect(result.code).toBe(0)
    expect(result.auth).toEqual(['Bearer shared'])
    expect(result.err).toHaveLength(1)
    expect(result.err[0]).toContain('DOCKETSHIP_HUB_TOKEN is deprecated')
  })

  it('lets --token win and prints nothing', async () => {
    const result = await run(['get', '/api/system', '--token', 'flag'], { DOCKETSHIP_HUB_TOKEN: 'shared' })
    expect(result.auth).toEqual(['Bearer flag'])
    expect(result.err).toEqual([])
  })

  it('names both variables when no token is set', async () => {
    const result = await run(['get', '/api/system'], {})
    expect(result.code).toBe(2)
    expect(result.err.join('\n')).toContain('DOCKETSHIP_API_TOKEN')
  })
})
