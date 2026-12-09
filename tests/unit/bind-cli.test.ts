// #313 S4, #2233: `docketship bind <threadId> <subject>` posts to the hub's POST /api/rows/bindings with the hub bearer token.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../../src/cli.js'
import { runBind } from '../../src/cli/commands/bind-cli.js'
import { tmpDir } from '../helpers/tmp.js'

const URL_ = 'https://hub.example.test:8975'
const TOKEN = 'hub-token'
const SUBJECT = 'story:acme/widgets#5'

function run(argv: string[], answer: Response | Error) {
  let out = ''
  let err = ''
  const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    if (answer instanceof Error) throw answer
    return answer
  })
  const done = runBind(argv, { out: (t) => (out += t), err: (t) => (err += t), fetch: fetchFn as unknown as typeof fetch, hub: { url: URL_, token: TOKEN } })
  return { done, fetchFn, text: () => ({ out, err }) }
}

describe('docketship bind', () => {
  it('is a CLI command', () => {
    expect(parseArgs(['bind', 't-1', SUBJECT])).toEqual({ command: 'bind', args: ['t-1', SUBJECT] })
  })

  it('posts the thread id and subject to the hub with the bearer token and exits 0 on a 201', async () => {
    const { done, fetchFn, text } = run(['t-1', SUBJECT], Response.json({ threadId: 't-1', subject: SUBJECT, bound: true, row: { key: SUBJECT } }, { status: 201 }))
    expect(await done).toBe(0)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFn.mock.calls[0] ?? []
    expect(url).toBe(`${URL_}/api/rows/bindings`)
    expect(init?.method).toBe('POST')
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(JSON.parse(String(init?.body))).toEqual({ threadId: 't-1', subject: SUBJECT })
    expect(text().out).toContain(`t-1`)
    expect(text().out).toContain(SUBJECT)
  })

  it('exits 1 with the reason on stderr on a 409', async () => {
    const { done, text } = run(['t-1', SUBJECT], Response.json({ name: 'Conflict', message: `${SUBJECT} already has the current thread dk.x`, code: 409 }, { status: 409 }))
    expect(await done).toBe(1)
    expect(text().err).toContain(`${SUBJECT} already has the current thread dk.x`)
    expect(text().out).toBe('')
  })

  it('exits 1 with the hub message on a 404 or 400', async () => {
    const notListed = run(['t-1', SUBJECT], Response.json({ name: 'NotFound', message: 'T3 does not list thread t-1', code: 404 }, { status: 404 }))
    expect(await notListed.done).toBe(1)
    expect(notListed.text().err).toContain('T3 does not list thread t-1')
  })

  it('exits 1 naming the hub url when the hub cannot be reached', async () => {
    const { done, text } = run(['t-1', SUBJECT], new TypeError('fetch failed'))
    expect(await done).toBe(1)
    expect(text().err).toContain(URL_)
  })

  it('exits 2 with usage for a missing argument or an extra argument, without calling the bridge', async () => {
    for (const argv of [[], ['t-1'], ['t-1', SUBJECT, 'extra']]) {
      const { done, fetchFn, text } = run(argv, Response.json({}))
      expect(await done, argv.join(' ')).toBe(2)
      expect(text().err).toContain('usage: docketship bind <threadId> <subject>')
      expect(fetchFn).not.toHaveBeenCalled()
    }
  })

  it('says the thread was already bound when the hub answers bound false', async () => {
    const { done, text } = run(['t-1', SUBJECT], Response.json({ threadId: 't-1', subject: SUBJECT, bound: false, row: { key: SUBJECT } }, { status: 201 }))
    expect(await done).toBe(0)
    expect(text().out).toContain('already bound')
    expect(text().out).not.toMatch(/^bound /)
  })

  it('reads the env file next to the --config it is given', async () => {
    const dir = tmpDir('bind-cli-')
    writeFileSync(join(dir, 'env'), 'DOCKETSHIP_HUB_URL=https://hub.config.test:8975\nDOCKETSHIP_HUB_TOKEN=config-token\n')
    const fetchFn = vi.fn(async () => Response.json({ bound: true, row: null }, { status: 201 }))
    const code = await runBind(['--config', join(dir, 'config.json'), 't-1', SUBJECT], { out: () => undefined, err: () => undefined, fetch: fetchFn as unknown as typeof fetch, env: {} })
    expect(code).toBe(0)
    const [url, init] = (fetchFn.mock.calls as unknown as Array<[string, RequestInit]>)[0] ?? []
    expect(url).toBe('https://hub.config.test:8975/api/rows/bindings')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer config-token')
  })

  it('names a 403 from a hub that runs without --allow-commands', async () => {
    const { done, text } = run(['t-1', SUBJECT], Response.json({ name: 'Forbidden', message: 'commands are off on this hub', code: 403 }, { status: 403 }))
    expect(await done).toBe(1)
    expect(text().err).toContain('commands are off on this hub')
  })

  it('reads the hub url and token from the env file when none is injected', async () => {
    const dir = tmpDir('bind-cli-')
    const envFile = join(dir, 'env')
    writeFileSync(envFile, 'DOCKETSHIP_HUB_URL=https://hub.file.test:8975\nDOCKETSHIP_HUB_TOKEN=file-token\n')
    const fetchFn = vi.fn(async () => Response.json({ row: null }, { status: 201 }))
    const code = await runBind(['t-1', SUBJECT], { out: () => undefined, err: () => undefined, fetch: fetchFn as unknown as typeof fetch, envFile, env: {} })
    expect(code).toBe(0)
    const [url, init] = (fetchFn.mock.calls as unknown as Array<[string, RequestInit]>)[0] ?? []
    expect(url).toBe('https://hub.file.test:8975/api/rows/bindings')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer file-token')
  })

  it('exits 1 naming DOCKETSHIP_HUB_URL when no hub is configured, without calling anything', async () => {
    const dir = tmpDir('bind-cli-')
    const fetchFn = vi.fn(async () => Response.json({}))
    let err = ''
    const code = await runBind(['t-1', SUBJECT], { out: () => undefined, err: (t) => (err += t), fetch: fetchFn as unknown as typeof fetch, envFile: join(dir, 'missing'), env: {} })
    expect(code).toBe(1)
    expect(err).toContain('DOCKETSHIP_HUB_URL')
    expect(fetchFn).not.toHaveBeenCalled()
  })
})
