// docketship#4363: `withServedNeeds` rebuilt a map of every sibling row for each needs-you card, so a recompute cost cards x rows (5.4 ms of the 9.3 ms `buildPageRows` took with 15 cards over 3,021 rows).
// It reads the sibling list once per call; the cards it serves are the ones it served before.
import { describe, expect, it } from 'vitest'
import { withServedNeeds } from '../../../src/core/needs-served.js'
import { OWNER_WAIT, type Presentation, type Row } from '../../../src/core/model.js'

type ServedRow = Pick<Row, 'key' | 'kind' | 'repo' | 'presentation' | 'state'>

const row = (key: string, kind: Row['kind'], presentation: Partial<Presentation>, repo = 'o/r'): ServedRow =>
  ({ key, kind, repo, state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: '' }, t3: 'ok' }, presentation: { section: 'waiting', label: 'x', actions: [], ...presentation } }) as unknown as ServedRow
const card = (key: string, question: string): ServedRow =>
  row(key, 'story', { section: 'needs-you', need: 'answer', decision: { question, why: 'w', options: [], pick: 'answer' } as unknown as Presentation['decision'] })

/** An array that counts each whole-list pass: an iterator taken, or a call to a method that walks the list. */
function countingList<T>(items: T[]): { list: readonly T[]; passes: () => number } {
  let passes = 0
  const walks = new Set<string | symbol>([Symbol.iterator, 'some', 'every', 'filter', 'find', 'findLast', 'map', 'flatMap', 'forEach', 'reduce', 'indexOf', 'includes'])
  const list = new Proxy(items, {
    get(target, prop, receiver) {
      if (walks.has(prop)) passes += 1
      return Reflect.get(target, prop, receiver) as unknown
    },
  })
  return { list, passes: () => passes }
}

describe('withServedNeeds reads the sibling list once per call (#4363)', () => {
  it('walks 400 siblings once for 40 needs-you cards', () => {
    const others = Array.from({ length: 360 }, (_, i) => row(`story:o/r#${1000 + i}`, 'story', { section: 'waiting' }))
    const cards = Array.from({ length: 40 }, (_, i) => card(`story:o/r#${i + 1}`, `Is #${1000 + i} still needed?`))
    const { list, passes } = countingList([...cards, ...others])
    const served = withServedNeeds(cards, list)
    expect(passes()).toBe(1)
    expect(served.map((r) => r.presentation.section)).toEqual(Array(40).fill('needs-you'))
  })

  it('keeps the three reasons a card leaves needs-you', () => {
    const red = row('pr:o/r#50', 'pr', { section: 'needs-you', label: 'Red: checks failing' })
    const closedText = card('story:o/r#1', '(Answered by the owner) Is this resolved?')
    const namesRed = card('story:o/r#2', 'Merge PR #50 first?')
    const namesNothing = card('story:o/r#3', 'Should the team merge #777 now?')
    const namesOtherRepo = row('story:o/r#4', 'story', { section: 'needs-you', need: 'answer', decision: { question: 'Merge #60 now?', why: 'w', options: [], pick: 'answer' } as unknown as Presentation['decision'] })
    const elsewhere = row('story:x/y#60', 'story', { section: 'waiting' }, 'x/y')
    const kept = card('story:o/r#5', 'Is #6 still needed?')
    const six = row('story:o/r#6', 'story', { section: 'waiting' })
    const all = [red, closedText, namesRed, namesNothing, namesOtherRepo, elsewhere, kept, six]
    const served = withServedNeeds([closedText, namesRed, namesNothing, namesOtherRepo, kept], all)
    const labels = served.map((r) => r.presentation.label)
    expect(served.map((r) => r.presentation.section)).toEqual(['waiting', 'waiting', 'waiting', 'waiting', 'needs-you'])
    expect(labels[0]).toMatch(/closed in its own text/)
    expect(labels[1]).toMatch(/names PR #50, which now reads Red/)
    expect(labels[2]).toMatch(/names #777, which has no open row/)
    expect(labels[3]).toMatch(/names #60, which has no open row/)
  })

  // 2026-12-22: 15 open questions had left needs-you because their text named a merged PR, a red PR, a comment id or another repo's PR.
  it.each([
    ['a merged PR as evidence', 'Story #2 looks done after PR #161: close it?'],
    ['a request to close a PR as superseded', 'close PR 3750 as superseded by #3986'],
    ['a question whether something is superseded', 'Is this PR superseded by the new parser?'],
    ['a PR that already merged', 'PR 1701 already merged. Close the story now?'],
    ['a red PR that waits on the answer', 'Approve the source? Until then the check on PR #50 fails.'],
    ['a comment id', 'Will the reviewer answer Q1 to Q6 in PR comment #7892612543?'],
    ['another repo\'s PR', 'Merge x/y PR 3810 now?'],
    ['another repo\'s ref', 'Merge x/y#3810 now?'],
  ])('keeps a card whose question names %s', (_what, question) => {
    const red = row('pr:o/r#50', 'pr', { section: 'needs-you', label: 'Red: checks failing' })
    const asked = card('story:o/r#2', question)
    expect(withServedNeeds([asked], [asked, red])).toEqual([asked])
  })

  it('keeps a card whose recommendation alone names a merged PR', () => {
    const asked = row('story:o/r#2', 'story', { section: 'needs-you', need: 'answer', decision: { question: 'Close the story?', why: 'w', options: [], recommendation: 'yes, PR #161 merged' } as unknown as Presentation['decision'] })
    expect(withServedNeeds([asked], [asked])).toEqual([asked])
  })

  it('collapses downstream cards asking to merge a PR that already has its own card in Needs you', () => {
    const rootPr = row('pr:o/r#27', 'pr', { section: 'needs-you', need: 'merge', label: 'Review: touches infra/**', decision: { question: 'Merge PR #27?', why: 'w', options: [], pick: 'merge' } as unknown as Presentation['decision'] })
    const childPr = row('pr:o/r#28', 'pr', { section: 'needs-you', need: 'answer', decision: { question: 'Merge PR #27 first so #28 can rebase?', why: 'w', options: [], pick: 'answer' } as unknown as Presentation['decision'] })
    const childStory = card('story:o/r#9', 'Merge #27 to unblock story #9?')
    const all = [rootPr, childPr, childStory]
    const served = withServedNeeds(all, all)
    expect(served.map((r) => r.presentation.section)).toEqual(['needs-you', 'waiting', 'waiting'])
    expect(served[1]!.presentation.label).toBe('Waiting: PR #27 already has its own card in Needs you')
    expect(served[2]!.presentation.label).toBe('Waiting: PR #27 already has its own card in Needs you')
  })

  it('does not collapse a card when the named PR is marked merged/closed by live refresh', () => {
    const rootPr = row('pr:o/r#27', 'pr', { section: 'needs-you', need: 'merge', label: 'Review', decision: { question: 'Merge PR #27?', why: 'w', options: [] } as unknown as Presentation['decision'] })
    const childStory = card('story:o/r#9', 'Merge #27 to unblock story #9?')
    const live = new Map([['pr:o/r#27', { state: 'merged' as const, checkedAt: '2026-11-24T12:00:00.000Z' }]])
    const served = withServedNeeds([rootPr, childStory], [rootPr, childStory], live)
    expect(served.map((r) => r.presentation.section)).toEqual(['done', 'needs-you'])
  })

  it('keeps the lower-numbered PR when two PR cards mutually ask to merge each other', () => {
    const prA = row('pr:o/r#27', 'pr', { section: 'needs-you', need: 'answer', decision: { question: 'Merge PR #28 first?', why: 'w', options: [] } as unknown as Presentation['decision'] })
    const prB = row('pr:o/r#28', 'pr', { section: 'needs-you', need: 'answer', decision: { question: 'Merge PR #27 first?', why: 'w', options: [] } as unknown as Presentation['decision'] })
    const served = withServedNeeds([prA, prB], [prA, prB])
    expect(served.map((r) => r.presentation.section)).toEqual(['needs-you', 'waiting'])
  })

  it('collapses duplicate credential-403 outage cards in the same repo to one card while keeping other repos and non-403 cards', () => {
    const first = row('pr:o/r#10', 'pr', { section: 'needs-you', need: 'fix', label: 'A machine credential does not reach /api/gh-token', decision: { question: 'Fix 403?', why: 'gh-token returned 403', options: [] } as unknown as Presentation['decision'] })
    const dupA = row('story:o/r#22', 'story', { section: 'needs-you', need: 'fix', label: 'Stopped by a hub fault fixed on 2026-12-12', staleFault: { id: 'hub-403', fixedAt: '2026-12-12T23:31:31Z' }, decision: { question: 'Restart?', why: 'w', options: [] } as unknown as Presentation['decision'] })
    const dupB = row('pr:o/r#35', 'pr', { section: 'needs-you', need: 'fix', label: 'docketship app returned 403', decision: { question: 'Post review?', why: 'Resource not accessible by integration', options: [] } as unknown as Presentation['decision'] })
    const otherRepo = row('pr:x/y#12', 'pr', { section: 'needs-you', need: 'fix', label: 'docketship app returned 403', decision: { question: 'Fix 403?', why: 'gh-token returned 403', options: [] } as unknown as Presentation['decision'] }, 'x/y')
    const normal = card('story:o/r#40', 'Approve the spec?')
    const all = [dupB, first, dupA, otherRepo, normal]
    const served = withServedNeeds(all, all)
    expect(served.map((r) => [r.key, r.presentation.section])).toEqual([
      ['pr:o/r#35', 'waiting'],
      ['pr:o/r#10', 'needs-you'],
      ['story:o/r#22', 'waiting'],
      ['pr:x/y#12', 'needs-you'],
      ['story:o/r#40', 'needs-you'],
    ])
    expect(served[0]!.presentation.label).toBe('Waiting: same repo 403 outage already shown on #10')
    expect(served[2]!.presentation.label).toBe('Waiting: same repo 403 outage already shown on #10')
  })

  it('moves a PR carrying a blocked-by hold out of Needs you into Waiting', () => {
    const blockedPr = {
      key: 'pr:o/r#2233',
      kind: 'pr' as const,
      repo: 'o/r',
      state: { kind: 'busy', facts: { kind: 'needs-review', holds: ['needs-review label', 'blocked by o/r#3890'] }, work: { kind: 'ended', thread: { threadId: 't' }, ending: { kind: 'claims-done' }, draining: false } },
      presentation: { section: 'needs-you', need: 'review', label: 'Says done', actions: [{ op: 'open-pr' }], decision: { question: 'The thread says the work is done. Accept it?', why: 'w', options: [] } },
    } as unknown as ServedRow
    const [served] = withServedNeeds([blockedPr], [blockedPr])
    expect(served!.presentation.section).toBe('waiting')
    expect(served!.presentation.label).toBe('Waiting: blocked by o/r#3890')
  })

  it('collapses a cross-repo merge-ask card when the linked PR already has its own open card in Needs you', () => {
    const otherPr = row('pr:x/y#3810', 'pr', { section: 'needs-you', need: 'answer', label: 'Asking: Merge PR #3810?', decision: { question: 'Merge PR #3810?', why: 'w', options: [] } as unknown as Presentation['decision'] }, 'x/y')
    const crossStory = {
      key: 'story:o/r#131',
      kind: 'story' as const,
      repo: 'o/r',
      state: {
        kind: 'busy',
        facts: { kind: 'needs-owner', need: 'answer', detail: 'Merge PR 3810?' },
        work: {
          kind: 'ended',
          thread: { threadId: 't' },
          ending: {
            kind: 'waiting-on',
            pr: null,
            wait: { kind: OWNER_WAIT },
            text: 'Merge the setting into develop?',
            steps: { commands: [], paths: [], links: ['https://github.com/x/y/pull/3810'] },
          },
          draining: false,
        },
      },
      presentation: { section: 'needs-you', need: 'answer', label: 'Merge the setting?', actions: [{ op: 'open-issue' }], decision: { question: 'Merge PR 3810 into the other repo develop branch?', why: 'Waiting on this merge.', options: [] } },
    } as unknown as ServedRow
    const served = withServedNeeds([otherPr, crossStory], [otherPr, crossStory])
    expect(served.map((r) => r.presentation.section)).toEqual(['needs-you', 'waiting'])
    expect(served[1]!.presentation.label).toBe('Waiting: PR x/y#3810 already has its own card in Needs you')
  })
})

// docketship#419: an `asking` card (need `answer`) that reports a 403 outage joins the repo's 403 dedupe, and the machine-wide Claude sign-in outage shows once.
describe('withServedNeeds collapses auth outage cards (docketship#419)', () => {
  it('counts an asking 403 outage card in the same-repo 403 dedupe', () => {
    const first = row('pr:o/r#10', 'pr', { section: 'needs-you', need: 'fix', label: 'A machine credential does not reach /api/gh-token', decision: { question: 'Fix 403?', why: 'gh-token returned 403', options: [] } as unknown as Presentation['decision'] })
    const asking = row('story:o/r#30', 'story', { section: 'needs-you', need: 'answer', label: 'Asking: docketship app returned 403', decision: { question: 'Post the review?', why: 'docketship app returned 403 on the token lookup', options: [] } as unknown as Presentation['decision'] })
    const all = [asking, first]
    const served = withServedNeeds(all, all)
    expect(served.map((r) => [r.key, r.presentation.section])).toEqual([['story:o/r#30', 'waiting'], ['pr:o/r#10', 'needs-you']])
    expect(served[0]!.presentation.label).toBe('Waiting: same repo 403 outage already shown on #10')
  })

  it('collapses duplicate Claude could-not-authenticate cards to the lowest-numbered one (#7 here), across repos', () => {
    const auth = (key: string, repo: string, need: 'fix' | 'answer'): ServedRow => row(key, 'story', { section: 'needs-you', need, label: 'Claude could not authenticate', decision: { question: 'Sign Claude in again?', why: 'Claude could not authenticate. For subscription login, run `claude auth login` on this machine.', options: [] } as unknown as Presentation['decision'] }, repo)
    const a = auth('story:o/r#41', 'o/r', 'fix')
    const b = auth('story:o/r#12', 'o/r', 'answer')
    const c = auth('story:x/y#7', 'x/y', 'fix')
    const normal = card('story:o/r#50', 'Approve the spec?')
    const all = [a, b, c, normal]
    const served = withServedNeeds(all, all)
    expect(served.map((r) => [r.key, r.presentation.section])).toEqual([
      ['story:o/r#41', 'waiting'],
      ['story:o/r#12', 'waiting'],
      ['story:x/y#7', 'needs-you'],
      ['story:o/r#50', 'needs-you'],
    ])
    expect(served[0]!.presentation.label).toBe('Waiting: Claude sign-in outage already shown on #7')
  })

  it('leaves a lone Claude could-not-authenticate card in Needs you', () => {
    const only = row('story:o/r#41', 'story', { section: 'needs-you', need: 'fix', label: 'Claude could not authenticate', decision: { question: 'Sign in?', why: 'Claude could not authenticate.', options: [] } as unknown as Presentation['decision'] })
    expect(withServedNeeds([only], [only])[0]!.presentation.section).toBe('needs-you')
  })
})
