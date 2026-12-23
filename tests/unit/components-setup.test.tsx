// @vitest-environment jsdom
// docketship#5530: the components project runs with isolate: false, so one worker's jsdom URL and storage outlive a test file.
// main.test.tsx left the URL at `/v2/rows?repo=Example-Org/example-app`; NeedsV2 narrows its cards by `?repo=`, so
// v2-needs-one-decision.test.tsx, run next in the same CI worker, never drew its card and timed out at 5000 ms.
// tests/helpers/components-setup.ts puts every test back on `/` with empty storage. These tests run in file order: the first leaves state behind, the second reads it.
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { holdRepoSwitches } from '../../src/page/repo-switches.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'
import { memoryStorage } from '../helpers/memory-storage.js'

const row = {
  key: 'pr:acme/app#1944', kind: 'pr', repo: 'acme/app', title: 'Raise the bot task size', url: 'https://github.com/acme/app/pull/1944', updatedAt: '2026-11-13T08:00:00Z', checkedAt: '2026-12-02T11:59:00Z', threadUrl: null,
  presentation: {
    need: 'review', label: 'Review PR 1944', primary: 'mark-reviewed', actions: [{ op: 'mark-reviewed' }],
    decision: { question: 'Is PR 1944 ready to merge?', why: 'The PR touches infra.', options: [{ op: 'mark-reviewed', label: 'Mark reviewed', outcome: 'record the review' }] },
  },
} as unknown as AttentionRow
const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }

describe('the components setup resets the page state a test leaves behind (docketship#5530)', () => {
  it('a test leaves another repo in the URL and in storage', () => {
    history.replaceState(null, '', '/v2/rows?repo=Example-Org/example-app')
    localStorage.setItem('picker.probe', '1')
    holdRepoSwitches([{ repo: 'example-org/example-app', enabled: true }, { repo: 'acme/app', enabled: false }])
    sessionStorage.setItem('picker:probe', '1')
    expect(location.search).toBe('?repo=Example-Org/example-app')
  })

  it('the next test starts on / with empty storage', () => {
    expect(`${location.pathname}${location.search}${location.hash}`).toBe('/')
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
  })

  it('the next test sees an acme/app needs card', async () => {
    render(<NeedsV2 loadAttention={async () => [row]} loadCleared={async () => []} priority={priority} act={vi.fn(async () => ({ ok: true, status: 200, result: {} }))} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} storage={memoryStorage()} />)
    expect(await screen.findByText('DO THIS', {}, { timeout: 4_000 })).toBeTruthy()
  })
})
