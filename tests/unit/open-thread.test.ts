import { describe, expect, it, vi } from 'vitest'
import { threadIdFor } from '../../src/launch/ids.js'
import { openThreadLink } from '../../src/t3/open-thread.js'
import { createT3Commands, type T3CommandClient } from '../../packages/agent/src/index.js'

const ENV = '11111111-1111-4111-8111-111111111111'
const THREAD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const URL_OK = `t3code://threads/${ENV}/${THREAD}`

describe('openThreadLink', () => {
  it('runs open -a on the named app with the threads link, and touches no DevTools port', async () => {
    const run = vi.fn(async (_command: string, _args: string[]) => {})
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    await openThreadLink(URL_OK, { appName: 'T3 Code (Nightly)', run })
    expect(run.mock.calls).toEqual([['open', ['-a', 'T3 Code (Nightly)', URL_OK]]])
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it('opens a dk. thread id', async () => {
    const run = vi.fn(async (_command: string, _args: string[]) => {})
    const dk = threadIdFor('flux:EP:_1-login-retry', THREAD)
    await openThreadLink(`t3code://threads/${ENV}/${dk}`, { appName: 'T3 Code (Nightly)', run })
    expect(run.mock.calls).toEqual([['open', ['-a', 'T3 Code (Nightly)', `t3code://threads/${ENV}/${dk}`]]])
  })

  it.each([`t3code://thread/${ENV}/${THREAD}`, `${URL_OK} --flag`, 'https://x/y', `t3code://threads/-a Calculator/${THREAD}`])(
    'refuses %s without running open',
    async (bad) => {
      const run = vi.fn(async (_command: string, _args: string[]) => {})
      await expect(openThreadLink(bad, { appName: 'T3 Code (Nightly)', run })).rejects.toThrow('not a T3 thread link')
      expect(run).not.toHaveBeenCalled()
    },
  )

  it('rejects with the runner error when open exits non-zero', async () => {
    const run = vi.fn(async () => {
      throw new Error('open exited 1')
    })
    await expect(openThreadLink(URL_OK, { appName: 'T3 Code (Nightly)', run })).rejects.toThrow('open exited 1')
  })
})

describe('the agent open command', () => {
  const commands = (env: string | null, opened: string[]) =>
    createT3Commands({ client: {} as T3CommandClient, newId: () => 'id', openThread: async (link) => void opened.push(link), environmentId: () => env })
  const open = (c: ReturnType<typeof commands>, extra: { environmentId?: string }) => c.run({ v: 1, kind: 'open', requestId: 'q', threadId: THREAD, ...extra }, new Map(), 'machine-1')

  it('builds the link from the environment id the command carries when it has one', async () => {
    const opened: string[] = []
    await open(commands('local-env', opened), { environmentId: ENV })
    expect(opened).toEqual([URL_OK])
  })

  it('builds the link from the agent\'s own environment id when the command carries none', async () => {
    const opened: string[] = []
    await open(commands(ENV, opened), {})
    expect(opened).toEqual([URL_OK])
  })
})
