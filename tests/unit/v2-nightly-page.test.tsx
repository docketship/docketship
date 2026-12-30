// @vitest-environment jsdom
// `/nightly`: what each review did, in plain words, with nothing to press.
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HubStatusReviewView } from '../../src/page/hub-setup-types.js'
import { NightlyV2 } from '../../src/page/v2/nightly-v2.js'
import { forgetReads } from '../../src/page/v2/read-cache.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(() => {
  cleanup()
  localStorage.clear()
  forgetReads()
})

const VIEW: HubStatusReviewView = {
  enabled: true, time: '09:00', defaults: { enabled: false, time: '09:00' },
  reports: [
    { dueAt: '2026-12-24T09:00:00.000Z', kind: 'report', stalls: [], repairs: [{ repair: 'settleFinished', subject: 'story:acme/app#1', threadId: 't1', result: 'repaired', detail: 'settled thread t1' }], stories: ['https://github.com/docketship/docketship/issues/9'] },
    { dueAt: '2026-12-23T09:00:00.000Z', kind: 'skipped', error: 'gh: HTTP 502' },
  ],
}

function mount(statusReview: () => Promise<HubStatusReviewView>): void {
  render(<NightlyV2 api={{ statusReview }} storage={memoryStorage()} now={() => new Date('2026-12-24T15:00:00.000Z')} timeZone="America/New_York" loadBuild={async () => null} loadAttention={async () => []} />)
}

describe('NightlyV2', () => {
  it('lists each night newest first with what was done and a link to each subject', async () => {
    mount(async () => VIEW)
    const latest = await screen.findByRole('region', { name: 'Thursday, December 24' })
    expect(within(latest).getByText('Closed 1 finished thread')).toBeTruthy()
    expect(within(latest).getByRole('link', { name: 'app #1' }).getAttribute('href')).toBe('https://github.com/acme/app/issues/1')
    expect(within(latest).getByRole('link', { name: 'docketship #9' })).toBeTruthy()
    expect(latest.textContent).not.toContain('settleFinished')
    expect(screen.getByRole('region', { name: 'Wednesday, December 23' }).textContent).toContain('could not run: gh: HTTP 502')
    expect(screen.getByText('Next one at 4:00 AM')).toBeTruthy()
  })

  it('lists each eval case next to its last score, and names a case that fell', async () => {
    const evals = { kind: 'scored' as const, costUsd: 1.88, cases: [{ id: 'ship-chained-on-check', passed: 1, conclusive: 3, previous: { passed: 3, conclusive: 3 } }, { id: 'stale-pr-push', passed: 3, conclusive: 3, previous: { passed: 3, conclusive: 3 } }] }
    mount(async () => ({ ...VIEW, reports: [{ dueAt: '2026-12-24T09:00:00.000Z', kind: 'report', stalls: [], repairs: [], stories: [], evals }] }))
    const latest = await screen.findByRole('region', { name: 'Thursday, December 24' })
    expect(within(latest).getByText('ship-chained-on-check fell from 3/3 to 1/3')).toBeTruthy()
    expect(within(latest).getByText('stale-pr-push held at 3/3')).toBeTruthy()
  })

  it('says a night has no eval score and why', async () => {
    mount(async () => ({ ...VIEW, reports: [{ dueAt: '2026-12-24T09:00:00.000Z', kind: 'report', stalls: [], repairs: [], stories: [], evals: { kind: 'no-score' as const, reason: 'the eval run exited 1' } }] }))
    const latest = await screen.findByRole('region', { name: 'Thursday, December 24' })
    expect(within(latest).getByText('No eval score tonight: the eval run exited 1')).toBeTruthy()
  })

  it('has no button in any report', async () => {
    mount(async () => VIEW)
    const latest = await screen.findByRole('region', { name: 'Thursday, December 24' })
    expect(within(latest).queryAllByRole('button')).toEqual([])
  })

  it('shows the error and reads again on Retry when the hub does not answer', async () => {
    const statusReview = vi.fn<() => Promise<HubStatusReviewView>>().mockRejectedValueOnce(new Error('hub said no')).mockResolvedValue(VIEW)
    mount(statusReview)
    const retry = await screen.findByRole('button', { name: 'Retry reading the nightly review' })
    retry.click()
    expect(await screen.findByRole('region', { name: 'Thursday, December 24' })).toBeTruthy()
  })
})
