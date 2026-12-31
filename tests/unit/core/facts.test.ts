// Row lifecycle (reqts/row-lifecycle.md §3.1, §4): the facts functions are pure, so each rule gets one case.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { STALE_PENDING_STATUS_MS, epicFacts, envFacts, mergeVerdictOf, prFacts } from '../../../src/core/facts.js'
import { storyFacts } from '../../helpers/story-oracle.js'
import { setOwner, type Owner } from '../../../src/core/owner.js'
import type { ReviewBlock } from '../../../src/core/review-standard.js'
import { DEFAULT_REPO_POLICY, type EnvSnapshot, type IssueFacts, type IssueRef, type Marker, type PrSnapshot, type RepoPolicy } from '../../../src/core/model.js'

const now = new Date(2026, 9, 9, 12, 0, 0)
const daysAgo = (n: number): string => new Date(now.getTime() - n * 86_400_000).toISOString()

const issue = (over: Partial<IssueFacts> = {}): IssueFacts => ({
  key: 'story:o/r#1', repo: 'o/r', number: 1, kind: 'story', title: 't', url: 'https://github.com/o/r/issues/1',
  state: 'open', stateReason: null, createdAt: daysAgo(2), updatedAt: daysAgo(1), closedAt: null, labels: [], marker: null,
  blockedBy: [], markerRefs: [], hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], children: [],
  epic: null, dataFindings: [], closingPrs: [], ...over,
})

const marker = (over: Partial<Marker> = {}): Marker => ({ status: 'ready', rawStatus: 'ready', reason: null, until: null, confirmedAt: null, ...over })
const ref = (n: number, state: IssueRef['state'], repo = 'o/r'): IssueRef => ({ ref: `${repo}#${n}`, state })
const policy = (over: Partial<RepoPolicy> = {}): RepoPolicy => ({ ...DEFAULT_REPO_POLICY, ...over })
const story = (over: Partial<IssueFacts> = {}, p: RepoPolicy = policy()) => storyFacts(issue(over), p, now)
const epic = (over: Partial<IssueFacts> = {}, p: RepoPolicy = policy(), last: string | null = null) =>
  epicFacts(issue({ kind: 'epic', key: 'epic:o/r#1', ...over }), p, now, last)

describe('a PR whose closing issue is blocked (docketship#4773)', () => {
  const low = policy({ risk: 'low' })
  const green = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
    key: 'pr:o/r#10', repo: 'o/r', number: 10, title: 'feat: x', url: 'https://github.com/o/r/pull/10', isDraft: false, checks: 'success',
    mergeable: 'MERGEABLE', reviewDecision: null, headRef: 'story/x', baseRef: 'develop', headSha: 'abc123', labels: [], createdAt: daysAgo(1),
    body: '', files: [], filesTruncated: false, closes: ['story:o/r#1'], reviewedSha: null, ...over,
  })

  it('holds the PR and names each open or unread blocker once', () => {
    const closing = [issue({ blockedBy: [ref(2, 'open'), ref(3, 'closed'), ref(4, 'unread', 'o/other')] }), issue({ key: 'story:o/r#5', number: 5, blockedBy: [ref(2, 'open')] })]
    const holds = ['blocked by o/r#2', 'blocked by o/other#4']
    expect(prFacts(green({ closes: ['story:o/r#1', 'story:o/r#5'] }), closing, low, now)).toEqual({ kind: 'needs-review', holds })
    expect(mergeVerdictOf(green(), closing, low)).toEqual({ allowed: false, holds })
  })

  it('holds nothing once every blocker is closed', () => {
    expect(prFacts(green(), [issue({ blockedBy: [ref(2, 'closed')] })], low, now)).toEqual({ kind: 'mergeable' })
  })

  // docketship#4829: GitHub counts an open blocker in a repo the App cannot read, and names no ref for it.
  it('holds once for each closing issue with blockers GitHub counts and does not list, after the listed ones, and names that issue (#4847)', () => {
    const closing = [issue({ blockedBy: [ref(2, 'open')], unlistedBlockers: 2 }), issue({ key: 'story:o/r#5', number: 5, unlistedBlockers: 1 })]
    const holds = ['blocked by o/r#2', 'blocked by an issue GitHub does not list (it blocks o/r#1)', 'blocked by an issue GitHub does not list (it blocks o/r#5)']
    expect(prFacts(green({ closes: ['story:o/r#1', 'story:o/r#5'] }), closing, low, now)).toEqual({ kind: 'needs-review', holds })
  })

  it('holds nothing when GitHub counts no unlisted blocker', () => {
    expect(prFacts(green(), [issue({ unlistedBlockers: 0 })], low, now)).toEqual({ kind: 'mergeable' })
  })

  // That blocker closes only when this PR merges, so a hold on it would never lift.
  it('does not hold for a blocker the same PR closes', () => {
    const closing = [issue({ blockedBy: [ref(5, 'open', 'O/R')] }), issue({ key: 'story:o/r#5', number: 5 })]
    expect(prFacts(green({ closes: ['story:o/r#1', 'story:o/r#5'] }), closing, low, now)).toEqual({ kind: 'mergeable' })
  })

  it('does not hold a PR with no closing issue', () => {
    expect(prFacts(green({ closes: [] }), [], low, now)).toEqual({ kind: 'mergeable' })
  })

  it('is skipped on a head the owner marked reviewed, as every hold is', () => {
    expect(prFacts(green({ reviewedSha: 'abc123' }), [issue({ blockedBy: [ref(2, 'open')] })], low, now)).toEqual({ kind: 'mergeable' })
  })
})

describe('storyFacts, rules 1 to 12', () => {
  it('1: a closed issue is closed/done and carries its review items', () => {
    const reviewItems = [{ text: 'check it', referencePath: null }]
    expect(story({ state: 'closed', reviewItems }).disposition).toEqual({ kind: 'closed', how: 'done', reviewItems })
  })

  it('an unapproved story with askFacts carries them on its approve disposition as `story`', () => {
    const askFacts = { outcome: 'It does a thing.', doneWhen: [{ tag: 'James', text: 'record it', kind: 'owner' as const }] }
    const proposed = policy({ storyDefault: 'proposed' })
    expect(story({ askFacts }, proposed).disposition).toEqual({ kind: 'needs-owner', need: 'approve', detail: 'approve?', story: askFacts })
    expect(story({}, proposed).disposition).toEqual({ kind: 'needs-owner', need: 'approve', detail: 'approve?' })
  })

  it('(#980) an undelivered wake returns an open story with a PR to ready, without overriding a blocker', () => {
    const closingPrs = [{ repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' }]
    const ready = marker({ reason: 'wake undelivered' })
    expect(story({ marker: ready, closingPrs }).disposition.kind).toBe('ready')
    expect(story({ marker: ready, closingPrs, blockedBy: [ref(2, 'open')] }).disposition.kind).toBe('blocked')
    expect(story({ marker: marker(), closingPrs }).disposition.kind).toBe('in-review')
  })

  it('1: a done or dropped marker on an open issue does not close it (#685, a reopened epic)', () => {
    expect(story({ marker: marker({ status: 'done' }) }).disposition.kind).toBe('ready')
    expect(story({ marker: marker({ status: 'dropped' }) }).disposition.kind).toBe('ready')
    expect(epic({ marker: marker({ status: 'done' }) }).disposition.kind).not.toBe('closed')
  })

  it('1: a done marker on an open issue still closes it while review items wait for James (the closed-items row)', () => {
    const reviewItems = [{ text: 'check it', referencePath: null }]
    expect(story({ marker: marker({ status: 'done' }), reviewItems }).disposition).toEqual({ kind: 'closed', how: 'done', reviewItems })
  })

  it('1: a closed issue whose marker reads anything else is closed by its state', () => {
    expect(story({ state: 'closed', marker: marker({ status: 'active' }) }).disposition).toMatchObject({ kind: 'closed', how: 'done' })
  })

  it('1: a dropped marker on a closed issue, NOT_PLANNED and DUPLICATE all read dropped', () => {
    expect(story({ state: 'closed', marker: marker({ status: 'dropped' }) }).disposition).toMatchObject({ kind: 'closed', how: 'dropped' })
    expect(story({ state: 'closed', stateReason: 'NOT_PLANNED' }).disposition).toMatchObject({ how: 'dropped' })
    expect(story({ state: 'closed', stateReason: 'DUPLICATE' }).disposition).toMatchObject({ how: 'dropped' })
    expect(story({ state: 'closed', stateReason: 'COMPLETED' }).disposition).toMatchObject({ how: 'done' })
  })

  it('2: a deferred marker holds until the end of the until day in local time', () => {
    const m = marker({ status: 'deferred', until: '2026-10-09' })
    expect(story({ marker: m }).disposition).toEqual({ kind: 'deferred', until: '2026-10-09' })
    const late = storyFacts(issue({ marker: m }), policy(), new Date(2026, 9, 9, 23, 59, 59))
    expect(late.disposition.kind).toBe('deferred')
    const next = storyFacts(issue({ marker: m }), policy(), new Date(2026, 9, 10, 0, 0, 0))
    expect(next.disposition.kind).toBe('ready')
  })

  it('2: a deferred marker with a past until, or no until, falls through', () => {
    expect(story({ marker: marker({ status: 'deferred', until: '2026-10-01' }) }).disposition.kind).toBe('ready')
    expect(story({ marker: marker({ status: 'deferred', until: null }) }).disposition.kind).toBe('ready')
    expect(story({ marker: marker({ status: 'deferred', until: 'soon' }) }).disposition.kind).toBe('ready')
  })

  // docketship#3494: a marker hold carries the login and time of the status comment that wrote the marker, as the on-hold hold carries its label event's.
  it('3: a marker hold carries the author and time of the status comment that wrote it (#3494)', () => {
    const at = '2026-11-13T03:00:00Z'
    const blocked = marker({ status: 'blocked', reason: 'waiting on legal' })
    expect(story({ marker: blocked, markerBy: { login: 'james', at } }).disposition).toEqual({ kind: 'held', why: { code: 'marker', text: 'waiting on legal', by: 'james', at } })
    expect(story({ marker: blocked, markerBy: { login: null, at } }).disposition).toEqual({ kind: 'held', why: { code: 'marker', text: 'waiting on legal', by: null, at } })
    expect(story({ marker: blocked }).disposition).toEqual({ kind: 'held', why: { code: 'marker', text: 'waiting on legal' } })
    expect(epic({ marker: blocked, markerBy: { login: 'james', at } }).disposition).toEqual({ kind: 'held', why: { code: 'marker', text: 'waiting on legal', by: 'james', at } })
  })

  // docketship#3490: the on-hold label event names who set the hold and when.
  it('3: the on-hold hold carries the login and time of the label event (#3490)', () => {
    const at = '2026-11-13T03:00:00Z'
    expect(story({ labels: ['on-hold'], heldBy: { login: 'james', at } }).disposition).toEqual({ kind: 'held', why: { code: 'on-hold-label', by: 'james', at } })
    expect(story({ labels: ['on-hold'], heldBy: { login: null, at } }).disposition).toEqual({ kind: 'held', why: { code: 'on-hold-label', by: null, at } })
    expect(story({ labels: ['on-hold'], heldBy: null }).disposition).toEqual({ kind: 'held', why: { code: 'on-hold-label' } })
    expect(epic({ labels: ['on-hold'], heldBy: { login: 'james', at } }).disposition).toEqual({ kind: 'held', why: { code: 'on-hold-label', by: 'james', at } })
  })

  it('3: the on-hold label holds the story', () => {
    expect(story({ labels: ['on-hold'] }).disposition).toEqual({ kind: 'held', why: { code: 'on-hold-label' } })
  })

  it('3: the first data finding holds the story', () => {
    const first = { code: 'cycle' as const, text: 'a -> b -> a' }
    const second = { code: 'no-epic' as const, text: 'no epic' }
    expect(story({ dataFindings: [first, second] }).disposition).toEqual({ kind: 'held', why: { code: 'data', finding: first } })
  })

  // docketship flux-gates: a repo's `holds` policy keeps a story with an external reviewer's label out of every start path.
  describe('3b: external holds from policy', () => {
    const holds = [{ labels: ['domain/physics', 'domain/models', 'domain/data'], unless: 'domain-reviewed', waitingOn: 'MechE sign-off (djcurran17, kiya-Rah)' }]
    const held = policy({ holds })
    const external = { kind: 'held', why: { code: 'external', text: 'MechE sign-off (djcurran17, kiya-Rah)' } }

    it('a ready, approved story carrying a hold label is held external', () => {
      expect(story({ labels: ['domain/data', 'approved'] }, held).disposition).toEqual(external)
    })

    it('the unless label clears the hold', () => {
      expect(story({ labels: ['domain/data', 'approved', 'domain-reviewed'] }, held).disposition).toEqual({ kind: 'ready' })
    })

    it('a hold with no unless label never clears', () => {
      const forever = policy({ holds: [{ labels: ['legal'], unless: null, waitingOn: 'legal' }] })
      expect(story({ labels: ['legal', 'domain-reviewed'] }, forever).disposition).toEqual({ kind: 'held', why: { code: 'external', text: 'legal' } })
    })

    // docketship#1840: Example-Org/example-app's check-domain-signoff.sh fails a PR on any `domain/` label, so a `domain/*` hold entry matches the same prefix.
    describe('a hold label ending in /* matches the prefix', () => {
      const prefix = policy({ holds: [{ labels: ['domain/*'], unless: 'domain-reviewed', waitingOn: 'MechE sign-off' }] })
      const prefixed = { kind: 'held', why: { code: 'external', text: 'MechE sign-off' } }

      it('a label the policy never named holds the story', () => {
        expect(story({ labels: ['domain/thermal', 'approved'] }, prefix).disposition).toEqual(prefixed)
      })

      it('the unless label still clears it', () => {
        expect(story({ labels: ['domain/thermal', 'approved', 'domain-reviewed'] }, prefix).disposition).toEqual({ kind: 'ready' })
      })

      it('a label that only starts with the same letters does not hold', () => {
        expect(story({ labels: ['domainx', 'domain-reviewed-late', 'approved'] }, prefix).disposition).toEqual({ kind: 'ready' })
      })

      it('an entry without /* still matches only its own name', () => {
        const exact = policy({ holds: [{ labels: ['domain/physics'], unless: null, waitingOn: 'MechE sign-off' }] })
        expect(story({ labels: ['domain/physics-extra', 'approved'] }, exact).disposition).toEqual({ kind: 'ready' })
        expect(story({ labels: ['domain/physics', 'approved'] }, exact).disposition).toEqual(prefixed)
      })
    })

    it('a blocked marker with no refs and a hold label reads external, not a releasable marker hold', () => {
      expect(story({ labels: ['domain/physics', 'approved'], marker: marker({ status: 'blocked', reason: 'waits' }) }, held).disposition).toEqual(external)
    })

    it('an open closing PR and a hold label read external and keep the PR for Open PR', () => {
      const prs = [{ repo: 'o/r', number: 40, url: 'https://github.com/o/r/pull/40' }]
      expect(story({ labels: ['domain/physics'], closingPrs: prs }, held).disposition).toEqual({ ...external, why: { ...external.why, prs } })
    })

    it('open dependencies and the on-hold label lose to the external hold; closed and deferred win', () => {
      expect(story({ labels: ['domain/models'], blockedBy: [ref(2, 'open')] }, held).disposition).toEqual(external)
      expect(story({ labels: ['domain/models', 'on-hold'] }, held).disposition).toEqual(external)
      expect(story({ labels: ['domain/models'], state: 'closed' }, held).disposition.kind).toBe('closed')
      expect(story({ labels: ['domain/models'], marker: marker({ status: 'deferred', until: '2026-10-09' }) }, held).disposition.kind).toBe('deferred')
    })

    it('an unapproved story under story_default proposed is held, not asked to approve', () => {
      expect(story({ labels: ['domain/models'] }, policy({ holds, storyDefault: 'proposed' })).disposition).toEqual(external)
    })

    it('an epic with a hold label is unaffected', () => {
      expect(epic({ labels: ['domain/data'] }, held).disposition).toEqual({ kind: 'ready' })
    })

    it('no holds in policy leaves the same labels ready', () => {
      expect(story({ labels: ['domain/data', 'approved'] }).disposition).toEqual({ kind: 'ready' })
    })
  })

  describe('3c: needs-decision label', () => {
    it('needs-decision on an approved story asks for an answer with the first Parked bullet', () => {
      expect(story({ labels: ['approved', 'needs-decision'], parked: ['pick the unit', 'other'] }).disposition).toEqual({ kind: 'needs-owner', need: 'answer', detail: 'pick the unit' })
    })

    it('needs-decision with no parked item or question reads the label as the detail', () => {
      expect(story({ labels: ['approved', 'needs-decision'] }).disposition).toEqual({ kind: 'needs-owner', need: 'answer', detail: 'needs-decision label' })
    })

    it('needs-decision uses the first open question when nothing is parked', () => {
      expect(story({ labels: ['approved', 'needs-decision'], questions: ['which unit?'] }).disposition).toEqual({ kind: 'needs-owner', need: 'answer', detail: 'which unit?' })
    })

    it('an unapproved story under story_default proposed still asks for approval first', () => {
      expect(story({ labels: ['needs-decision'] }, policy({ storyDefault: 'proposed' })).disposition).toMatchObject({ need: 'approve' })
    })

    it('a hold label wins over needs-decision', () => {
      const holds = [{ labels: ['domain/data'], unless: null, waitingOn: 'MechE' }]
      expect(story({ labels: ['approved', 'needs-decision', 'domain/data'] }, policy({ holds })).disposition).toMatchObject({ kind: 'held' })
    })
  })

  it('4: a blocked marker whose refs are all closed or unknown is skipped', () => {
    const m = marker({ status: 'blocked', reason: 'waits' })
    expect(story({ marker: m, markerRefs: [ref(5, 'closed'), ref(6, 'unknown')] }).disposition.kind).toBe('ready')
  })

  it('4: a blocked marker with an unread ref blocks on it (#4487)', () => {
    const m = marker({ status: 'blocked', reason: 'waits' })
    expect(story({ marker: m, markerRefs: [ref(5, 'closed'), ref(6, 'unread')] }).disposition).toEqual({ kind: 'blocked', refs: ['o/r#6'] })
  })

  it('4: a blocked marker with an open ref blocks on the open refs only', () => {
    const m = marker({ status: 'blocked' })
    expect(story({ marker: m, markerRefs: [ref(5, 'closed'), ref(7, 'open'), ref(8, 'open')] }).disposition).toEqual({ kind: 'blocked', refs: ['o/r#7', 'o/r#8'] })
  })

  it('4: a blocked marker with no refs is a hold carrying its reason', () => {
    expect(story({ marker: marker({ status: 'blocked', reason: 'waiting on legal' }) }).disposition).toEqual({ kind: 'held', why: { code: 'marker', text: 'waiting on legal' } })
    expect(story({ marker: marker({ status: 'blocked', reason: null }) }).disposition).toEqual({ kind: 'held', why: { code: 'marker', text: '' } })
  })

  it('5: open after and blocked_by refs block, deduplicated in order', () => {
    const d = story({ blockedBy: [ref(2, 'open'), ref(3, 'closed'), ref(4, 'open'), ref(9, 'unknown')] }).disposition
    expect(d).toEqual({ kind: 'blocked', refs: ['o/r#2', 'o/r#4'] })
  })

  it('6: an open PR that closes the story puts it in review', () => {
    const prs = [{ repo: 'o/r', number: 40, url: 'https://github.com/o/r/pull/40' }]
    expect(story({ closingPrs: prs }).disposition).toEqual({ kind: 'in-review', prs })
  })

  it('7: an unapproved story under story_default proposed needs approval', () => {
    const p = policy({ storyDefault: 'proposed' })
    expect(story({}, p).disposition).toEqual({ kind: 'needs-owner', need: 'approve', detail: 'approve?' })
    expect(story({ labels: ['approved'] }, p).disposition.kind).toBe('ready')
  })

  it('7: an agent-in-progress story without the approved label does not need approval (#723, the claim swap drops approved)', () => {
    const p = policy({ storyDefault: 'proposed' })
    expect(story({ labels: ['agent-in-progress'] }, p).disposition).toEqual({ kind: 'ready' })
    expect(story({ labels: ['agent-in-progress'], lint: ['vague goal'] }, p).disposition).toMatchObject({ kind: 'needs-owner', need: 'define' })
  })

  // docketship flux-gates (Gap 2): under storyDefault active, an approval label alone sends a story to James.
  it('7: under storyDefault active an unlabeled story with a Done-when is ready', () => {
    expect(story({}, policy({ storyDefault: 'active' })).disposition).toEqual({ kind: 'ready' })
  })

  it('7: under storyDefault active a story labeled risk/security needs approval, and approved clears it', () => {
    const p = policy({ storyDefault: 'active' })
    expect(story({ labels: ['risk/security'] }, p).disposition).toEqual({ kind: 'needs-owner', need: 'approve', detail: 'approve?' })
    expect(story({ labels: ['risk/security', 'approved'] }, p).disposition.kind).toBe('ready')
    expect(story({ labels: ['risk/security', 'agent-in-progress'] }, p).disposition.kind).toBe('ready')
  })

  it('7: an approval label ending in /* matches any label with that prefix, other entries match exactly', () => {
    const p = policy({ storyDefault: 'active' })
    expect(story({ labels: ['compliance/soc2'] }, p).disposition).toMatchObject({ need: 'approve' })
    expect(story({ labels: ['compliance'] }, p).disposition.kind).toBe('ready')
    expect(story({ labels: ['risk/security-lite'] }, p).disposition.kind).toBe('ready')
    expect(story({ labels: ['needs-decision'] }, p).disposition).toMatchObject({ need: 'approve' })
  })

  it('7 (#1689): needs-decision with a Parked entry reads answer with the parked text, not approve', () => {
    const p = policy({ storyDefault: 'active' })
    expect(story({ labels: ['needs-decision'], parked: ['pick the unit'] }, p).disposition).toEqual({ kind: 'needs-owner', need: 'answer', detail: 'pick the unit' })
    expect(story({ labels: ['needs-decision'], questions: ['which unit?'] }, p).disposition).toEqual({ kind: 'needs-owner', need: 'answer', detail: 'which unit?' })
  })

  it('7 (#1689): risk/security still reads approve with or without a Parked entry', () => {
    const p = policy({ storyDefault: 'active' })
    expect(story({ labels: ['risk/security'] }, p).disposition).toEqual({ kind: 'needs-owner', need: 'approve', detail: 'approve?' })
    expect(story({ labels: ['risk/security', 'needs-decision'], parked: ['q'] }, p).disposition).toMatchObject({ need: 'approve' })
  })

  it('7: approvalLabels [] disables the label gate', () => {
    expect(story({ labels: ['risk/security'] }, policy({ storyDefault: 'active', approvalLabels: [] })).disposition).toEqual({ kind: 'ready' })
  })

  it('8: a needs-input marker (not needs-review) asks for an answer with the marker reason', () => {
    const m = marker({ status: 'needs-input', rawStatus: 'needs-input', reason: 'which db?' })
    expect(story({ marker: m }).disposition).toEqual({ kind: 'needs-owner', need: 'answer', detail: 'which db?' })
  })

  it('8: a parked entry or an open question asks for an answer', () => {
    expect(story({ parked: ['pick a color'] }).disposition).toEqual({ kind: 'needs-owner', need: 'answer', detail: 'pick a color' })
    expect(story({ questions: ['why?'] }).disposition).toEqual({ kind: 'needs-owner', need: 'answer', detail: 'why?' })
  })

  it('9: a needs-review marker or label asks for review', () => {
    const m = marker({ status: 'needs-input', rawStatus: 'needs-review', reason: 'check PR' })
    expect(story({ marker: m }).disposition).toMatchObject({ kind: 'needs-owner', need: 'review' })
    expect(story({ labels: ['needs-review'] }).disposition).toMatchObject({ kind: 'needs-owner', need: 'review' })
  })

  it('10: no Done when section needs a definition', () => {
    expect(story({ hasDoneWhen: false }).disposition).toEqual({ kind: 'needs-owner', need: 'define', detail: 'no ## Done when section' })
  })

  it('10: a lint line needs a definition and names the first line', () => {
    expect(story({ lint: ['vague goal', 'other'] }).disposition).toEqual({ kind: 'needs-owner', need: 'define', detail: 'vague goal' })
  })

  it('(#952) an open defect-labeled story with no repro comment needs a repro, and no Start is offered until one exists', () => {
    expect(story({ labels: ['defect'] }).disposition).toEqual({ kind: 'needs-owner', need: 'repro', detail: 'no failing test posted yet' })
  })

  it('(#952) a defect with no Done when still reads repro, because the repro thread needs no Done when', () => {
    expect(story({ labels: ['defect'], hasDoneWhen: false }).disposition).toMatchObject({ kind: 'needs-owner', need: 'repro' })
  })

  it('(#952) a defect whose repro comment exists reads ready, so its fix starts', () => {
    expect(story({ labels: ['defect'], reproPosted: true }).disposition).toEqual({ kind: 'ready' })
  })

  it('(#952) a defect with an open question or an open PR keeps the answer or in-review row; a closed defect stays closed', () => {
    expect(story({ labels: ['defect'], parked: ['which build?'] }).disposition).toMatchObject({ need: 'answer' })
    const closingPrs = [{ repo: 'o/r', number: 3, url: 'https://github.com/o/r/pull/3' }]
    expect(story({ labels: ['defect'], closingPrs }).disposition.kind).toBe('in-review')
    expect(story({ labels: ['defect'], state: 'closed' }).disposition.kind).toBe('closed')
  })

  it('(#952) a story with no defect label never reads repro', () => {
    expect(story({ labels: ['bug'] }).disposition).toEqual({ kind: 'ready' })
  })

  it('11: a marker active with no other rule reads stopped', () => {
    expect(story({ marker: marker({ status: 'active' }) }).disposition).toEqual({ kind: 'needs-owner', need: 'stopped', detail: 'marked active, no live thread' })
  })

  it('12: otherwise the story is ready', () => {
    expect(story().disposition).toEqual({ kind: 'ready' })
  })

  it('keeps the order: closed beats deferred, on-hold beats a blocked marker, blocked beats in-review', () => {
    expect(story({ state: 'closed', labels: ['on-hold'] }).disposition.kind).toBe('closed')
    expect(story({ labels: ['on-hold'], marker: marker({ status: 'blocked' }) }).disposition.kind).toBe('held')
    const prs = [{ repo: 'o/r', number: 40, url: 'u' }]
    expect(story({ blockedBy: [ref(2, 'open')], closingPrs: prs }).disposition.kind).toBe('blocked')
    expect(story({ closingPrs: prs, questions: ['q'] }).disposition.kind).toBe('in-review')
  })

  it('a needs-input marker whose rawStatus is needs-review does not answer, it reviews', () => {
    const m = marker({ status: 'needs-input', rawStatus: 'needs-review', reason: 'r' })
    expect(story({ marker: m, hasDoneWhen: false }).disposition).toMatchObject({ need: 'review' })
  })
})

describe('story annotations', () => {
  it('stale applies to ready, answer and blocked and carries the reference timestamp', () => {
    const created = daysAgo(10)
    const ready = story({ createdAt: created })
    expect(ready.disposition.kind).toBe('ready')
    expect(ready.annotations.stale).toEqual({ since: created })
    expect(story({ createdAt: created, questions: ['q'] }).annotations.stale).toEqual({ since: created })
    expect(story({ createdAt: created, blockedBy: [ref(2, 'open')] }).annotations.stale).toEqual({ since: created })
  })

  it('stale does not apply to other dispositions', () => {
    const created = daysAgo(10)
    expect(story({ createdAt: created, labels: ['on-hold'] }).annotations.stale).toBeNull()
    expect(story({ createdAt: created, hasDoneWhen: false }).annotations.stale).toBeNull()
  })

  it('confirmedAt resets the stale clock and is the reported since', () => {
    const confirmed = daysAgo(1)
    const r = story({ createdAt: daysAgo(10), marker: marker({ status: 'ready', confirmedAt: confirmed }) })
    expect(r.annotations.stale).toBeNull()
    const old = daysAgo(5)
    expect(story({ createdAt: daysAgo(10), marker: marker({ status: 'ready', confirmedAt: old }) }).annotations.stale).toEqual({ since: old })
  })

  it('stale needs the age to exceed stale_after strictly', () => {
    const exactly = new Date(now.getTime() - DEFAULT_REPO_POLICY.staleAfterMs).toISOString()
    expect(story({ createdAt: exactly }).annotations.stale).toBeNull()
  })

  it('new is true for an issue filed within 24 hours', () => {
    expect(story({ createdAt: new Date(now.getTime() - 3_600_000).toISOString() }).annotations.new).toBe(true)
    expect(story({ createdAt: new Date(now.getTime() - 86_400_000).toISOString() }).annotations.new).toBe(false)
  })

  it('new is false for a closed issue or one held for a data finding, however recently filed', () => {
    const createdAt = new Date(now.getTime() - 3_600_000).toISOString()
    expect(story({ createdAt, state: 'closed' }).annotations.new).toBe(false)
    expect(story({ createdAt, dataFindings: [{ code: 'no-epic', text: 'no epic' }] }).annotations.new).toBe(false)
    expect(epic({ createdAt, state: 'closed' }).annotations.new).toBe(false)
  })
})

describe('epicFacts', () => {
  it('closed', () => {
    expect(epic({ state: 'closed' }).disposition).toMatchObject({ kind: 'closed', how: 'done' })
    expect(epic({ state: 'closed', marker: marker({ status: 'dropped' }) }).disposition).toMatchObject({ kind: 'closed', how: 'dropped' })
  })

  it('deferred', () => {
    expect(epic({ marker: marker({ status: 'deferred', until: '2026-10-12' }) }).disposition).toEqual({ kind: 'deferred', until: '2026-10-12' })
  })

  it('on-hold label or a data finding holds', () => {
    expect(epic({ labels: ['on-hold'] }).disposition).toEqual({ kind: 'held', why: { code: 'on-hold-label' } })
    const finding = { code: 'cycle' as const, text: 'loop' }
    expect(epic({ dataFindings: [finding] }).disposition).toEqual({ kind: 'held', why: { code: 'data', finding } })
  })

  it('a blocked marker behaves as for stories', () => {
    const m = marker({ status: 'blocked', reason: 'x' })
    expect(epic({ marker: m, markerRefs: [ref(3, 'open')] }).disposition).toEqual({ kind: 'blocked', refs: ['o/r#3'] })
    expect(epic({ marker: m }).disposition).toEqual({ kind: 'held', why: { code: 'marker', text: 'x' } })
    expect(epic({ marker: m, markerRefs: [ref(3, 'closed')] }).disposition.kind).toBe('ready')
  })

  it('open blocked_by refs block (#954)', () => {
    expect(epic({ blockedBy: [ref(2, 'open'), ref(5, 'open')] }).disposition).toEqual({ kind: 'blocked', refs: ['o/r#2', 'o/r#5'] })
  })

  it('a needs-input marker asks for an answer', () => {
    const m = marker({ status: 'needs-input', rawStatus: 'needs-input', reason: 'scope?' })
    expect(epic({ marker: m }).disposition).toEqual({ kind: 'needs-owner', need: 'answer', detail: 'scope?' })
  })

  it('the proposed label asks for activation', () => {
    expect(epic({ labels: ['proposed'] }).disposition).toMatchObject({ kind: 'needs-owner', need: 'activate' })
  })

  it('one or more sub-issues all closed asks for verification', () => {
    expect(epic({ children: [ref(2, 'closed'), ref(3, 'closed')] }).disposition).toMatchObject({ kind: 'needs-owner', need: 'verify' })
  })

  describe('(#1936) a WAITING ON #children marker whose refs differ from the current children', () => {
    const waiting = marker({ status: 'blocked', rawStatus: 'blocked', reason: 'WAITING ON #children (thread t1)', refs: ['o/r#2'] })
    const sub = { problems: [] }

    it('asks for verification when every current child is closed', () => {
      const children = [ref(2, 'closed'), ref(3, 'closed'), ref(4, 'closed')]
      expect(epic({ marker: waiting, epicChildren: sub, children }).disposition).toMatchObject({ kind: 'needs-owner', need: 'verify' })
    })

    it('still reads held when an open child is missing from the marker', () => {
      const children = [ref(2, 'closed'), ref(3, 'open')]
      expect(epic({ marker: waiting, epicChildren: sub, children }).disposition).toMatchObject({ kind: 'held', why: { code: 'marker', text: 'epic children changed; reconfirm the wait' } })
    })
  })

  it('an epic with no sub-issues is ready, and one with an open sub-issue is ready', () => {
    expect(epic().disposition).toEqual({ kind: 'ready' })
    expect(epic({ children: [ref(2, 'closed'), ref(3, 'open')] }).disposition).toEqual({ kind: 'ready' })
  })

  it('stale uses epic_stale_after against lastEpicActivityAt, falling back to createdAt', () => {
    const p = policy({ epicStaleAfterMs: 5 * 86_400_000 })
    const activity = daysAgo(8)
    expect(epic({ createdAt: daysAgo(30) }, p, activity).annotations.stale).toEqual({ since: activity })
    expect(epic({ createdAt: daysAgo(30) }, p, daysAgo(1)).annotations.stale).toBeNull()
    const created = daysAgo(30)
    expect(epic({ createdAt: created }, p, null).annotations.stale).toEqual({ since: created })
  })

  it('new is true for an epic filed within 24 hours', () => {
    expect(epic({ createdAt: new Date(now.getTime() - 1000).toISOString() }).annotations.new).toBe(true)
  })
})

const pr = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  key: 'pr:o/r#10', repo: 'o/r', number: 10, title: 'feat: x', url: 'https://github.com/o/r/pull/10', isDraft: false, checks: 'success',
  mergeable: 'MERGEABLE', reviewDecision: null, headRef: 'thread/x', baseRef: 'develop', headSha: 'abc123', labels: [], createdAt: daysAgo(1),
  body: '', files: ['src/a.ts'], filesTruncated: false, closes: [], reviewedSha: null, ...over,
})
const lowRisk = policy({ risk: 'low', autoMerge: false })
const facts = (over: Partial<PrSnapshot> = {}, p: RepoPolicy = lowRisk, closed: IssueFacts[] = []) => prFacts(pr(over), closed, p, now)

describe('prFacts, a PR in the merge queue (reqts/merge-queue-enqueue.md)', () => {
  it('reads mergeable with queued set, whatever the auto-merge policy and holds say', () => {
    expect(facts({ inMergeQueue: true })).toEqual({ kind: 'mergeable', queued: true })
    expect(facts({ inMergeQueue: true }, { ...lowRisk, autoMerge: true })).toEqual({ kind: 'mergeable', queued: true })
  })

  it('still reads red for a conflict or failing checks, so a PR the queue dropped reaches the fix path', () => {
    expect(facts({ inMergeQueue: true, mergeable: 'CONFLICTING' }).kind).toBe('red')
    expect(facts({ inMergeQueue: true, checks: 'failure' }).kind).toBe('red')
  })

  it('reads as before when inMergeQueue is absent', () => {
    expect(facts()).toEqual({ kind: 'mergeable' })
  })
})

// docketship#3983: a `heal:queue-ejected` record at the head sha says GitHub dropped the PR from its merge queue; derive passes it as `queueEjected`.
describe('prFacts, a PR the merge queue ejected', () => {
  const auto = policy({ risk: 'low', autoMerge: true })
  const ejected = (over: Partial<PrSnapshot> = {}, p: RepoPolicy = auto) => prFacts(pr(over), [], p, now, null, null, null, true)

  it('reads red with the queue-ejected reason, where the same PR without the record reads auto', () => {
    expect(ejected()).toEqual({ kind: 'red', why: ['queue-ejected'] })
    expect(facts({}, auto).kind).toBe('auto')
  })

  it('reads red for a mergeable PR of a repo that does not auto-merge', () => {
    expect(ejected({}, lowRisk)).toEqual({ kind: 'red', why: ['queue-ejected'] })
  })

  it('keeps its own reason beside a conflict', () => {
    expect(ejected({ mergeable: 'CONFLICTING' })).toMatchObject({ kind: 'red', why: ['conflict', 'queue-ejected'] })
  })

  it('draft outranks it, and a PR that holds a queue entry now reads queued', () => {
    expect(ejected({ isDraft: true })).toEqual({ kind: 'draft' })
    expect(ejected({ inMergeQueue: true })).toEqual({ kind: 'mergeable', queued: true })
  })
})

// docketship#4085: a `heal:batch-failed` record at the head sha says a bisect of a failed merge batch blamed the PR; derive passes it as `batchFailed`.
describe('prFacts, a PR a failed batch run blamed', () => {
  const auto = policy({ risk: 'low', autoMerge: true })
  const blamed = (over: Partial<PrSnapshot> = {}, p: RepoPolicy = auto) => prFacts(pr(over), [], p, now, null, null, null, false, null, null, true)

  it('reads red with the batch-failed reason, where the same PR without the record reads auto', () => {
    expect(blamed()).toEqual({ kind: 'red', why: ['batch-failed'] })
    expect(facts({}, auto).kind).toBe('auto')
  })

  it('reads red for a mergeable PR of a repo that does not auto-merge', () => {
    expect(blamed({}, lowRisk)).toEqual({ kind: 'red', why: ['batch-failed'] })
  })

  it('keeps its own reason beside a conflict, and draft outranks it', () => {
    expect(blamed({ mergeable: 'CONFLICTING' })).toMatchObject({ kind: 'red', why: ['conflict', 'batch-failed'] })
    expect(blamed({ isDraft: true })).toEqual({ kind: 'draft' })
  })
})

describe('prFacts', () => {
  it('draft', () => {
    expect(facts({ isDraft: true })).toEqual({ kind: 'draft' })
  })

  it('draft outranks red', () => {
    expect(facts({ isDraft: true, checks: 'failure' })).toEqual({ kind: 'draft' })
  })

  // docketship#1937: five open prediction PRs closed only stories that were already closed and sat Red or Draft with no end.
  describe('a PR whose closing issues are all closed (#1937)', () => {
    const closed = (n: number) => issue({ key: `story:o/r#${n}`, number: n, state: 'closed', closedAt: daysAgo(1) })
    const open = (n: number) => issue({ key: `story:o/r#${n}`, number: n, state: 'open' })

    it('reads closing-closed, outranking draft, red and a mergeable head', () => {
      expect(facts({ closes: ['story:o/r#5'], isDraft: true }, lowRisk, [closed(5)])).toMatchObject({ kind: 'closing-closed' })
      expect(facts({ closes: ['story:o/r#5'], checks: 'failure', mergeable: 'CONFLICTING' }, lowRisk, [closed(5)])).toMatchObject({ kind: 'closing-closed' })
      expect(facts({ closes: ['story:o/r#5', 'story:o/r#6'] }, lowRisk, [closed(5), closed(6)])).toMatchObject({ kind: 'closing-closed' })
    })

    it('names how and when each closing story closed, for the decision James sees (James, 2026-11-11)', () => {
      const out = facts({ closes: ['story:o/r#5'] }, lowRisk, [closed(5)])
      expect(out.kind === 'closing-closed' ? out.closed?.map((c) => c.ref) : null).toEqual(['o/r#5'])
    })

    it('keeps the current state while one closing issue is open', () => {
      expect(facts({ closes: ['story:o/r#5', 'story:o/r#6'], checks: 'failure' }, lowRisk, [closed(5), open(6)])).toEqual({ kind: 'red', why: ['checks'] })
      expect(facts({ closes: ['story:o/r#5'], isDraft: true }, lowRisk, [open(5)])).toEqual({ kind: 'draft' })
    })

    it('keeps the current state when a closing issue is missing from the snapshot, or the PR closes nothing', () => {
      expect(facts({ closes: ['story:o/r#5', 'story:o/r#6'], isDraft: true }, lowRisk, [closed(5)])).toEqual({ kind: 'draft' })
      expect(facts({ isDraft: true })).toEqual({ kind: 'draft' })
    })
  })

  it('(#3488) a red PR names each failing check with its first output line, and the base a conflict names', () => {
    const failingChecks = [{ name: 'docketship/done-when', signature: 'FAILURE' }, { name: 'build', signature: 'FAILURE' }]
    expect(facts({ checks: 'failure', mergeable: 'CONFLICTING', baseRef: 'story/3448-x', failingChecks, doneWhenLine: 'sh: GET: command not found' })).toEqual({
      kind: 'red', why: ['checks', 'conflict'], base: 'story/3448-x',
      failing: [{ name: 'docketship/done-when', line: 'sh: GET: command not found' }, { name: 'build', line: null }],
    })
    // The line comes from the done-when comment only for the done-when check; a snapshot with no failing checks names none.
    expect(facts({ checks: 'failure', failingChecks: [{ name: 'build', signature: 'FAILURE' }], doneWhenLine: 'x' })).toEqual({ kind: 'red', why: ['checks'], failing: [{ name: 'build', line: null }] })
    expect(facts({ checks: 'failure', failingChecks: [], doneWhenLine: 'x' })).toEqual({ kind: 'red', why: ['checks'] })
    expect(facts({ checks: 'failure', failingChecks: [{ name: 'docketship/done-when', signature: 'FAILURE' }] })).toEqual({ kind: 'red', why: ['checks'], failing: [{ name: 'docketship/done-when', line: null }] })
  })

  it('red names each reason in order', () => {
    expect(facts({ checks: 'failure' })).toEqual({ kind: 'red', why: ['checks'] })
    expect(facts({ mergeable: 'CONFLICTING' })).toEqual({ kind: 'red', why: ['conflict'], base: 'develop' })
    expect(facts({ reviewDecision: 'CHANGES_REQUESTED' })).toEqual({ kind: 'red', why: ['changes-requested'] })
    expect(facts({ checks: 'failure', mergeable: 'CONFLICTING', reviewDecision: 'CHANGES_REQUESTED' })).toEqual({ kind: 'red', why: ['checks', 'conflict', 'changes-requested'], base: 'develop' })
  })

  it('checking: pending checks or mergeability not yet computed', () => {
    expect(facts({ checks: 'pending' })).toEqual({ kind: 'checking' })
    // docketship#3247: a PR waiting only on GitHub's mergeability says so, so the row does not read as a CI wait.
    expect(facts({ mergeable: 'UNKNOWN' })).toEqual({ kind: 'checking', uncomputed: true })
    expect(facts({ checks: 'success', mergeable: 'UNKNOWN' })).toEqual({ kind: 'checking', uncomputed: true })
    expect(facts({ checks: 'pending', mergeable: 'UNKNOWN' })).toEqual({ kind: 'checking' })
  })

  // docketship#3247: the fetch layer maps REST mergeable_state onto `mergeable`, so a settled PR leaves `checking`.
  it('a PR whose mergeability settled leaves checking: CONFLICTING reads red for the conflict, MERGEABLE with every check complete reads its merge fact', () => {
    expect(facts({ checks: 'success', mergeable: 'CONFLICTING' })).toEqual({ kind: 'red', why: ['conflict'], base: 'develop' })
    expect(facts({ checks: 'success', mergeable: 'MERGEABLE' })).toEqual({ kind: 'mergeable' })
  })

  // docketship#1459: a commit status left PENDING with no run to update it must not read `checking` forever.
  describe('a pending commit status no run will update (#1459)', () => {
    const stale = (ageMs: number) => ({ name: 'moscow-review', since: new Date(now.getTime() - ageMs).toISOString() })

    it('reads red, naming the status and its age, once it is older than the limit', () => {
      const pendingStatus = stale(STALE_PENDING_STATUS_MS + 1000)
      expect(facts({ checks: 'pending', pendingStatus })).toEqual({ kind: 'red', why: ['stale-status'], staleStatus: pendingStatus })
    })

    it('reads checking while the status is younger than the limit', () => {
      expect(facts({ checks: 'pending', pendingStatus: stale(STALE_PENDING_STATUS_MS - 1000) })).toEqual({ kind: 'checking' })
    })

    it('reads checking when no pending status is known, however long the rollup has been pending', () => {
      expect(facts({ checks: 'pending' })).toEqual({ kind: 'checking' })
    })

    it('ignores a stale status once the rollup is no longer pending', () => {
      expect(facts({ checks: 'success', pendingStatus: stale(STALE_PENDING_STATUS_MS + 1000) }).kind).not.toBe('red')
    })

    it('outranks an UNKNOWN mergeability and sits beside a conflict', () => {
      const pendingStatus = stale(STALE_PENDING_STATUS_MS + 1000)
      expect(facts({ checks: 'pending', mergeable: 'UNKNOWN', pendingStatus }).kind).toBe('red')
      expect(facts({ checks: 'pending', mergeable: 'CONFLICTING', pendingStatus })).toEqual({ kind: 'red', why: ['stale-status', 'conflict'], staleStatus: pendingStatus, base: 'develop' })
    })
  })

  it('red outranks checking', () => {
    expect(facts({ checks: 'failure', mergeable: 'UNKNOWN' }).kind).toBe('red')
  })

  it('an auto PR whose merge was refused for good on this head reads needs-review with the reason (#1146)', () => {
    const p = policy({ risk: 'low', autoMerge: true })
    expect(prFacts(pr(), [], p, now).kind).toBe('auto')
    expect(prFacts(pr(), [], p, now, 'merge refused: branch protection requires a review')).toEqual({
      kind: 'needs-review',
      holds: ['merge refused: branch protection requires a review'],
    })
  })

  // docketship#3490: the hold names the sha and the number of merge attempts the hub spent on it.
  it('a refused merge carries the sha and the tries the hub spent, beside the reason (#3490)', () => {
    const p = policy({ risk: 'low', autoMerge: true })
    const reason = 'merge refused: o/r#10 has checks failing'
    expect(prFacts(pr(), [], p, now, reason, null, { sha: 'abc123', tries: 3 })).toEqual({ kind: 'needs-review', holds: [reason], refusal: { sha: 'abc123', tries: 3 } })
    expect(prFacts(pr(), [], p, now, reason)).toEqual({ kind: 'needs-review', holds: [reason] })
  })

  it('a reviewed head sha stays mergeable after a refused merge, so the Merge button is still offered (#1146)', () => {
    const p = policy({ risk: 'low', autoMerge: true })
    expect(prFacts(pr({ reviewedSha: 'abc123' }), [], p, now, 'merge refused: x')).toEqual({ kind: 'mergeable' })
  })

  it('a reviewed head sha is mergeable and skips every hold', () => {
    const p = policy({ risk: 'high' })
    expect(facts({ reviewedSha: 'abc123', labels: ['needs-review'], checks: 'none' }, p)).toEqual({ kind: 'mergeable' })
  })

  it('a reviewed sha for an older head does not skip holds', () => {
    expect(facts({ reviewedSha: 'old', labels: ['needs-review'] }).kind).toBe('needs-review')
  })

  it('a null reviewed sha never matches a null head sha', () => {
    expect(facts({ reviewedSha: null, headSha: null, labels: ['needs-review'] }).kind).toBe('needs-review')
  })

  it('hold: needs-review label', () => {
    expect(facts({ labels: ['needs-review'] })).toEqual({ kind: 'needs-review', holds: ['needs-review label'] })
  })

  it('hold: hold_paths glob, and a truncated file list', () => {
    const p = policy({ risk: 'low', mergeHold: { hold: [], holdPaths: ['migrations/*', '**/secrets.ts'], labels: [] } })
    expect(facts({ files: ['migrations/001.sql', 'src/x.ts'] }, p)).toEqual({ kind: 'needs-review', holds: ['touches migrations/*'] })
    expect(facts({ files: ['deep/dir/secrets.ts'] }, p)).toEqual({ kind: 'needs-review', holds: ['touches **/secrets.ts'] })
    expect(facts({ files: ['secrets.ts'] }, p)).toEqual({ kind: 'needs-review', holds: ['touches **/secrets.ts'] })
    expect(facts({ files: ['src/ok.ts'], filesTruncated: true }, p)).toEqual({ kind: 'needs-review', holds: ['file list truncated'] })
  })

  it('a truncated file list is harmless without hold_paths', () => {
    expect(facts({ filesTruncated: true }).kind).toBe('mergeable')
  })

  it('hold: a regex over title, body and head ref, case-insensitive', () => {
    const p = policy({ risk: 'low', mergeHold: { hold: ['breaking'], holdPaths: [], labels: [] } })
    expect(facts({ title: 'BREAKING change' }, p)).toEqual({ kind: 'needs-review', holds: ['hold: breaking'] })
    expect(facts({ body: 'this is breaking' }, p).kind).toBe('needs-review')
    expect(facts({ headRef: 'breaking/x' }, p).kind).toBe('needs-review')
    expect(facts({}, p).kind).toBe('mergeable')
  })

  describe('hold regexes skip the hygiene summary and URLs (docketship#1685)', () => {
    const p = policy({ risk: 'low', autoMerge: true, mergeHold: { hold: ['secret', 'migration', 'login'], holdPaths: [], labels: [] } })
    const summary = ['Short note.', '', '== summary', '  pass secrets scan', '  pass image boot without AWS credentials', '  skip migrations (not in diff)', '  FAIL login suite', 'tail text'].join('\n')

    it('a summary block that names secrets, credentials and migrations does not hold the PR', () => {
      expect(facts({ body: summary }, p).kind).toBe('auto')
    })

    // 2026-11-08: prediction's pr-preflight summary has `env-differs ...` lines; the block ended there, and the secrets and migrations lines after it held 14 PRs.
    it('an env-differs line inside the summary block does not end it', () => {
      const withEnv = ['Short note.', '', '```', '== summary', '  pass api-contract', "  env-differs backend fast suite (this venv imports torch, CI's test job installs none)", '  pass secrets scan', '  skip migrations (not in diff)', '```', 'tail text'].join('\n')
      expect(facts({ body: withEnv }, p).kind).toBe('auto')
      expect(facts({ body: `${withEnv}\nTouches the migration runner` }, p)).toEqual({ kind: 'needs-review', holds: ['hold: migration'] })
    })

    it('text after the summary block still matches', () => {
      expect(facts({ body: `${summary}\nTouches the migration runner` }, p)).toEqual({ kind: 'needs-review', holds: ['hold: migration'] })
    })

    it('migration in the title still holds a PR whose body has the summary block', () => {
      expect(facts({ title: 'feat: migration runner', body: summary }, p)).toEqual({ kind: 'needs-review', holds: ['hold: migration'] })
    })

    it('migration in the head ref still holds', () => {
      expect(facts({ headRef: 'story/migration-x', body: summary }, p)).toEqual({ kind: 'needs-review', holds: ['hold: migration'] })
    })

    it('a URL in the body does not match login', () => {
      expect(facts({ body: 'preview https://x.dev/pr/1?autoLogin=true&ref=y here' }, p).kind).toBe('auto')
      expect(facts({ body: '[open](https://x.dev/pr/1?autoLogin=true)' }, p).kind).toBe('auto')
      expect(facts({ body: '<https://x.dev/login>' }, p).kind).toBe('auto')
    })

    it('prose that mentions login outside a URL still holds', () => {
      expect(facts({ body: 'rewrites the login flow, see https://x.dev/a' }, p)).toEqual({ kind: 'needs-review', holds: ['hold: login'] })
    })
  })

  it('hold: a malformed regex fails closed', () => {
    const p = policy({ risk: 'low', mergeHold: { hold: ['('], holdPaths: [], labels: [] } })
    expect(facts({}, p)).toEqual({ kind: 'needs-review', holds: ['invalid hold pattern: ('] })
  })

  it('hold: a closed story carrying a merge_hold.labels label holds the PR (docketship#730)', () => {
    const p = policy({ risk: 'low', autoMerge: true, mergeHold: { hold: [], holdPaths: [], labels: ['risk/security'] } })
    const labeled = issue({ labels: ['risk/security'] })
    expect(facts({}, p, [labeled])).toEqual({ kind: 'needs-review', holds: ['story label risk/security'] })
    expect(facts({}, p, [issue({ labels: ['other'] })]).kind).toBe('auto')
    expect(facts({}, p, [issue()]).kind).toBe('auto')
  })

  it('hold: any one of several closed stories carrying the label holds the PR', () => {
    const p = policy({ risk: 'low', mergeHold: { hold: [], holdPaths: [], labels: ['risk/security', 'risk/data'] } })
    const second = issue({ key: 'story:o/r#2', number: 2, labels: ['risk/data'] })
    expect(facts({}, p, [issue(), second])).toEqual({ kind: 'needs-review', holds: ['story label risk/data'] })
  })

  it('hold: risk other than low', () => {
    expect(facts({}, policy({ risk: 'some' }))).toEqual({ kind: 'needs-review', holds: ['risk some'] })
  })

  // docketship#2349: the promotion hold applies only when the repo sets a promotion branch.
  const promoting = policy({ risk: 'low', autoMerge: false, promotionBranch: 'main' })

  it('hold: develop to the repo promotion branch', () => {
    expect(facts({ headRef: 'develop', baseRef: 'main' }, promoting)).toEqual({ kind: 'needs-review', holds: ['develop -> main'] })
  })

  it('hold: a Pipecraft promote branch into the promotion branch reads as a promotion', () => {
    expect(facts({ headRef: 'pipecraft-promote/develop-to-main-0.63.0', baseRef: 'main' }, promoting)).toEqual({ kind: 'needs-review', holds: ['develop -> main'] })
  })

  it('hold: names the repo promotion branch, whatever it is called', () => {
    expect(facts({ headRef: 'develop', baseRef: 'production' }, policy({ risk: 'low', promotionBranch: 'production' }))).toEqual({ kind: 'needs-review', holds: ['develop -> production'] })
  })

  it('no promotion hold in a repo that sets no promotion branch, even for develop into main', () => {
    expect(DEFAULT_REPO_POLICY.promotionBranch).toBeNull()
    expect(facts({ headRef: 'develop', baseRef: 'main' }, lowRisk).kind).toBe('mergeable')
    expect(facts({ headRef: 'pipecraft-promote/develop-to-main-0.63.0', baseRef: 'main' }, lowRisk).kind).toBe('mergeable')
  })

  it('no promotion hold for a PR into a branch other than the promotion branch', () => {
    expect(facts({ headRef: 'develop', baseRef: 'staging' }, promoting).kind).toBe('mergeable')
  })

  it('no promotion hold: a story branch into main, or a promote branch into develop', () => {
    const p = policy({ risk: 'low', autoMerge: true, promotionBranch: 'main' })
    expect(facts({ headRef: 'story/E1-2-a-story', baseRef: 'main' }, p).kind).toBe('auto')
    expect(facts({ headRef: 'pipecraft-promote/develop-to-main-0.63.0', baseRef: 'develop' }, p).kind).toBe('auto')
  })

  it('hold: no CI', () => {
    expect(facts({ checks: 'none' })).toEqual({ kind: 'needs-review', holds: ['no CI'] })
  })

  it('a PR that closes every open child of an epic merges like any other PR', () => {
    const s1 = issue({ number: 1, epic: 'epic:o/r#100' })
    const s2 = issue({ key: 'story:o/r#2', number: 2, epic: 'epic:o/r#100' })
    expect(facts({}, lowRisk, [s1, s2]).kind).toBe('mergeable')
    expect(mergeVerdictOf(pr({ closes: ['story:o/r#1', 'story:o/r#2'] }), [s1, s2], lowRisk)).toEqual({ allowed: true })
  })

  it('holds list in rule order', () => {
    const p = policy({ risk: 'some', mergeHold: { hold: [], holdPaths: [], labels: [] } })
    expect(facts({ labels: ['needs-review'], checks: 'none' }, p)).toEqual({ kind: 'needs-review', holds: ['needs-review label', 'risk some', 'no CI'] })
  })

  it('auto: auto_merge true opens a window of auto_merge_window from createdAt', () => {
    const created = new Date(now.getTime() - 3_600_000).toISOString()
    const p = policy({ risk: 'low', autoMerge: true })
    const mergesAt = new Date(Date.parse(created) + p.autoMergeWindowMs).toISOString()
    expect(facts({ createdAt: created }, p)).toEqual({ kind: 'auto', mergesAt })
  })

  it('auto: past the window the PR stays auto, so the auto-merge rule can fire and a failed merge keeps the row waiting', () => {
    const p = policy({ risk: 'low', autoMerge: true })
    const created = new Date(now.getTime() - p.autoMergeWindowMs).toISOString()
    const mergesAt = new Date(Date.parse(created) + p.autoMergeWindowMs).toISOString()
    expect(facts({ createdAt: created }, p)).toEqual({ kind: 'auto', mergesAt })
  })

  it('mergeable when auto_merge is false', () => {
    expect(facts({})).toEqual({ kind: 'mergeable' })
  })
})

describe('envFacts', () => {
  const env = (checks: EnvSnapshot['checks']): EnvSnapshot => ({ key: 'env:o/r@develop', repo: 'o/r', branch: 'develop', sha: 'deadbeef00', checks })

  it('env-red only when checks failed', () => {
    expect(envFacts(env('failure'))).toEqual({ kind: 'env-red', branch: 'develop', sha: 'deadbeef00' })
    expect(envFacts(env('success'))).toBeNull()
    expect(envFacts(env('pending'))).toBeNull()
    expect(envFacts(env('none'))).toBeNull()
  })
})

describe('mergeVerdictOf (#818)', () => {
  const hold = (over: Partial<RepoPolicy> = {}) => policy({ risk: 'low', mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] }, ...over })

  it('reads held with the reason holdsOf computes for a PR touching a held path', () => {
    expect(mergeVerdictOf(pr({ files: ['infra/x.ts'] }), [], hold())).toEqual({ allowed: false, holds: ['touches infra/**'] })
  })

  it('reads allowed for a PR that touches no held path in a low-risk repo', () => {
    expect(mergeVerdictOf(pr({ files: ['src/a.ts'] }), [], hold())).toEqual({ allowed: true })
  })

  it('reads the holds of a PR whose checks are still pending or failing', () => {
    expect(mergeVerdictOf(pr({ files: ['infra/x.ts'], checks: 'pending' }), [], hold()).allowed).toBe(false)
    expect(mergeVerdictOf(pr({ files: ['infra/x.ts'], checks: 'failure' }), [], hold()).allowed).toBe(false)
  })

  it('reads held for a repo above low risk', () => {
    expect(mergeVerdictOf(pr(), [], policy({ risk: 'some' }))).toEqual({ allowed: false, holds: ['risk some'] })
  })
})

// docketship#2349: a repo's `afterPr` picks what the loop waits for once a PR is open.
describe('prFacts under afterPr', () => {
  const SHA = 'abc123'
  const reviewBlock = (findings: ReviewBlock['findings'], over: Partial<ReviewBlock> = {}): ReviewBlock => ({ procedure: 'moscow', sha: SHA, findings, ...over })
  const reviewing = policy({ risk: 'low', autoMerge: false, afterPr: 'ai-review' })

  it('defaults to waiting for checks', () => {
    expect(DEFAULT_REPO_POLICY.afterPr).toBe('checks')
    expect(facts({ checks: 'pending' }).kind).toBe('checking')
    expect(facts({ checks: 'failure' }).kind).toBe('red')
    expect(facts({ checks: 'none' })).toEqual({ kind: 'needs-review', holds: ['no CI'] })
  })

  describe('none', () => {
    const none = policy({ risk: 'low', autoMerge: false, afterPr: 'none' })

    it('does not wait for checks that are still running', () => {
      expect(prFacts(pr({ checks: 'pending' }), [], none, now).kind).toBe('mergeable')
    })

    it('does not turn red on failing checks', () => {
      expect(prFacts(pr({ checks: 'failure' }), [], none, now).kind).toBe('mergeable')
    })

    it('does not hold a repo with no CI', () => {
      expect(prFacts(pr({ checks: 'none' }), [], none, now).kind).toBe('mergeable')
    })

    it('still turns red on a conflict and still waits for GitHub to compute mergeability', () => {
      expect(prFacts(pr({ mergeable: 'CONFLICTING' }), [], none, now)).toEqual({ kind: 'red', why: ['conflict'], base: 'develop' })
      expect(prFacts(pr({ mergeable: 'UNKNOWN' }), [], none, now).kind).toBe('checking')
    })

    it('still applies the other holds', () => {
      expect(prFacts(pr({ labels: ['needs-review'] }), [], none, now)).toEqual({ kind: 'needs-review', holds: ['needs-review label'] })
    })
  })

  describe('ai-review', () => {
    it('waits for checks first', () => {
      expect(prFacts(pr({ checks: 'pending' }), [], reviewing, now).kind).toBe('checking')
      expect(prFacts(pr({ checks: 'failure' }), [], reviewing, now).kind).toBe('red')
    })

    it('holds a PR with green checks until a review is recorded', () => {
      expect(prFacts(pr({}), [], reviewing, now)).toEqual({ kind: 'needs-review', holds: ['ai review pending'] })
    })

    it('holds a PR whose recorded review read an older head sha', () => {
      expect(prFacts(pr({ review: reviewBlock([], { sha: 'old000' }) }), [], reviewing, now)).toEqual({ kind: 'needs-review', holds: ['ai review pending'] })
    })

    it('holds a PR on the required findings that still have no disposition, and says how many', () => {
      const review = reviewBlock([{ id: 'f1', level: 'M', title: 'a' }, { id: 'f2', level: 'S', title: 'b' }, { id: 'f3', level: 'C', title: 'c' }])
      expect(prFacts(pr({ review }), [], reviewing, now)).toEqual({ kind: 'needs-review', holds: ['ai review: 2 findings open (M, S)'] })
    })

    it('releases a PR whose required findings all have dispositions and ignores the rest', () => {
      const review = reviewBlock([
        { id: 'f1', level: 'M', title: 'a', disposition: { kind: 'fixed' } },
        { id: 'f2', level: 'S', title: 'b', disposition: { kind: 'issue', ref: '#4' } },
        { id: 'f3', level: 'C', title: 'c' },
      ])
      expect(prFacts(pr({ review }), [], reviewing, now).kind).toBe('mergeable')
    })

    it('reads the standard the repo sets: an adversarial review requiring critical and high findings', () => {
      const p = policy({ risk: 'low', autoMerge: false, afterPr: 'ai-review', reviewStandard: { procedure: 'adversarial', required: ['critical', 'high'] } })
      const review = reviewBlock([{ id: 'f1', level: 'low', title: 'a' }, { id: 'f2', level: 'high', title: 'b' }], { procedure: 'adversarial' })
      expect(prFacts(pr({ review }), [], p, now)).toEqual({ kind: 'needs-review', holds: ['ai review: 1 finding open (critical, high)'] })
    })

    it('keeps the other holds beside the review hold', () => {
      expect(prFacts(pr({ labels: ['needs-review'] }), [], reviewing, now)).toEqual({ kind: 'needs-review', holds: ['needs-review label', 'ai review pending'] })
    })

    it('does not hold a PR James marked reviewed at its head, as before', () => {
      expect(prFacts(pr({ reviewedSha: SHA }), [], reviewing, now).kind).toBe('mergeable')
    })

    it('reads the same hold in the merge verdict', () => {
      expect(mergeVerdictOf(pr({}), [], reviewing)).toEqual({ allowed: false, holds: ['ai review pending'] })
    })
  })

  describe('a repo with no Pipecraft config and no MoSCoW status', () => {
    it('takes a story PR into develop and into main to mergeable with the default policy', () => {
      const plain = policy({ risk: 'low', autoMerge: false })
      expect(prFacts(pr({ baseRef: 'main', headRef: 'story/x' }), [], plain, now).kind).toBe('mergeable')
      expect(prFacts(pr({ baseRef: 'main', headRef: 'develop' }), [], plain, now).kind).toBe('mergeable')
    })
  })
})

// docketship#426: a draft PR names its author and the days since its last push; a draft someone other than the owner or the App opened, idle over 7 days, asks the owner.
describe('prFacts, a draft PR names its author and age (#426)', () => {
  const draft = (over: Partial<PrSnapshot> = {}, p: RepoPolicy = lowRisk) => prFacts(pr({ isDraft: true, ...over }), [], p, now)
  const gate = (reviewers: string[]) => ({ id: 'gate', stage: 'pr' as const, paths: [], labels: [], reviewers, clearedBy: 'approval' as const, nudgeAfterMs: null, blocksStart: false, blocksMerge: false })
  let previous: Owner
  beforeAll(() => { previous = setOwner({ login: 'the-owner', name: 'The Owner' }) })
  afterAll(() => { setOwner(previous) })

  it('names a reviewer author and the whole days since the last push, and flags it once the push is 7 days old', () => {
    expect(draft({ author: 'reviewer-a', lastPushAt: daysAgo(30) })).toEqual({ kind: 'draft', by: 'reviewer-a', days: 30, stale: true })
    expect(draft({ author: 'reviewer-a', lastPushAt: daysAgo(3) })).toEqual({ kind: 'draft', by: 'reviewer-a', days: 3 })
    expect(draft({ author: 'reviewer-a', lastPushAt: new Date(now.getTime() - 7 * 86_400_000 + 3_600_000).toISOString() })).toEqual({ kind: 'draft', by: 'reviewer-a', days: 6 })
    expect(draft({ author: 'reviewer-a', lastPushAt: daysAgo(7) })).toEqual({ kind: 'draft', by: 'reviewer-a', days: 7, stale: true })
  })

  it('reads a login in an approvals gate as an author to ask about, and any other non-owner login too', () => {
    const gated = policy({ risk: 'low', approvals: [gate(['gate-reviewer'])] })
    expect(draft({ author: 'gate-reviewer', lastPushAt: daysAgo(9) }, gated)).toMatchObject({ stale: true })
    expect(draft({ author: 'someone-else', lastPushAt: daysAgo(9) }, gated)).toMatchObject({ stale: true })
  })

  it('names the owner or the App as the author and never flags the draft', () => {
    expect(draft({ author: 'The-Owner', lastPushAt: daysAgo(30) })).toEqual({ kind: 'draft', by: 'The-Owner', days: 30 })
    expect(draft({ author: 'docketship[bot]', authorIsBot: true, lastPushAt: daysAgo(30) })).toEqual({ kind: 'draft', by: 'docketship[bot]', days: 30 })
  })

  it('names no days and never flags a draft whose read carried no push time, and names no author when none was read', () => {
    expect(draft({ author: 'reviewer-a', createdAt: daysAgo(12) })).toEqual({ kind: 'draft', by: 'reviewer-a' })
    expect(draft({ createdAt: daysAgo(2), lastPushAt: daysAgo(2) })).toEqual({ kind: 'draft', days: 2 })
    expect(draft({ author: null, lastPushAt: daysAgo(2) })).toEqual({ kind: 'draft', days: 2 })
  })
})
