import { describe, expect, it } from 'vitest'
import { threadIdFor } from '../../src/launch/ids.js'
import { parseThreadUrl, threadUrl } from '../../src/t3/thread-index.js'

describe('threadUrl and parseThreadUrl', () => {
  const ENV = '11111111-1111-4111-8111-111111111111'
  const THREAD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const URL_OK = `t3code://threads/${ENV}/${THREAD}`
  const DK = threadIdFor('flux:EP:_1-login-retry', THREAD)

  it('builds the threads host that T3 routes (pingdotgg/t3code#18454)', () => {
    expect(threadUrl(ENV, THREAD)).toBe(URL_OK)
  })

  it('extracts both ids from a strict t3code threads link', () => {
    expect(parseThreadUrl(URL_OK)).toEqual({ environmentId: ENV, threadId: THREAD })
  })

  it.each([
    `t3code://thread/${ENV}/${THREAD}`,
    `${URL_OK}x`,
    `${URL_OK}/`,
    'https://x/y',
    `t3code://threads/${ENV}`,
    `t3code://threads/${ENV}/${THREAD}"; alert(1)`,
  ])('rejects %s', (bad) => expect(parseThreadUrl(bad)).toBeNull())

  it('extracts a dk. thread id', () => {
    expect(parseThreadUrl(`t3code://threads/${ENV}/${DK}`)).toEqual({ environmentId: ENV, threadId: DK })
  })

  it.each([`dk.${THREAD}`, `dk..${THREAD}`, `dk.abc.not-a-uuid`, `${DK}x`, `${DK}/`, `${DK}"; alert(1)`, `dk.a b.${THREAD}`])(
    'rejects the malformed dk. id %s',
    (bad) => expect(parseThreadUrl(`t3code://threads/${ENV}/${bad}`)).toBeNull(),
  )
})
