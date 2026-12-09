import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { AutomationRecord } from '../../src/core/model.js'
import { pickDeployWaits, pickPostMergeEscalations, pickPostMerges, POST_MERGE_RUN_LIMIT, type PostMergeIntent } from '../../src/github-writes/post-merge.js'

// docketship#1145: the bridge proves a merge at its merge commit. One post-merge run per merge sha, claimed in the shared
// store so two bridges post one comment, and three failed runs park the story as needs-decision (no reopen, no revert).

const REPO = 'acme/widgets'
const SHA = 'c'.repeat(39) + '3'
const intent: PostMergeIntent = { subject: `pr:${REPO}#7`, repo: REPO, pr: 7, mergeSha: SHA, repoDir: '/repo/dir' }

const NOW = new Date('2026-10-30T00:00:00Z')

const intentRecord = (over: Partial<AutomationRecord> = {}): AutomationRecord => ({
  threadId: intent.subject, rule: 'post-merge-intent', key: SHA, value: JSON.stringify({ repo: REPO, pr: 7, repoDir: '/repo/dir' }), at: '2026-10-29T00:00:00Z', ...over,
})

const postRecord = (value: string | null, over: Partial<AutomationRecord> = {}): AutomationRecord => ({
  threadId: intent.subject, rule: 'post-merge', key: SHA, value, at: '2026-10-29T00:01:00Z', ...over,
})

describe('pickPostMerges', () => {
  it('skips an intent whose merge sha recorded none', () => {
    expect(pickPostMerges({ now: NOW, automation: [intentRecord(), postRecord(null), postRecord('none')] })).toEqual([])
  })

  it('picks an intent with no post-merge records', () => {
    expect(pickPostMerges({ now: NOW, automation: [intentRecord()] })).toEqual([intent])
  })

  it('skips an intent whose merge sha already passed', () => {
    expect(pickPostMerges({ now: NOW, automation: [intentRecord(), postRecord(null), postRecord('ok')] })).toEqual([])
  })

  it('re-picks an intent with fewer than three failed runs', () => {
    expect(pickPostMerges({ now: NOW, automation: [intentRecord(), postRecord('failed'), postRecord('failed')] })).toEqual([intent])
  })

  it(`skips an intent with ${POST_MERGE_RUN_LIMIT} failed runs`, () => {
    expect(pickPostMerges({ now: NOW, automation: [intentRecord(), postRecord('failed'), postRecord('failed'), postRecord('failed')] })).toEqual([])
  })

  it('skips an escalated intent', () => {
    expect(pickPostMerges({ now: NOW, automation: [intentRecord(), postRecord('failed'), postRecord('failed'), postRecord('failed'), postRecord('escalated')] })).toEqual([])
  })

  // docketship#1687: a run that dies writes its `null` start record and no outcome; three starts end the intent.
  it('skips an escalated intent whose runs never recorded an outcome', () => {
    expect(pickPostMerges({ now: NOW, automation: [intentRecord(), postRecord(null), postRecord(null), postRecord(null), postRecord('escalated')] })).toEqual([])
  })

  it('re-picks an intent with two starts and no outcome', () => {
    expect(pickPostMerges({ now: NOW, automation: [intentRecord(), postRecord(null), postRecord(null)] })).toEqual([intent])
  })

  it('picks an intent with three starts and no outcome once, so the escalation can run', () => {
    expect(pickPostMerges({ now: NOW, automation: [intentRecord(), postRecord(null), postRecord(null), postRecord(null)] })).toEqual([intent])
  })

  it('does not count a failed run twice (its start record and its failed record are one attempt)', () => {
    const run = [postRecord(null), postRecord('failed')]
    expect(pickPostMerges({ now: NOW, automation: [intentRecord(), ...run, ...run] })).toEqual([intent])
  })

  it('skips a record that is not a parseable intent', () => {
    expect(pickPostMerges({ now: NOW, automation: [intentRecord({ value: null })] })).toEqual([])
    expect(pickPostMerges({ now: NOW, automation: [intentRecord({ value: 'not json' })] })).toEqual([])
    expect(pickPostMerges({ now: NOW, automation: [intentRecord({ key: null })] })).toEqual([])
  })
})

// docketship#4777: the escalation text counts the runs that recorded `failed` and the starts that recorded no outcome.
describe('the text of a post-merge escalation', () => {
  const lost = [postRecord(null)]
  const failed = [postRecord(null), postRecord('failed')]
  const textOf = (...runs: AutomationRecord[][]): string[] => pickPostMergeEscalations({ automation: [intentRecord(), ...runs.flat()] }).map((e) => e.what)

  it('says 2 runs failed and 1 recorded no outcome for 3 starts with 2 failed records', () => {
    expect(textOf(failed, failed, lost)).toEqual(['2 runs failed and 1 recorded no outcome'])
  })

  it('says 1 run failed and 2 recorded no outcome for 3 starts with 1 failed record', () => {
    expect(textOf(failed, lost, lost)).toEqual(['1 run failed and 2 recorded no outcome'])
  })

  it('stays 3 runs started and never recorded an outcome for 3 starts with no failed record', () => {
    expect(textOf(lost, lost, lost)).toEqual(['3 runs started and never recorded an outcome'])
  })

  it('counts no waiting run in either number', () => {
    const waiting = [postRecord(null), postRecord('waiting')]
    expect(textOf(waiting, failed, failed, lost)).toEqual(['2 runs failed and 1 recorded no outcome'])
  })
})

describe('the brief templates (#1145)', () => {
  it('no template tells a thread to run the post-merge command itself (#1145)', () => {
    // docketship#1430: the asking and parking variants of these lines live in templates/brief-lines.ts.
    for (const file of ['templates/_contract.md', 'templates/_issue-steps.md', 'templates/brief-lines.ts']) {
      const text = readFileSync(new URL(`../../src/${file}`, import.meta.url), 'utf8')
      expect(text).not.toContain('runs that command after the merge')
    }
  })
})

// docketship#4415: a run that waits on the owner's deploy is not a failed attempt, and it is sent again later.
describe('post-merge runs that wait on the deploy', () => {
  const waited = (at: string): AutomationRecord[] => [postRecord(null, { at }), postRecord('waiting', { at })]
  const after = (at: string, minutes: number): Date => new Date(Date.parse(at) + minutes * 60_000)
  const AT = '2026-10-29T10:00:00.000Z'
  const picks = (records: AutomationRecord[], now: Date): PostMergeIntent[] => pickPostMerges({ automation: [intentRecord(), ...records], now })

  it('counts no waiting run toward the limit, so three of them neither park nor drop the intent', () => {
    const records = [...waited(AT), ...waited(AT), ...waited(AT)]
    expect(pickPostMergeEscalations({ automation: [intentRecord(), ...records] })).toEqual([])
    expect(picks(records, after(AT, 4 * 60))).toEqual([intent])
  })

  it('sends a waiting run again after one hour, then two, never longer than a day', () => {
    expect(picks(waited(AT), after(AT, 59))).toEqual([])
    expect(picks(waited(AT), after(AT, 60))).toEqual([intent])
    const twice = [...waited('2026-10-29T08:00:00.000Z'), ...waited(AT)]
    expect(picks(twice, after(AT, 119))).toEqual([])
    expect(picks(twice, after(AT, 120))).toEqual([intent])
    const often = Array.from({ length: 12 }, () => waited(AT)).flat()
    expect(picks(often, after(AT, 24 * 60 - 1))).toEqual([])
    expect(picks(often, after(AT, 24 * 60))).toEqual([intent])
  })

  it('parks after three failed runs that follow a waiting run', () => {
    const failed = [postRecord(null), postRecord('failed')]
    const records = [intentRecord(), ...waited(AT), ...failed, ...failed, ...failed]
    expect(pickPostMergeEscalations({ automation: records }).map((e) => e.what)).toEqual(['3 failed runs'])
  })

  it('counts a start with no outcome after waiting runs as an attempt', () => {
    const lost = [postRecord(null), postRecord(null), postRecord(null)]
    const records = [intentRecord(), ...waited(AT), ...lost]
    expect(pickPostMergeEscalations({ automation: records }).map((e) => e.what)).toEqual(['3 runs started and never recorded an outcome'])
  })
})

// docketship#4797: another run cannot set a variable the runner lacks, so one such run ends the sha's runs.
describe('a run that ended `unset-variable`', () => {
  const items = [{ item: '`cmd:` post-deploy `psql "$DATABASE_URL"` exits 0', reason: 'the command reads $DATABASE_URL' }]
  const records = [intentRecord(), postRecord(null), postRecord('unset-variable', { unsetVariableItems: items })]

  it('is not sent again, and is picked for escalation with its items', () => {
    expect(pickPostMerges({ now: NOW, automation: records })).toEqual([])
    expect(pickPostMergeEscalations({ automation: records }).map((e) => [e.intent, e.unsetVariableItems])).toEqual([[intent, items]])
  })

  it('is picked no more once escalated', () => {
    expect(pickPostMergeEscalations({ automation: [...records, postRecord('escalated')] })).toEqual([])
  })

  it('ends a wait on the deploy', () => {
    const waitedFirst = [intentRecord(), postRecord(null), postRecord('waiting'), ...records.slice(1)]
    expect(pickDeployWaits({ automation: waitedFirst }).map((w) => w.failedSince)).toEqual([true])
  })
})
