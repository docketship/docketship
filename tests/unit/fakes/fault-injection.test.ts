// #1070: every fake port takes the same five faults. Each case drives one port's real interface and reads what a caller of that port sees.
import { describe, expect, it } from 'vitest'
import { fakeClock } from '../../helpers/fakes/clock.js'
import { fakeEnv } from '../../helpers/fakes/env.js'
import { cut, FAULTS, faultInjector } from '../../helpers/fakes/fault.js'
import { fakeGit } from '../../helpers/fakes/git.js'
import { fakeGitHub } from '../../helpers/fakes/github.js'
import { fakeState } from '../../helpers/fakes/state.js'
import { fakeStateStore } from '../../helpers/fakes/store.js'
import { fakeT3 } from '../../helpers/fakes/t3.js'
import { RunError } from '../../../src/ports/types.js'

describe('the fault injector', () => {
  it('lists the five faults a fake takes, after the healthy state', () => {
    expect(FAULTS).toEqual(['up', 'down', 'slow', 'flapping', 'rate-limited', 'partial'])
  })

  it('answers ok for up, down for down, and alternates down and ok for flapping from a down first call', async () => {
    const up = faultInjector()
    expect(await up.verdict()).toBe('ok')
    const down = faultInjector({ fault: 'down' })
    expect(await down.verdict()).toBe('down')
    const flapping = faultInjector({ fault: 'flapping' })
    expect([await flapping.verdict(), await flapping.verdict(), await flapping.verdict(), await flapping.verdict()]).toEqual(['down', 'ok', 'down', 'ok'])
  })

  it('answers ok after waiting slowMs for slow, and counts every call', async () => {
    const slow = faultInjector({ fault: 'slow', slowMs: 30 })
    const started = Date.now()
    expect(await slow.verdict()).toBe('ok')
    expect(Date.now() - started).toBeGreaterThanOrEqual(25)
    expect(slow.calls).toBe(1)
  })

  it('answers the rate-limited and partial verdicts, and set() changes the fault for the next call', async () => {
    const f = faultInjector({ fault: 'rate-limited' })
    expect(await f.verdict()).toBe('rate-limited')
    f.set('partial')
    expect(await f.verdict()).toBe('partial')
    f.set('up')
    expect(await f.verdict()).toBe('ok')
    expect(f.calls).toBe(3)
  })
})

describe('fakeGitHub', () => {
  const script = { run: () => '{"items":[1,2,3,4]}', fetch: () => new Response('{"items":[1,2,3,4]}') }

  it('serves the script while up and records each gh call', async () => {
    const gh = fakeGitHub(script)
    expect((await gh.run(['api', 'x'])).stdout).toBe('{"items":[1,2,3,4]}')
    expect(gh.runs).toEqual([['api', 'x']])
  })

  it('fails run with a RunError naming the connection when down, and with the rate-limit text when rate-limited', async () => {
    const gh = fakeGitHub(script, 'down')
    await expect(gh.run(['api', 'x'])).rejects.toMatchObject({ name: 'RunError', stderr: expect.stringContaining('error connecting to api.github.com') })
    gh.fault.set('rate-limited')
    await expect(gh.run(['api', 'x'])).rejects.toMatchObject({ stderr: expect.stringContaining('API rate limit exceeded') })
    expect(() => gh.runSync(['api', 'x'])).toThrow(RunError)
  })

  it('cuts the body in half when partial, and answers fetch 403 with x-ratelimit-remaining 0 when rate-limited', async () => {
    const gh = fakeGitHub(script, 'partial')
    expect((await gh.run(['api', 'x'])).stdout).toBe(cut('{"items":[1,2,3,4]}'))
    expect(await (await gh.fetch('https://api.github.com/x')).text()).toBe(cut('{"items":[1,2,3,4]}'))
    gh.fault.set('rate-limited')
    const res = await gh.fetch('https://api.github.com/x')
    expect([res.status, res.headers.get('x-ratelimit-remaining')]).toEqual([403, '0'])
    gh.fault.set('down')
    await expect(gh.fetch('https://api.github.com/x')).rejects.toThrow('fetch failed')
  })
})

describe('fakeGit', () => {
  it('runs the script while up, fails with git exit 128 when down, and cuts stdout in half when partial', async () => {
    const git = fakeGit({ run: () => 'abcdefgh\n' })
    expect((await git.run(['rev-parse', 'HEAD'])).stdout).toBe('abcdefgh\n')
    git.fault.set('down')
    await expect(git.run(['status'])).rejects.toMatchObject({ code: 128, stderr: expect.stringContaining('not a git repository') })
    git.fault.set('partial')
    expect(git.runSync(['rev-parse', 'HEAD']).stdout).toBe('abcd')
    git.fault.set('rate-limited')
    await expect(git.run(['fetch'])).rejects.toMatchObject({ stderr: expect.stringContaining('429') })
  })
})

describe('fakeT3', () => {
  it('serves the client while up, and the port opens the db it was given', async () => {
    const t3 = fakeT3()
    expect(await t3.t3.shell()).toEqual({ projects: [], threads: [] })
    const db = t3.port.openDb(':memory:')
    db.exec('CREATE TABLE a (b TEXT)')
    db.close()
  })

  it('fails the client and the port when down, and recovers when set up again (a restart)', async () => {
    const t3 = fakeT3()
    t3.fault.set('down')
    await expect(t3.t3.shell()).rejects.toMatchObject({ name: 'T3Error' })
    expect(() => t3.port.openDb(':memory:')).toThrow('unable to open database file')
    await expect(t3.port.fetch('http://127.0.0.1:3773/x')).rejects.toThrow('fetch failed')
    t3.fault.set('up')
    expect(await t3.t3.shell()).toEqual({ projects: [], threads: [] })
  })

  it('answers 429 over HTTP and a locked db when rate-limited, and an empty db with no tables when partial', async () => {
    const t3 = fakeT3()
    t3.fault.set('rate-limited')
    expect((await t3.port.fetch('http://127.0.0.1:3773/x')).status).toBe(429)
    expect(() => t3.port.openDb(':memory:')).toThrow('database is locked')
    t3.fault.set('partial')
    const db = t3.port.openDb(':memory:')
    expect(() => db.prepare('SELECT * FROM orchestration_v2_projection_threads').all()).toThrow('no such table')
  })

  it('records every settle attempt, successful or not, and every launch', async () => {
    const t3 = fakeT3()
    await t3.t3.settleThread({ threadId: 't1', commandId: 'c1' } as never)
    t3.fault.set('down')
    await expect(t3.t3.settleThread({ threadId: 't1', commandId: 'c2' } as never)).rejects.toThrow()
    expect(t3.settleAttempts).toHaveLength(2)
    expect(t3.settled).toHaveLength(1)
  })
})

describe('fakeState', () => {
  it('opens an in-memory db while up, throws when down, and opens a db whose writes fail when partial', () => {
    const state = fakeState()
    state.port.openDb(':memory:').exec('CREATE TABLE a (b TEXT)')
    state.fault.set('down')
    expect(() => state.port.openDb(':memory:')).toThrow('unable to open database file')
    state.fault.set('partial')
    const db = state.port.openDb(':memory:')
    expect(() => db.exec('CREATE TABLE c (d TEXT)')).toThrow('readonly')
    state.fault.set('rate-limited')
    expect(() => state.port.openDb(':memory:')).toThrow('database is locked')
  })
})

describe('fakeClock', () => {
  it('fires a timer at its time while up, never when down, twice as late when slow, and every other timer when flapping', () => {
    const clock = fakeClock(1000)
    const fired: string[] = []
    clock.setTimeout(() => fired.push('up'), 100)
    expect(clock.fireNext()).toBe(1100)
    clock.fault.set('down')
    clock.setTimeout(() => fired.push('down'), 100)
    expect(clock.scheduled()).toBe(0)
    clock.fault.set('slow')
    clock.setTimeout(() => fired.push('slow'), 100)
    expect(clock.fireNext()).toBe(1300)
    clock.fault.set('flapping')
    clock.setTimeout(() => fired.push('a'), 10)
    clock.setTimeout(() => fired.push('b'), 10)
    clock.fireNext()
    clock.fireNext()
    expect(fired).toEqual(['up', 'slow', 'b'])
  })

  it('coalesces timers to one second when rate-limited, and lags now() by half when partial', () => {
    const clock = fakeClock(0)
    clock.fault.set('rate-limited')
    clock.setTimeout(() => undefined, 10)
    expect(clock.fireNext()).toBe(1000)
    clock.fault.set('partial')
    clock.tick(100)
    expect(clock.now()).toBe(1050)
  })
})

describe('fakeEnv', () => {
  it('reads variables, runs programs and fetches while up, and fails each when down', async () => {
    const env = fakeEnv({ vars: { A: '1' }, run: () => 'out', fetch: () => new Response('{"ok":true}') })
    expect(env.env.get('A')).toBe('1')
    expect((await env.env.run('tailscale', ['status'])).stdout).toBe('out')
    expect(await (await env.env.fetch('http://peer/x')).json()).toEqual({ ok: true })
    env.fault.set('down')
    await expect(env.env.run('tailscale', ['status'])).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(env.env.fetch('http://peer/x')).rejects.toThrow('fetch failed')
    expect(() => env.env.spawnDetached('claude', [], { env: {}, logPath: '/dev/null' })).toThrow(RunError)
  })

  it('answers 429 when rate-limited and a cut body when partial', async () => {
    const env = fakeEnv({ fetch: () => new Response('{"ok":true,"more":1}') })
    env.fault.set('rate-limited')
    expect((await env.env.fetch('http://peer/x')).status).toBe(429)
    env.fault.set('partial')
    expect(await (await env.env.fetch('http://peer/x')).text()).toBe(cut('{"ok":true,"more":1}'))
  })
})

describe('fakeStateStore', () => {
  it('stores while up, rejects every command when down, and rejects writes but serves reads when partial', async () => {
    const store = fakeStateStore()
    await store.store.set('k', 1)
    expect(await store.store.get('k')).toBe(1)
    store.fault.set('down')
    await expect(store.store.get('k')).rejects.toThrow('ECONNREFUSED')
    store.fault.set('partial')
    expect(await store.store.get('k')).toBe(1)
    await expect(store.store.set('k', 2)).rejects.toThrow('READONLY')
    store.fault.set('rate-limited')
    await expect(store.store.get('k')).rejects.toThrow('max number of clients reached')
  })

  it('writes the store dependency to the health registry the way the redis adapter does', async () => {
    const seen: Array<[string, string, string | undefined]> = []
    const store = fakeStateStore({ health: { set: (id, status, reason) => void seen.push([id, status, reason]) } })
    await store.store.get('k')
    store.fault.set('down')
    await expect(store.store.get('k')).rejects.toThrow()
    expect(seen).toEqual([['store', 'up', undefined], ['store', 'down', 'connect ECONNREFUSED 127.0.0.1:6379']])
  })
})
