// docketship#212: one fixture per Needs-you card shape. Each shape is a row state plus the context the hub hands `present()`, so the card under test is the card the hub builds.
// Names are synthetic (acme/widgets, Alex Rivera); the owner wait uses OWNER_WAIT, never a literal login.
import { withApprovedCards, type ApprovedCard } from '../../../src/core/approved-cards.js'
import type { Brief } from '../../../src/core/brief.js'
import type { CardTextRow } from '../../../src/core/card-plain-text.js'
import type { DecisionContext, PrDecisionInput } from '../../../src/core/decision.js'
import {
  DEFAULT_REPO_POLICY, OWNER_WAIT,
  type Ending, type Facts, type LaunchFailure, type PresentAnnotations, type Presentation, type RowState, type SubjectKind, type Wait,
} from '../../../src/core/model.js'
import { moveToNeedsYou, present, type PresentSubject } from '../../../src/core/present.js'

export const OWNER_NAME = 'Alex Rivera'
const REPO = 'acme/widgets'
const SHA = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d'
const FULL_SHA = '2f30ff143a79cc1d0d579f3e50a05e210a0d5194'
const THREAD_URL = 'https://t3.example-host/threads/dk.abc.1'
const quiet: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
const thread = { threadId: 'dk.abc.1' }

export interface CardShape {
  slug: string
  kind?: SubjectKind
  title?: string
  state: RowState
  annotations?: Partial<PresentAnnotations>
  subject?: Omit<PresentSubject, 'kind'>
  context?: DecisionContext
  /** `moveToNeedsYou`: the row sits outside needs-you in `present()`; the caller that moves it gives it this need. */
  move?: NonNullable<Presentation['need']>
  /** A last edit to the presentation, for a card the hub builds after `present()` (an approved card, a lesson). */
  after?: (rows: CardTextRow[]) => CardTextRow[]
  /** The thread the card's row has; false for a row with none. Default: true for a busy row. */
  hasThread?: boolean
}

const idle = (facts: Facts): RowState => ({ kind: 'idle', facts, t3: 'ok' })
const busy = (work: Extract<RowState, { kind: 'busy' }>['work'], facts: Facts = { kind: 'ready' }): RowState => ({ kind: 'busy', work, facts })
const ended = (ending: Ending, facts: Facts = { kind: 'ready' }): RowState => busy({ kind: 'ended', thread, ending, draining: false }, facts)
const asking = (question: string, facts: Facts = { kind: 'ready' }): RowState => busy({ kind: 'asking', thread, question }, facts)
const ownerWait = (text: string, extra: { recommendation?: string; claudeLine?: true; steps?: { commands: string[]; paths: string[]; links: string[] } } = {}): Ending => ({ kind: 'waiting-on', pr: null, text, wait: { kind: OWNER_WAIT } as Wait, ...extra })
const needsOwner = (need: Extract<Facts, { kind: 'needs-owner' }>['need'], detail: string, extra: Partial<Extract<Facts, { kind: 'needs-owner' }>> = {}): Facts => ({ kind: 'needs-owner', need, detail, ...extra })

const prInput = (over: Partial<PrDecisionInput> = {}): PrDecisionInput => ({
  number: 412, base: 'develop', headSha: SHA, checks: 'success', files: ['infra/deploy.yml', 'src/retry.ts'], filesTruncated: false, holdPaths: ['infra/**'], createdAt: '2026-12-01T09:00:00.000Z', closes: ['acme/widgets#88'],
  fileStats: [{ path: 'infra/deploy.yml', additions: 12, deletions: 3 }, { path: 'src/retry.ts', additions: 40, deletions: 9 }],
  checkCounts: { passing: 6, failing: 0, pending: 0, failingNames: [] },
  ...over,
})
const pr = (over: Partial<PrDecisionInput> = {}): DecisionContext => ({ pr: prInput(over), title: 'Retry failed webhooks with backoff' })
const brief = (parts: Partial<Brief['parts']>, over: Partial<Brief> = {}): Brief => ({ head: null, parts: { what: '', why: '', evidence: '', recommendation: '', options: '', ...parts }, ...over })

const runQuestions = (run: string, other: string, otherOutcome: string): NonNullable<Brief['questions']> => [{
  question: 'What should happen next?', header: 'Next step', multiSelect: false,
  options: [{ label: run, description: 'Alex Rivera does the step; the thread carries on from its result.' }, { label: other, description: otherOutcome }],
}]

const doneWhen = [
  { tag: 'test', text: 'a failed webhook is retried three times with backoff', kind: 'build' as const },
  { tag: 'cmd', text: 'pnpm test passes on the branch', kind: 'build' as const },
  { tag: 'owner', text: 'Alex Rivera confirms the retry limit with the customer', kind: 'owner' as const },
]

const parkedLettered = 'Which retry limit should the webhook sender use? Three retries drop events during the ten-minute provider outages. Options: (a) keep three retries; (b) raise the limit to five with backoff. Claude’s default: (b), because outages last up to ten minutes.'
const parkedFork = [
  'production data.',
  '',
  "The second Done-when item needs a read-only query on the production database. The story's `## Won't` reserves production queries for Alex Rivera. Claude's default: Alex runs it after the PR merges, because the fix tolerates the value on read. Starting query (read-only):",
  '',
  '```sql',
  'SELECT count(*) AS orphaned FROM webhooks WHERE account_id IS NULL;',
  '```',
  '',
  'Question for Alex: run this (or a fuller count) after the merge, or drop the owner item now?',
].join('\n')

const approvedCard = (over: Partial<ApprovedCard>): ApprovedCard => ({
  group: 'merge', tone: 'ask', head: 'MERGE HOLD · PR #412', meta: 'widgets · asked 12-01',
  question: 'Does the deploy workflow change in PR #412 look right to you?',
  why: 'PR #412 edits infra/deploy.yml, which is on the merge-hold list.',
  chips: [{ text: 'infra/deploy.yml', kind: '' }, { text: 'CI green', kind: 'ok' }],
  steps: ['Open the diff of infra/deploy.yml.', 'Check the new retry interval is 30 seconds.'],
  recommendation: 'Merge it. The workflow change is limited to the retry interval.',
  options: ['Merge', 'Close PR'],
  refs: [{ repo: 'widgets', number: 412, pr: true }],
  ...over,
})
const withCard = (over: Partial<ApprovedCard>) => (rows: CardTextRow[]): CardTextRow[] => withApprovedCards(rows, [approvedCard({ refs: [{ repo: 'widgets', number: rows[0]!.number, pr: rows[0]!.kind === 'pr' }], ...over })])

const lessonRows = (stale: boolean) => (rows: CardTextRow[]): CardTextRow[] => rows.map((row) => ({
  ...row,
  key: 'lesson:acme/widgets#retry-backoff' as CardTextRow['key'],
  kind: 'story' as const,
  presentation: {
    ...row.presentation,
    label: 'Promote to a rule?',
    actions: [{ op: 'promote' }, { op: 'retire-lesson' }, { op: 'open-lesson', href: 'https://github.com/acme/widgets/blob/develop/lessons/retry-backoff.md' }],
    decision: {
      question: 'Promote the lesson “retry-backoff” to a rule?',
      why: 'Eleven threads carried it, ten finished the story it fits, and none ran worse for it.',
      options: [
        { op: 'promote', label: 'Promote', outcome: 'open a pull request that adds the rule file' },
        { op: 'retire-lesson', label: 'Retire', outcome: 'stop carrying this lesson in briefs' },
      ],
      pick: 'promote',
      recommendation: 'Promote. Ten of eleven threads that carried it finished their story.',
      lesson: {
        id: 'retry-backoff', repo: REPO, paths: ['src/webhooks/**'], helped: 10, harmed: 0, stories: 11,
        text: 'Retry a failed webhook with exponential backoff and stop after five attempts.', rulePath: '.docketship/rules/retry-backoff.md', firstSeen: { on: '2026-11-02', from: 'thread dk.abc.4' },
        ...(stale ? { stalePr: { repo: REPO, number: 431, url: 'https://github.com/acme/widgets/pull/431' } } : {}),
      },
    },
  },
}) as CardTextRow)

const failed = (why: LaunchFailure, extra: { step?: string } = {}): RowState => busy({ kind: 'failed', launch: { threadId: 'dk.abc.1', kind: 'start' }, why, at: '2026-12-01T09:00:00.000Z', ...extra })

const attempt = (index: number) => ({ index, threadId: `dk.abc.a${index}`, branch: `story/88-retry-a${index}`, model: `model-${index}`, launchFailed: false, settledAt: '2026-11-25T00:00:00.000Z' })
const attemptEnded = (index: number) => ({ kind: 'ended' as const, thread: { threadId: `dk.abc.a${index}` }, ending: { kind: 'claims-done' as const }, draining: false })
const attemptPr = (n: number) => ({ ref: `${REPO}#${n}`, state: 'open' as const, checks: 'success' as const })
const attemptGroup = () => ({
  record: { startedAt: '2026-11-25T00:00:00.000Z', attempts: [attempt(1), attempt(2), attempt(3)], decision: null },
  works: new Map([1, 2, 3].map((i) => [`dk.abc.a${i}`, attemptEnded(i)] as const)),
  prs: new Map([1, 2, 3].map((i) => [`dk.abc.a${i}`, attemptPr(410 + i)] as const)),
  now: '2026-11-25T12:00:00.000Z',
}) as unknown as NonNullable<PresentSubject['attemptGroup']>

export const SHAPES: CardShape[] = [
  // --- Busy, a live question ---
  { slug: 'asking-over-red-pr', kind: 'pr', state: asking('Should the retry cap stay at three, or rise to five?', { kind: 'red', why: ['checks'] }), context: pr() },
  { slug: 'asking-over-held-pr', kind: 'pr', state: asking('Merge the PR now, or wait for the docs PR?', { kind: 'needs-review', holds: ['touches infra/**'] }), context: pr() },
  { slug: 'asking-over-parked-story', state: asking('Should Claude save the draft to a local file?', needsOwner('answer', 'Done-when widening.')) },
  // --- Busy, the thread ended ---
  { slug: 'ended-claims-done', state: ended({ kind: 'claims-done' }) },
  { slug: 'ended-question-free-prose', state: ended({ kind: 'question', text: 'Should the retry limit be configurable per account, or one value for every account?' }) },
  { slug: 'ended-question-lettered', state: ended({ kind: 'question', text: parkedLettered, parked: true }, needsOwner('answer', parkedLettered)) },
  { slug: 'ended-question-production-data', state: ended({ kind: 'question', text: parkedFork, parked: true }, needsOwner('answer', parkedFork)), context: { title: 'fix(api): backfill orphaned webhooks', progress: { doneWhen: [], prs: [{ number: 412, state: 'open' }] } } },
  { slug: 'ended-question-cancelled', state: ended({ kind: 'question-cancelled', text: 'Keep the old column?' }) },
  { slug: 'waiting-on-plain-question', state: ended(ownerWait('Can the webhook sender drop events older than a day?', { recommendation: 'Yes, drop them. Events older than a day are replayed from the audit log.' })) },
  { slug: 'waiting-on-imperative-task', state: ended(ownerWait('Run doctor on the hub machine and one other (Claude can reach only the local host)')) },
  { slug: 'waiting-on-secret-question', state: ended(ownerWait('Can you paste the staging API token into this thread?')) },
  { slug: 'waiting-on-budget-grant', state: ended(ownerWait('Grant this story a new budget window. Its hour budget ran out (165.7 of 72 hours).')) },
  { slug: 'waiting-on-verified-epic', kind: 'epic', state: ended(ownerWait('Epic verification passed: every Done-when item holds except the owner items.')), context: { epic: true, ownerItems: ['Alex Rivera confirms the retry limit with the customer'] } },
  { slug: 'waiting-on-pr-merge-hold-ask', kind: 'pr', state: ended(ownerWait('merge hold touches infra/**'), { kind: 'needs-review', holds: ['touches infra/**'] }), context: pr() },
  { slug: 'waiting-on-held-pr-other-ask', kind: 'pr', state: ended(ownerWait('Is the retry interval of 30 seconds safe for the provider?'), { kind: 'needs-review', holds: ['touches infra/**'] }), context: pr() },
  { slug: 'waiting-on-red-pr-merge-ask', kind: 'pr', state: ended(ownerWait('Merge this PR?'), { kind: 'red', why: ['checks'], failing: [{ name: 'unit', line: 'retry.test.ts failed' }] }), annotations: { nudgeCapSpent: 2 }, context: pr({ checks: 'failure' }) },
  { slug: 'waiting-on-red-conflict-nudge-cap', kind: 'pr', state: ended(ownerWait('Merge this PR?'), { kind: 'red', why: ['conflict'], base: 'develop' }), annotations: { nudgeCapSpent: 3 }, context: pr() },
  { slug: 'ended-missing', state: ended({ kind: 'missing' }) },
  { slug: 'ended-worktree-missing', state: ended({ kind: 'worktree-missing', path: '/work/widgets/88', branch: 'story/88-retry', checkedOutAt: null }) },
  { slug: 'ended-errored', state: ended({ kind: 'errored', status: 'failed', error: 'the provider returned 500 twice' }) },
  // --- Busy, a failed or stalled start ---
  { slug: 'failed-not-listed', state: failed('not-listed'), hasThread: false },
  { slug: 'failed-internal-step', state: failed('internal', { step: 'worktree-add' }), hasThread: false },
  { slug: 'failed-held-relaunch', kind: 'pr', state: failed('t3-rejected'), hasThread: false, context: { ...pr(), heldRelaunch: 'touches infra/**', fixNote: 'merge hold touches infra/**' } },
  { slug: 'stalled-no-first-reply', state: busy({ kind: 'stalled', thread, why: 'no-first-reply', since: '2026-12-01T09:00:00.000Z' }) },
  { slug: 'stalled-quiet', state: busy({ kind: 'stalled', thread, why: 'quiet', since: '2026-12-01T09:00:00.000Z' }) },
  // --- Idle stories and epics ---
  { slug: 'story-approve-spec', state: idle(needsOwner('approve', 'Approve?', { story: { outcome: 'A failed webhook is retried with backoff.', doneWhen } })) },
  { slug: 'story-approve-owner-inputs', state: idle(needsOwner('approve', 'Approve?', { inputs: [{ text: 'STAGING_TOKEN: the token the sender uses against the staging provider', answered: false }, { text: 'Retry limit: how many retries the customer accepts', answered: false, command: 'curl -s https://staging.example-host/limits | jq .retries' }] })) },
  { slug: 'epic-activate-proposed', kind: 'epic', state: idle(needsOwner('activate', 'Activate?')), move: 'approve', context: { epic: true } },
  { slug: 'story-answer-no-question', state: idle(needsOwner('answer', 'needs-decision label')) },
  { slug: 'story-answer-approval', state: idle(needsOwner('answer', 'spec approval')) },
  { slug: 'story-answer-budget-park', state: idle(needsOwner('answer', 'spend. docketship stopped spending on this story: its hour budget ran out (165.7 of 72 hours)')) },
  {
    slug: 'story-answer-looks-done',
    state: idle(needsOwner('answer', `Story #88 looks done: its PR merged and a dry run at commit ${FULL_SHA} passed. Close it? Options: (a) Close the story as done by the merged PR; (b) Leave it open.`)), hasThread: true,
  },
  { slug: 'story-answer-bare-class-tag', state: idle(needsOwner('answer', 'secret')) },
  { slug: 'story-answer-parked-twice', state: idle(needsOwner('answer', 'Should the retry limit be configurable per account?')), context: { parkedAnswered: true } },
  { slug: 'story-review', state: idle(needsOwner('review', 'the thread changed the retry interval')) },
  { slug: 'story-define', state: idle(needsOwner('define', 'no Done-when')), move: 'review' },
  { slug: 'story-repro', state: idle(needsOwner('repro', 'defect with no failing test')), move: 'review' },
  { slug: 'epic-verify-all-stories-closed', kind: 'epic', state: idle(needsOwner('verify', '3 stories closed: #88, #89, #90')), context: { epic: true } },
  { slug: 'story-done-claimed-unticked', state: idle(needsOwner('done-claimed', 'done')), context: { doneClaim: { hold: 'the story has an owner Done-when line', doneWhen: [{ tag: 'test', text: 'a failed webhook is retried three times', kind: 'build', unticked: true }, { tag: 'owner', text: 'Alex Rivera confirms the retry limit', kind: 'owner', unticked: true }] } } },
  { slug: 'story-stopped-active', state: idle(needsOwner('stopped', 'active, no thread')) },
  { slug: 'story-verify-failed', state: idle(needsOwner('verify-failed', 'verify failed: pnpm test\nretry.test.ts: expected 3 retries, saw 2', { verify: { why: 'failed', tail: 'retry.test.ts: expected 3 retries, saw 2', cmd: 'pnpm test' } })) },
  { slug: 'story-closed-with-owner-items', state: idle({ kind: 'closed', how: 'done', reviewItems: [{ text: 'Alex Rivera confirms the retry limit with the customer\n-', referencePath: null }] }) },
  // --- Idle PRs, env rows, groups and overlays ---
  { slug: 'pr-closing-closed', kind: 'pr', state: idle({ kind: 'closing-closed', closed: [{ ref: 'acme/widgets#88', reason: 'COMPLETED', at: '2026-12-02T10:00:00.000Z' }] }), context: pr() },
  { slug: 'pr-red-fix-note-stale-checker', kind: 'pr', state: idle({ kind: 'red', why: ['checks'], failing: [{ name: 'lint', line: 'workflow file not found' }] }), context: { ...pr({ checks: 'failure' }), fixNote: 'Fix is waiting on a Fix thread slot.', staleChecker: { check: 'lint', changedAt: '2026-12-02T08:00:00.000Z' } } },
  { slug: 'pr-needs-review-held', kind: 'pr', state: idle({ kind: 'needs-review', holds: ['touches infra/[!t]*'] }), context: pr({ holdPaths: ['infra/[!t]*'] }) },
  { slug: 'pr-mergeable', kind: 'pr', state: idle({ kind: 'mergeable' }), context: pr() },
  { slug: 'pr-verify-failed', kind: 'pr', state: idle(needsOwner('verify-failed', 'verify failed: pnpm test', { verify: { why: 'failed', tail: '', cmd: 'pnpm test' } })), context: pr() },
  { slug: 'pr-verify-unrun', kind: 'pr', state: idle({ kind: 'auto', mergesAt: '2026-12-02T09:00:00.000Z', verifyNotRun: true, verifyUnreleased: true }), context: pr() },
  { slug: 'env-red-branch-head', kind: 'env', state: idle({ kind: 'env-red', branch: 'develop', sha: SHA }) },
  { slug: 'story-comparing-attempts', state: idle({ kind: 'ready' }), subject: { attemptGroup: attemptGroup() } },
  {
    slug: 'story-deploy-wait-run-step',
    state: ended(ownerWait('Run the deploy step after the merge.')),
    context: {
      run: { step: { when: { kind: 'now', sha: SHA }, where: { machine: 'example-host', repo: REPO, ref: SHA.slice(0, 7), dir: '.' }, command: 'pnpm deploy --env staging', changes: 'the staging webhook sender' }, prState: 'merged' },
      title: 'Retry failed webhooks with backoff',
    },
  },
  { slug: 'lesson-promote', state: idle({ kind: 'ready' }), move: 'review', after: lessonRows(false) },
  { slug: 'lesson-promote-stale-rule-pr', state: idle({ kind: 'ready' }), move: 'review', after: lessonRows(true) },
  { slug: 'approved-card-live', kind: 'pr', state: ended(ownerWait('merge hold touches infra/**'), { kind: 'needs-review', holds: ['touches infra/**'] }), context: pr(), after: withCard({}) },
  { slug: 'approved-card-stale-keeps-live-card', state: idle(needsOwner('review', 'the thread changed the retry interval')), after: withCard({ question: 'Do: restart the hub' }) },
  // --- Briefs on a live card ---
  {
    slug: 'ended-question-with-brief',
    state: ended({ kind: 'question', text: 'Should the retry limit be configurable per account, or one value for every account?' }),
    context: {
      brief: brief({
        what: 'Choose how the retry limit is set. A per-account value needs a settings column.',
        why: 'The choice changes the schema, which only Alex Rivera approves.',
        evidence: 'Two customers asked for a higher limit in November.',
        recommendation: 'One value for every account. It needs no schema change and covers both customers.',
        options: '(a) One value for every account; (b) a value per account.',
      }, {
        questions: [{
          question: 'How should the retry limit be set?', header: 'Retry limit', multiSelect: false,
          options: [{ label: 'One value for every account (Recommended)', description: 'No schema change; both customers are covered.' }, { label: 'A value per account', description: 'Adds a settings column and a migration.' }],
        }],
      }),
    },
  },
  {
    slug: 'story-answer-run-block',
    state: ended({ kind: 'question', text: 'Run the staging backfill and tell the thread what it printed?' }),
    context: {
      brief: brief({
        what: 'Run the staging backfill and tell the thread what it printed.',
        why: 'Only Alex Rivera can reach the staging network.',
        evidence: 'The thread has no staging credentials.',
        recommendation: 'Run it now. It is read-only.',
        options: '',
      }, { questions: runQuestions('Run it now (Recommended)', 'Skip the backfill', 'The thread carries on without the row count.'), ownerRun: { commands: ['pnpm backfill --env staging --dry-run'], where: 'example-host, in acme/widgets', when: 'now', changes: 'read-only', pasteBack: 'the printed row count' } }),
    },
  },
  {
    slug: 'story-answer-steps-block',
    state: ended({ kind: 'question', text: 'Create the staging provider account in the provider dashboard?' }),
    context: {
      brief: brief({
        what: 'Create the staging provider account in the provider dashboard.',
        why: 'The dashboard takes a browser sign-in only Alex Rivera has.',
        evidence: 'The thread cannot sign in.',
        recommendation: 'Do it now. It takes two minutes.',
        options: '',
      }, { questions: runQuestions('Do it now (Recommended)', 'Leave the account for later', 'The story waits for the account.'), ownerRun: { commands: [], steps: ['Sign in to the provider dashboard.', 'Create an account named acme-widgets-staging.'], where: 'the provider dashboard', when: 'now', changes: 'adds one staging account', pasteBack: 'the account id' } }),
    },
  },
  {
    slug: 'waiting-on-last-message-steps',
    state: ended(ownerWait('Check the staging dashboard after the deploy.', { steps: { commands: ['pnpm deploy --env staging'], paths: ['/work/widgets/deploy.md'], links: ['https://staging.example-host/dashboard'] } })),
  },
  {
    slug: 'story-answer-run-after-merge',
    state: ended({ kind: 'question', text: 'Run the production count after PR 77 merges?' }),
    context: {
      afterMerge: { open: [], merged: [77], closed: [] },
      brief: brief({
        what: 'Count the rows the migration left in the production events table.',
        why: 'Only Alex Rivera can reach the production database.',
        evidence: 'The thread has no production credentials.',
        recommendation: 'Run it now. It is read-only.',
        options: '',
      }, { questions: runQuestions('Run it now (Recommended)', 'Skip the count', 'The thread carries on without the row count.'), ownerRun: { commands: ['select count(*) from events'], where: 'the production database', when: 'after #77 merges', changes: 'read-only', pasteBack: 'the count' } }),
    },
  },
  {
    slug: 'story-answer-run-after-merge-closed',
    state: ended({ kind: 'question', text: 'Run the production count after PR 77 merges?' }),
    context: {
      afterMerge: { open: [], merged: [], closed: [77] },
      brief: brief({
        what: 'Count the rows the migration left in the production events table.',
        why: 'Only Alex Rivera can reach the production database.',
        evidence: 'The thread has no production credentials.',
        recommendation: 'Skip it. PR 77 closed without merging.',
        options: '',
      }, { questions: runQuestions('Skip the count (Recommended)', 'Run it anyway', 'The count reads the old table.'), ownerRun: { commands: ['select count(*) from events'], where: 'the production database', when: 'after #77 merges', changes: 'read-only', pasteBack: 'the count' } }),
    },
  },
  {
    slug: 'waiting-on-last-message-repo-files',
    state: ended(ownerWait('Check the tutorial after the deploy.', { steps: { commands: [], paths: ['docs/tutorial.md', '/work/widgets/deploy.md'], links: [] } })),
  },
  {
    // reqts/needs-card-visual-audit.md V6: a run with a recommendation and no question beside it carries the CLAUDE'S PICK tag.
    slug: 'story-answer-run-no-question',
    state: ended({ kind: 'question', text: 'Run the staging row count and tell the thread what it printed?' }),
    context: {
      brief: brief({
        what: 'Run the staging row count and tell the thread what it printed.',
        why: 'Only Alex Rivera can reach the staging network.',
        evidence: 'The thread has no staging credentials.',
        recommendation: 'Run it now. It is read-only.',
        options: '',
      }, { ownerRun: { commands: ['cd ~/work/widgets', 'pnpm count --env staging'], where: 'example-host, in acme/widgets', when: 'now', changes: 'read-only', pasteBack: 'the printed row count' } }),
    },
  },  {
    // A card prints each fact once: After this that restates the first option's outcome, and a title that What it changes restates, draw nothing.
    slug: 'pr-insight-repeats-option-and-title',
    kind: 'pr',
    title: 'fix(hooks): retry failed webhooks with exponential backoff and jitter',
    state: idle({ kind: 'mergeable' }),
    context: pr(),
    after: (rows) => rows.map((row) => {
      const d = row.presentation.decision!
      const first = d.options[0]!
      return { ...row, presentation: { ...row.presentation, decision: { ...d, changes: 'Failed webhooks now retry with exponential backoff and jitter, up to five times.', after: `After ${first.label}: ${first.outcome}.` } } }
    }),
  },
]

/** The row of a shape: `present()` over its state, then the shape's own overlay. */
export function buildRow(shape: CardShape, index: number): CardTextRow {
  const kind = shape.kind ?? 'story'
  const number = 100 + index
  const title = shape.title ?? (kind === 'pr' ? 'Retry failed webhooks with backoff' : kind === 'env' ? 'develop' : 'Retry failed webhooks with backoff')
  const annotations = { ...quiet, ...shape.annotations }
  const subject: PresentSubject = { kind, number, url: `https://github.com/${REPO}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`, ...(kind === 'pr' ? { closesIssue: true } : kind === 'story' ? { epic: true } : {}), decision: { title, ...shape.context }, ...shape.subject }
  const first = present(shape.state, annotations, DEFAULT_REPO_POLICY, subject)
  const presentation = shape.move === undefined ? first : moveToNeedsYou(shape.state, first, shape.move, subject.decision ?? {})
  const hasThread = shape.hasThread ?? shape.state.kind === 'busy'
  const key = kind === 'env' ? `env:${REPO}@develop` : `${kind}:${REPO}#${number}`
  const row = { key, kind, repo: REPO, number, title, url: kind === 'env' ? '' : subject.url ?? '', threadUrl: hasThread ? THREAD_URL : null, state: shape.state, presentation } as CardTextRow
  return shape.after === undefined ? row : shape.after([row])[0]!
}
