// docketship#4459: the merge effect the hub's GitHub class runs (`mergeThenRecord`). These cases came from the deleted bridge-runtime test
// tests/unit/shell/runtime-merge-lifecycle.test.ts and have no counterpart in tests/integration/hub/automation-github.test.ts.
import { describe, expect, it, vi } from 'vitest'
import type { AutomationAction, AutomationRecord } from '../../../src/core/model.js'
import { MergeRefusedError } from '../../../src/github-writes/merge-pr.js'
import { mergeThenRecord, type GithubEffectDeps } from '../../../packages/hub/src/automation/github-effects.js'
import { PR_URL, REPO, T0 } from '../../helpers/runtime-fixtures.js'

const HEAD = 'a'.repeat(40)
const action: Extract<AutomationAction, { rule: 'auto-merge' }> = { rule: 'auto-merge', subject: `pr:${REPO}#7`, pr: { repo: REPO, number: 7, url: PR_URL }, headSha: HEAD }

function deps(over: Partial<GithubEffectDeps> = {}) {
  const records: AutomationRecord[] = []
  const warn = vi.fn<(message: string) => void>()
  const merge = vi.fn<GithubEffectDeps['merge']>(async () => undefined)
  const all: GithubEffectDeps = {
    merge,
    readLedger: () => ({ automation: records }),
    recordAutomation: (record) => void records.push(record),
    newId: () => 'id-1',
    now: () => new Date(T0),
    warn,
    ...over,
  }
  return { deps: all, records, warn, merge }
}

describe('mergeThenRecord', () => {
  it('triggers the post-merge intent once after a merge that landed', async () => {
    const postMergeTrigger = vi.fn<NonNullable<GithubEffectDeps['postMergeTrigger']>>(async () => undefined)
    const d = deps({ postMergeTrigger })
    expect(await mergeThenRecord(d.deps, action)).toEqual({ outcome: 'sent', detail: `merge ${REPO}#7 at ${HEAD}` })
    expect(postMergeTrigger).toHaveBeenCalledTimes(1)
    expect(postMergeTrigger).toHaveBeenCalledWith(action)
    expect(d.records).toEqual([expect.objectContaining({ rule: 'auto-merge', key: HEAD, value: null })])
  })

  it('spends the sha, triggers no post-merge intent and says queued when the merge was queued', async () => {
    const postMergeTrigger = vi.fn<NonNullable<GithubEffectDeps['postMergeTrigger']>>(async () => undefined)
    const d = deps({ postMergeTrigger, merge: async () => ({ ok: true, closedIssues: [], queued: true }) })
    expect(await mergeThenRecord(d.deps, action)).toEqual({ outcome: 'sent', detail: `merge ${REPO}#7 queued at ${HEAD}`, queued: true })
    expect(postMergeTrigger).not.toHaveBeenCalled()
    expect(d.records).toEqual([expect.objectContaining({ rule: 'auto-merge', key: HEAD, value: null })])
  })

  it('triggers no post-merge intent for a refusal GitHub clears on its own or for one it does not, and records only the second', async () => {
    const postMergeTrigger = vi.fn<NonNullable<GithubEffectDeps['postMergeTrigger']>>(async () => undefined)
    const d = deps({ postMergeTrigger })
    d.merge.mockRejectedValueOnce(new MergeRefusedError('GitHub has not computed whether #7 merges cleanly; try again in a moment', { retryable: true }))
    expect(await mergeThenRecord(d.deps, action)).toMatchObject({ outcome: 'refused' })
    expect(d.records).toEqual([])
    d.merge.mockRejectedValueOnce(new MergeRefusedError('#7 has a merge conflict with develop'))
    expect(await mergeThenRecord(d.deps, action)).toMatchObject({ outcome: 'failed' })
    expect(postMergeTrigger).not.toHaveBeenCalled()
    expect(d.records).toEqual([expect.objectContaining({ key: HEAD, value: '#7 has a merge conflict with develop' })])
  })

  it('records the lane\'s branch update at the offered head and does not offer the next PR in the same pass (docketship#5280)', async () => {
    const d = deps()
    d.merge.mockRejectedValueOnce(new MergeRefusedError('#7 is behind develop; GitHub is updating its branch, so the merge waits for the new head', { retryable: true, updated: true }))
    const performed = await mergeThenRecord(d.deps, action)
    expect(performed).toMatchObject({ outcome: 'refused' })
    expect(performed.offerNext).toBeUndefined()
    expect(d.records).toEqual([{ threadId: action.subject, rule: 'merge-updated', key: HEAD, value: null, at: new Date(T0).toISOString(), messageId: null }])
  })

  it("records the message of a plain merge error as the spent sha's reason", async () => {
    const d = deps({ merge: async () => { throw new Error('Unexpected end of JSON input') } })
    expect(await mergeThenRecord(d.deps, action)).toMatchObject({ outcome: 'failed' })
    expect(d.records).toEqual([expect.objectContaining({ rule: 'auto-merge', key: HEAD, value: 'Unexpected end of JSON input' })])
  })

  it('warns and keeps the merge record when the post-merge trigger throws', async () => {
    const d = deps({ postMergeTrigger: async () => { throw new Error('github read failed') } })
    expect(await mergeThenRecord(d.deps, action)).toMatchObject({ outcome: 'sent' })
    expect(d.merge).toHaveBeenCalledTimes(1)
    expect(d.records).toHaveLength(1)
    expect(d.warn).toHaveBeenCalledWith(expect.stringContaining('post-merge trigger'))
  })
})
