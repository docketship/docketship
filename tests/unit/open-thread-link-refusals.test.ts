// docketship#2273: the agent's `open` command builds a t3code:// link from T3's environment id and the thread id, and `openThreadLink` refuses a malformed one before it reaches `open`.
// These two shapes were refused by the bridge's open route tests; tests/unit/open-thread.test.ts holds the others.
import { describe, expect, it, vi } from 'vitest'
import { openThreadLink } from '../../src/t3/open-thread.js'

const ENV = '11111111-1111-4111-8111-111111111111'
const THREAD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

describe('openThreadLink refusals', () => {
  it.each([`t3code://threads/${ENV}/${THREAD}/extra`, `t3code://threads/not-a-uuid/${THREAD}`])('refuses %s without running open', async (bad) => {
    const run = vi.fn(async (_command: string, _args: string[]) => {})
    await expect(openThreadLink(bad, { appName: 'T3 Code (Nightly)', run })).rejects.toThrow('not a T3 thread link')
    expect(run).not.toHaveBeenCalled()
  })
})
