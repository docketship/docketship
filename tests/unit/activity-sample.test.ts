import { describe, expect, it } from 'vitest'
import { sampleActivity, type ThreadSeen } from '../../src/activity/sample.js'

const t = (threadId: string, running: boolean): ThreadSeen => ({ threadId, running })

describe('sampleActivity', () => {
  it('counts running threads and reports no events on the first sample', () => {
    const { entry } = sampleActivity('alpha', 1000, undefined, [t('a', true), t('b', false)])
    expect(entry).toEqual({ host: 'alpha', t: 1000, running: 1, opened: 0, closed: 0, paused: 0 })
  })

  it('reports a new thread as opened, a vanished one as closed, and a running-to-idle one as paused', () => {
    const first = sampleActivity('alpha', 1000, undefined, [t('a', true), t('b', true)])
    const second = sampleActivity('alpha', 2000, first.next, [t('a', false), t('c', true)])
    expect(second.entry).toEqual({ host: 'alpha', t: 2000, running: 1, opened: 1, closed: 1, paused: 1 })
  })
})
