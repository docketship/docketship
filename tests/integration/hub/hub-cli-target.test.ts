// Where `hub get` and `hub call` send the bearer token: always the base URL's host, always under the base URL's path.
import { describe, expect, it } from 'vitest'
import { hubCli, type HubCliDeps } from '../../../packages/hub/src/cli.ts'

function run(argv: string[], base: string) {
  const urls: string[] = []
  const out: string[] = []
  const err: string[] = []
  const deps: HubCliDeps = {
    env: { DOCKETSHIP_HUB_URL: base, DOCKETSHIP_HUB_TOKEN: 'secret' },
    fetch: async (input) => {
      urls.push(String(input))
      return new Response('{}', { status: 200 })
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    pid: 1,
    tmpRoot: '/nonexistent',
    now: () => new Date(0),
    newId: () => 'id',
    untilStopped: () => new Promise<void>(() => undefined),
  }
  return hubCli(argv, deps).then((code) => ({ code, urls, err }))
}

describe('hub cli target resolution', () => {
  it.each(['//evil.example/x', 'http://evil.example/x', 'https://evil.example/x', '/\\evil.example/x'])('refuses the target %s without sending a request', async (target) => {
    for (const argv of [['get', target], ['call', target]]) {
      const result = await run(argv, 'http://127.0.0.1:1')
      expect(result.urls).toEqual([])
      expect(result.code).toBe(2)
    }
  })

  it('keeps the base URL path prefix', async () => {
    const get = await run(['get', '/api/system'], 'http://h:1/prefix')
    expect(get.urls).toEqual(['http://h:1/prefix/api/system'])
    const call = await run(['call', 'threads/abc:settle'], 'http://h:1/prefix/')
    expect(call.urls).toEqual(['http://h:1/prefix/api/threads/abc:settle'])
  })

  it('sends a plain base URL to the same host', async () => {
    const result = await run(['get', '/api/threads'], 'http://h:1')
    expect(result.urls).toEqual(['http://h:1/api/threads'])
  })
})
