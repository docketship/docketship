// docketship#4085: a `heal:batch-failed` record whose thread id is the PR row and whose key is the PR's head sha makes the row read red `failed the batch run`; a record at another sha does not.
import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type PrSnapshot } from '../../../src/core/model.ts'
import { iso, pr, REPO } from '../../helpers/runtime-fixtures.ts'

const HEAD = 'a'.repeat(40)
const PR_SUBJECT = `pr:${REPO}#7`
const blamed = (sha: string): AutomationRecord => ({ threadId: PR_SUBJECT, rule: 'heal:batch-failed', key: sha, value: null, at: iso(0), messageId: null, status: 'sent' })
const rowOf = (snapshot: PrSnapshot, automation: AutomationRecord[]) => {
  const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' as const } } }
  const { rows } = deriveRows({ github: { issues: [], prs: [snapshot], envs: [], problem: null }, t3: { threads: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation }, policy }, new Date(iso(0)))
  return [...rows].find((r) => r.key === PR_SUBJECT)
}

describe('a PR row with a heal:batch-failed record', () => {
  const snapshot = pr({ checks: 'success', createdAt: iso(-2 * 60 * 60_000), headSha: HEAD })

  it('reads auto with no record', () => {
    expect(rowOf(snapshot, [])?.state.facts.kind).toBe('auto')
  })

  it('reads red with the batch-failed reason and the label "failed the batch run" when the record is at the head sha', () => {
    const row = rowOf(snapshot, [blamed(HEAD)])
    expect(row?.state.facts).toEqual({ kind: 'red', why: ['batch-failed'] })
    expect(row?.presentation.label).toContain('failed the batch run')
  })

  it('reads auto again after a push, because the record names the old sha', () => {
    expect(rowOf({ ...snapshot, headSha: 'b'.repeat(40) }, [blamed(HEAD)])?.state.facts.kind).toBe('auto')
  })
})
