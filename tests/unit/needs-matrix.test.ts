import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { NEEDS_RULES, needsVerdict, reviewQueue } from '../../src/core/needs-matrix.js'

// The owner, 2026-11-13: many PR merge approvals sat in Deep and many infrastructure decisions sat in Quick.
// Rows come from a trimmed snapshot of the live needs-you rows (90 rows; 54 are `fix` rows, which the queue lists after the 36 others, docketship#3331).
const SNAPSHOT = JSON.parse(readFileSync(new URL('../fixtures/needs-now-trimmed.json', import.meta.url), 'utf8')) as AttentionRow[]

const rowOf = (key: string): AttentionRow => {
  const row = SNAPSHOT.find((r) => r.key === key)
  if (row === undefined) throw new Error(`no snapshot row ${key}`)
  return structuredClone(row)
}
const verdictOf = (key: string, blocks: Record<string, number> = {}): { bucket: string; rule: string; bucketReason: string } => needsVerdict(rowOf(key), blocks)

describe('needs matrix rules', () => {
  it('orders the queue Do now, Quick, Deep, Hands-on, Not yours', () => {
    const row = (key: string, bucketLabel: string): AttentionRow => { const r = rowOf(key); r.presentation.label = bucketLabel; return r }
    const rows = [row('pr:acme/flux#1638', 'Waiting on djcurran'), row('pr:acme/flux#1984', 'x'), row('story:docketship/docketship#3340', 'x'), row('pr:acme/flux#1638', 'HIGH: now')]
    ;(rows[2]!.presentation.decision as unknown as { tag: string }).tag = 'secret'
    expect(reviewQueue(rows, {}).map((q) => q.bucket)).toEqual(['now', 'deep', 'hands-on', 'others'])
  })

  it('names each rule once', () => {
    const ids = NEEDS_RULES.map((r) => r.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('outside-reviewer: a label naming an outside reviewer is Not yours', () => {
    const row = rowOf('pr:acme/flux#1638')
    row.presentation.label = 'Waiting on djcurran'
    expect(needsVerdict(row, {})).toMatchObject({ bucket: 'others', rule: 'outside-reviewer' })
  })

  it('tagged-high: a HIGH label is Do now', () => {
    const row = rowOf('pr:acme/flux#1638')
    row.presentation.label = 'HIGH: merge today'
    expect(needsVerdict(row, {})).toMatchObject({ bucket: 'now', rule: 'tagged-high' })
  })

  it('holds-up-stories: a story that blocks 2 open stories is Do now', () => {
    expect(verdictOf('story:docketship/docketship#3340', { 'docketship/docketship#3340': 2 })).toMatchObject({ bucket: 'now', rule: 'holds-up-stories', bucketReason: 'holds up 2 open stories' })
  })

  it('hands-on: a label that asks the owner to run Pulumi is Hands-on', () => {
    expect(verdictOf('story:acme/flux#1046')).toMatchObject({ bucket: 'hands-on', rule: 'hands-on' })
  })

  it('hands-on: a card with a Run block is Hands-on', () => {
    const row = rowOf('story:docketship/docketship#3340')
    ;(row.presentation.decision as unknown as { run: unknown }).run = { step: 'x' }
    expect(needsVerdict(row, {})).toMatchObject({ bucket: 'hands-on', rule: 'hands-on', bucketReason: 'asks the owner to run a command by hand' })
  })

  it('hands-on: a card with an owner Run block is Hands-on', () => {
    const row = rowOf('story:docketship/docketship#3340')
    ;(row.presentation.decision as unknown as { ownerRun: unknown }).ownerRun = { commands: ['x'] }
    expect(needsVerdict(row, {})).toMatchObject({ bucket: 'hands-on', rule: 'hands-on' })
  })

  it('hands-on: a task card ("Do: <step>") is Hands-on', () => {
    const row = rowOf('story:docketship/docketship#3340')
    ;(row.presentation.decision as unknown as { task: unknown }).task = { step: 'plug in the drive' }
    expect(needsVerdict(row, {})).toMatchObject({ bucket: 'hands-on', rule: 'hands-on', bucketReason: 'a step only the owner can do, then report back' })
  })

  it.each(['secret', 'physical-action', 'service-restart', 'network-outage'])('hands-on: a card tagged %s is Hands-on', (tag) => {
    const row = rowOf('story:docketship/docketship#3340')
    ;(row.presentation.decision as unknown as { tag: string }).tag = tag
    expect(needsVerdict(row, {})).toMatchObject({ bucket: 'hands-on', rule: 'hands-on', bucketReason: `${tag} is a step the owner takes outside the page` })
  })

  // docketship#41: the card flagged on #40 ("This should be Hands on") has no run, ownerRun, task or tag, and its label starts "Asking:".
  const flagged40 = (): AttentionRow => {
    const row = rowOf('story:docketship/docketship#3340')
    const credential = 'The docketship app token lookup returns 403 ("A api-write credential does not reach repos/:owner/:name:token"), so Claude could not post it.'
    const ask = "Will Alex post Claude's written review on pull request 3721 (https://github.com/acme/widgets/pull/3721)?"
    row.presentation.label = `Asking: ${ask}\n\n${credential} The review names head 1692acd3b.`
    row.presentation.need = 'answer'
    row.presentation.primary = 'reply'
    const d = row.presentation.decision as unknown as { question: string; questions: unknown[]; brief: Record<string, string> }
    d.question = ask
    d.questions = []
    d.brief = { what: ask, why: '', evidence: '', recommendation: '' }
    return row
  }

  it('hands-on: a card whose text says "Alex runs:" before a gh command is Hands-on, not Deep (#40)', () => {
    const row = flagged40()
    row.presentation.label += '\n\nTo post it, Alex runs:\ncd ~\ngh pr comment 3721 --repo acme/widgets --body-file /tmp/pr-3721-moscow.md'
    expect(needsVerdict(row, {})).toMatchObject({ bucket: 'hands-on', rule: 'hands-on', bucketReason: 'asks the owner to run a command by hand' })
  })

  it('infra-work: a card that names a credential and asks for no command stays Deep', () => {
    expect(needsVerdict(flagged40(), {})).toMatchObject({ bucket: 'deep', rule: 'infra-work' })
  })

  it('hands-on: "Claude runs:" is not an ask to the owner', () => {
    const row = flagged40()
    row.presentation.label += '\n\nClaude runs:\ngh pr comment 3721 --repo acme/widgets'
    expect(needsVerdict(row, {})).toMatchObject({ bucket: 'deep', rule: 'infra-work' })
  })

  // docketship#229: the card flagged on a spend-master story ("this should've been labeled needs you and not deep") has no run, ownerRun, task or tag, no brief, and no `<Name> runs:` line.
  // Its label says "Claude cannot take these two steps" and lists the steps (a token to add, a command to run).
  const flagged229 = (): AttentionRow => {
    const row = rowOf('story:docketship/docketship#3340')
    const why = 'Claude cannot take these two steps: a live Read Only token (Ledgerly, Settings, API Tokens) and the closed month to compare with the Ledgerly export. The sandbox run in PR #21 already matched a separate jq total. Steps once you have both:'
    row.presentation.label = [
      'Which Read Only Ledgerly token and closed month should the first real import use?',
      'Claude cannot take these two steps: a live Read Only token (Ledgerly, Settings, API Tokens) and the closed month to compare with the Ledgerly export. The sandbox run in PR #21 already matched a separate jq total. Steps once Alex has both:',
      '1. Add `LEDGERLY_TOKEN=<token>` to `~/.config/spend-master/env` (mode 600). The file currently holds only `LEDGERLY_SANDBOX_TOKEN`.',
      '2. `export SPEND_PROFILE=live && pnpm migrate && pnpm sync ledgerly`',
      'Recommendation: use the most recent complete calendar month (November 2026), because it is closed and the sync has all of it',
    ].join('\n')
    row.presentation.need = 'answer'
    row.presentation.primary = 'answer'
    const d = row.presentation.decision as unknown as Record<string, unknown>
    d.question = 'Which Read Only Ledgerly token and closed month should the first real import use?'
    d.why = why
    d.questions = [{ question: d.question, header: 'Decision', multiSelect: false, options: [{ label: 'Add `LEDGERLY_TOKEN=<token>` to `~/.config/spend-master/env`', description: '(mode 600)' }, { label: '`export SPEND_PROFILE=live && pnpm migrate && pnpm sync ledgerly`', description: '' }] }]
    d.recommendation = 'Recommendation: use the most recent complete calendar month (November 2026), because it is closed and the sync has all of it'
    delete d.brief
    delete d.tag
    delete d.task
    delete d.run
    delete d.ownerRun
    return row
  }

  it('hands-on: a card that says Claude cannot take the steps and lists them is Hands-on, not Deep (#229)', () => {
    expect(needsVerdict(flagged229(), {})).toMatchObject({ bucket: 'hands-on', rule: 'hands-on', bucketReason: 'names steps Claude cannot take, so the owner takes them and reports back' })
  })

  it('hands-on: "Claude cannot" about something other than steps stays out of Hands-on (#229)', () => {
    const row = flagged229()
    row.presentation.label = 'Which retry limit should the sync use?\nClaude cannot tell which limit the vendor allows.'
    ;(row.presentation.decision as unknown as { why: string }).why = 'Claude cannot tell which limit the vendor allows.'
    expect(needsVerdict(row, {}).bucket).not.toBe('hands-on')
  })

  it('hands-on: a card tagged spend stays out of Hands-on', () => {
    const row = rowOf('story:docketship/docketship#3340')
    ;(row.presentation.decision as unknown as { tag: string }).tag = 'spend'
    expect(needsVerdict(row, {}).bucket).not.toBe('hands-on')
  })

  it('hands-on: a secret that holds up 2 stories is Hands-on, not Do now', () => {
    const row = rowOf('story:docketship/docketship#3340')
    ;(row.presentation.decision as unknown as { tag: string }).tag = 'secret'
    expect(needsVerdict(row, { 'docketship/docketship#3340': 2 })).toMatchObject({ bucket: 'hands-on' })
  })

  it('infra-held-path: a green PR that holds infra/platform is Deep', () => {
    expect(verdictOf('pr:acme/flux#2002')).toMatchObject({ bucket: 'deep', rule: 'infra-held-path', bucketReason: 'a merge hold on infra/platform/targeted-apply.ts' })
  })

  it('infra-held-path: a PR whose only held file under infra/ is a test file falls through to the PR rules', () => {
    expect(verdictOf('pr:acme/flux#1577')).toMatchObject({ bucket: 'quick', rule: 'pr-green-small' })
  })

  it('infra-held-path: a PR known only by its infra/** hold glob is Deep', () => {
    expect(verdictOf('pr:acme/flux#857')).toMatchObject({ bucket: 'deep', rule: 'infra-held-path', bucketReason: 'a merge hold on infra/**' })
  })

  it('infra-work: a story that asks Claude to create AWS resources is Deep', () => {
    expect(verdictOf('story:acme/flux#764')).toMatchObject({ bucket: 'deep', rule: 'infra-work' })
  })

  it('infra-work: a yes/no about rotating a token is Deep', () => {
    expect(verdictOf('story:docketship/docketship#2345')).toMatchObject({ bucket: 'deep', rule: 'infra-work' })
  })

  it('security: a password-reset fix under a security hold is Deep', () => {
    expect(verdictOf('story:acme/flux#1754')).toMatchObject({ bucket: 'deep', rule: 'security' })
  })

  it('design-choice: an epic with ten design and stack choices is Deep', () => {
    expect(verdictOf('epic:acme/flux#865')).toMatchObject({ bucket: 'deep', rule: 'design-choice' })
  })

  it('many-questions: 3 questions on a card are Deep', () => {
    const row = rowOf('epic:docketship/docketship#3249')
    const q = { question: 'q', header: 'h', multiSelect: false, options: [] }
    ;(row.presentation.decision as unknown as { questions: unknown[] }).questions = [q, q, q]
    expect(needsVerdict(row, {})).toMatchObject({ bucket: 'deep', rule: 'many-questions', bucketReason: '3 questions to answer' })
  })

  it('pr-not-green: a PR whose CI at the head is not success is Deep', () => {
    const row = rowOf('pr:acme/flux#1638')
    const facts = (row.presentation.decision as unknown as { facts: { ci: { state: string } } }).facts
    facts.ci.state = 'failure'
    expect(needsVerdict(row, {})).toMatchObject({ bucket: 'deep', rule: 'pr-not-green' })
  })

  it('pr-large: a green PR of 16 files and 1054 changed lines is Deep', () => {
    expect(verdictOf('pr:acme/flux#1984')).toMatchObject({ bucket: 'deep', rule: 'pr-large', bucketReason: 'a large diff (16 files, 1054 changed lines)' })
  })

  it('pr-green-small: a green PR of 5 files and 189 changed lines under a workflow hold is Quick', () => {
    expect(verdictOf('pr:acme/flux#1638')).toMatchObject({ bucket: 'quick', rule: 'pr-green-small', bucketReason: 'CI green and a small diff (5 files, 189 changed lines)' })
  })

  it('close-or-settle: an epic whose stories are all closed is Quick', () => {
    expect(verdictOf('epic:docketship/docketship#2848')).toMatchObject({ bucket: 'quick', rule: 'close-or-settle' })
  })

  it('recommended-answer: one yes/no question with a recommendation is Quick', () => {
    expect(verdictOf('story:docketship/docketship#3340')).toMatchObject({ bucket: 'quick', rule: 'recommended-answer' })
  })

  // docketship#230: the card flagged on #229 had `decision.recommendation` and no `decision.brief`, and landed in Deep by rule no-brief.
  const recommendedNoBrief = (): AttentionRow => {
    const row = rowOf('story:docketship/docketship#3340')
    const d = row.presentation.decision as unknown as { brief?: unknown; recommendation?: string }
    delete d.brief
    d.recommendation = 'Yes, snapshot: only a live diff can name the holders.'
    return row
  }

  it('recommended-answer: one question with decision.recommendation and no brief is Quick (#230)', () => {
    expect(needsVerdict(recommendedNoBrief(), {})).toMatchObject({ bucket: 'quick', rule: 'recommended-answer', bucketReason: 'one question with a recommendation to accept or change' })
  })

  it('recommended-answer: a blank decision.recommendation with no brief stays Deep by no-brief (#230)', () => {
    const row = recommendedNoBrief()
    ;(row.presentation.decision as unknown as { recommendation: string }).recommendation = '  '
    expect(needsVerdict(row, {})).toMatchObject({ bucket: 'deep', rule: 'no-brief' })
  })

  it('recommended-answer: decision.recommendation with 3 questions is Deep by many-questions (#230)', () => {
    const row = recommendedNoBrief()
    const q = { question: 'q', header: 'h', multiSelect: false, options: [] }
    ;(row.presentation.decision as unknown as { questions: unknown[] }).questions = [q, q, q]
    expect(needsVerdict(row, {})).toMatchObject({ bucket: 'deep', rule: 'many-questions' })
  })

  it('no-brief: a card with no brief and no recommendation is Deep', () => {
    expect(verdictOf('story:docketship/docketship#3361')).toMatchObject({ bucket: 'deep', rule: 'no-brief' })
  })
})

describe('needs matrix over the 2026-11-13 snapshot', () => {
  const queue = reviewQueue(SNAPSHOT, {})

  const owners = queue.filter((q) => q.row.presentation.need !== 'fix')

  it('lists the 54 fix rows after the 36 other rows (docketship#3331)', () => {
    expect(SNAPSHOT).toHaveLength(90)
    expect(queue).toHaveLength(90)
    expect(queue.slice(0, 36).every((q) => q.row.presentation.need !== 'fix')).toBe(true)
    expect(queue.slice(36).every((q) => q.row.presentation.need === 'fix')).toBe(true)
    expect(queue.slice(36).some((q) => q.row.kind === 'pr')).toBe(true)
  })

  it('sorts the 36 non-fix rows into 15 Quick and 21 Deep (before: 7 Quick, 29 Deep)', () => {
    const n = (bucket: string): number => owners.filter((q) => q.bucket === bucket).length
    expect({ now: n('now'), quick: n('quick'), deep: n('deep') + n('hands-on'), others: n('others') }).toEqual({ now: 0, quick: 15, deep: 21, others: 0 })
  })

  it('gives every queue row a reason', () => {
    expect(queue.every((q) => q.bucketReason.length > 0)).toBe(true)
  })

  it('puts no PR that holds infra/** or a large diff in Quick', () => {
    const quickPrs = queue.filter((q) => q.bucket === 'quick' && q.row.kind === 'pr').map((q) => q.row.key)
    expect(quickPrs.sort()).toEqual(['pr:acme/flux#1577', 'pr:acme/flux#1638', 'pr:acme/flux#1728', 'pr:acme/flux#1927'])
  })

  it('puts every card that names Pulumi or a prod stack in Deep or Hands-on', () => {
    for (const key of ['story:acme/flux#1046', 'story:acme/flux#1353', 'story:acme/flux#1612', 'story:acme/flux#598']) {
      expect(['deep', 'hands-on']).toContain(queue.find((q) => q.row.key === key)?.bucket)
    }
  })
})
