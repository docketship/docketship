// docketship#4067: a merge refusal whose cause cleared stops spending the head sha. The repo setting turned on, or the PR's head changed: the merge is offered again,
// and the refusal moves to the card's History. Pure.
import { describe, expect, it } from 'vitest'
import { spentMergeRecord } from '../../src/core/merge-spent.js'
import { MERGE_CLEARED_RULE, pickMergeRefusalClears, refusalCause, refusalHistory } from '../../src/core/merge-refusal.js'
import type { AutomationRecord } from '../../src/core/model.js'

const SHA = 'bce6faa01dea383c55747557e4953d2451446814'
const NEW_SHA = '2d0155c0000000000000000000000000000000aa'
const at = (minute: number): string => new Date(Date.UTC(2026, 10, 23, 9, minute)).toISOString()
const RAW = `Command failed: gh pr merge 1882 --repo acme/app --auto --match-head-commit ${SHA} GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)`
const refused = (sha: string, minute: number, value: string = RAW): AutomationRecord => ({ rule: 'auto-merge', key: sha, value, at: at(minute) }) as AutomationRecord
const REFUSED_AT = '2026-11-06T10:00:00.000Z'
const healed = (sha: string, minute: number): AutomationRecord => ({ rule: MERGE_CLEARED_RULE, key: sha, threadId: 'pr:acme/app#1882', value: JSON.stringify({ refusal: RAW, refusedAt: REFUSED_AT }), at: at(minute) }) as AutomationRecord

describe('refusalCause', () => {
  it('names an auto-merge setting refusal in plain words and keeps its code', () => {
    expect(refusalCause(RAW)).toEqual({ code: 'auto-merge-off', plain: 'auto-merge is off for the repo' })
  })
  it('gives any other refusal a plain sentence without the error text', () => {
    const cause = refusalCause('Command failed: gh pr merge 5 GraphQL: something new broke')
    expect(cause.code).toBe('other')
    expect(cause.plain).not.toMatch(/Command failed|GraphQL/)
  })
})

describe('spentMergeRecord with a cleared cause', () => {
  it('spends the sha while no clear record exists', () => {
    expect(spentMergeRecord([refused(SHA, 0)], SHA)).not.toBeNull()
  })
  it('offers the sha again once a clear record is newer than the refusal', () => {
    expect(spentMergeRecord([refused(SHA, 0)], SHA, null, at(30))).toBeNull()
  })
  it('spends the sha again when a refusal follows the clear record', () => {
    expect(spentMergeRecord([refused(SHA, 0), refused(SHA, 45)], SHA, null, at(30))).not.toBeNull()
  })
  it('never spends a new head, because the refusal is keyed by the old one', () => {
    expect(spentMergeRecord([refused(SHA, 0)], NEW_SHA)).toBeNull()
  })
})

describe('pickMergeRefusalClears', () => {
  const pr = { key: 'pr:acme/app#1882', repo: 'acme/app', headSha: SHA }
  const probes = (allowed: boolean | null) => ({ autoMergeAllowed: () => allowed })
  it('picks a PR whose auto-merge refusal cause cleared, with the refusal text for its History', () => {
    expect(pickMergeRefusalClears({ prs: [pr], automation: [refused(SHA, 0)], probes: probes(true) })).toEqual([{ key: pr.key, sha: SHA, refusal: RAW, at: at(0) }])
  })
  it('picks nothing while the repo still disallows auto-merge or the probe could not read it', () => {
    expect(pickMergeRefusalClears({ prs: [pr], automation: [refused(SHA, 0)], probes: probes(false) })).toEqual([])
    expect(pickMergeRefusalClears({ prs: [pr], automation: [refused(SHA, 0)], probes: probes(null) })).toEqual([])
  })
  it('picks nothing for a refusal with another cause, whatever the setting reads', () => {
    expect(pickMergeRefusalClears({ prs: [pr], automation: [refused(SHA, 0, 'Command failed: gh pr merge 5 GraphQL: something new broke')], probes: probes(true) })).toEqual([])
  })
  it('picks a sha once: a clear record at the sha ends the pick', () => {
    expect(pickMergeRefusalClears({ prs: [pr], automation: [refused(SHA, 0), healed(SHA, 10)], probes: probes(true) })).toEqual([])
  })
  it('picks nothing for a PR whose head changed since the refusal', () => {
    expect(pickMergeRefusalClears({ prs: [{ ...pr, headSha: NEW_SHA }], automation: [refused(SHA, 0)], probes: probes(true) })).toEqual([])
  })
})

describe('refusalHistory', () => {
  it('writes the refusal and its cleared cause as one line of the card History, dated', () => {
    const line = refusalHistory(healed(SHA, 30))
    expect(line).toBe('11-06: merge refused, auto-merge was off for the repo. Cause cleared 11-23: the repo now allows auto-merge, so the merge is offered again.')
    expect(line).not.toMatch(/Command failed|GraphQL/)
  })
})
