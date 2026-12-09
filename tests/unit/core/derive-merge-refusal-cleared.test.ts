// docketship#4067: a PR row words a merge refusal in plain words, and drops it once a `heal:merge-cause-cleared` record at the head sha is newer than the refusal.
// The refusal then sits in the card's History.
import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.ts'
import { MERGE_CLEARED_RULE, clearedValueOf, refusalHistory } from '../../../src/core/merge-refusal.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type PrSnapshot } from '../../../src/core/model.ts'
import { iso, pr, REPO } from '../../helpers/runtime-fixtures.ts'

const HEAD = 'a'.repeat(40)
const PR_SUBJECT = `pr:${REPO}#7`
const RAW = `Command failed: gh pr merge 7 --repo ${REPO} --auto --match-head-commit ${HEAD} GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)`
const refusal = (at: number): AutomationRecord => ({ threadId: PR_SUBJECT, rule: 'auto-merge', key: HEAD, value: RAW, at: iso(at), messageId: null, status: 'sent' }) as AutomationRecord
const healed = (at: number): AutomationRecord => ({ threadId: PR_SUBJECT, rule: MERGE_CLEARED_RULE, key: HEAD, value: clearedValueOf(RAW, iso(-60_000)), at: iso(at), messageId: null, status: 'sent' }) as AutomationRecord

const rowOf = (snapshot: PrSnapshot, automation: AutomationRecord[], holdPaths: string[] = []) => {
  const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' as const, mergeHold: { hold: [], holdPaths, labels: [] } } } }
  const { rows } = deriveRows({ github: { issues: [], prs: [snapshot], envs: [], problem: null }, t3: { threads: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation }, policy }, new Date(iso(0)))
  return [...rows].find((r) => r.key === PR_SUBJECT)
}
const snapshot = pr({ checks: 'success', createdAt: iso(-2 * 60 * 60_000), headSha: HEAD, files: ['.github/workflows/pipeline.yml'] })

describe('a PR row with a merge refusal at its head sha', () => {
  it('holds for review with the refusal in plain words and no runner error in its label', () => {
    const row = rowOf(snapshot, [refusal(-30_000)])
    expect(row?.state.facts.kind).toBe('needs-review')
    expect(row?.presentation.label).toContain('auto-merge is off for the repo')
    expect(row?.presentation.label).not.toMatch(/Command failed|GraphQL/)
  })

  it('stops holding once a clear record at the head sha is newer than the refusal', () => {
    const row = rowOf(snapshot, [refusal(-30_000), healed(-10_000)])
    expect(row?.state.facts.kind).toBe('auto')
  })

  it('holds again when a new refusal follows the clear record', () => {
    expect(rowOf(snapshot, [refusal(-30_000), healed(-20_000), refusal(-10_000)])?.state.facts.kind).toBe('needs-review')
  })

  it('puts the cleared refusal in the History of the merge-hold card that remains', () => {
    const records = [refusal(-30_000), healed(-10_000)]
    const row = rowOf(snapshot, records, ['.github/workflows/**'])
    expect(row?.state.facts.kind).toBe('needs-review')
    expect(row?.presentation.decision?.history).toEqual([refusalHistory(records[1]!)])
    expect(JSON.stringify(row?.presentation)).not.toMatch(/Command failed|GraphQL/)
  })

  it('has no History while the refusal still holds', () => {
    expect(rowOf(snapshot, [refusal(-30_000)], ['.github/workflows/**'])?.presentation.decision?.history).toBeUndefined()
  })
})
