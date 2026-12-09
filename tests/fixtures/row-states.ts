// Every RowState variant the core can present (reqts/row-lifecycle.md §3.3, §4). Shared by the core table test and the page's
// rendered-buttons test (story #315), so both walk the same states.
import type { BusyWork, Ending, Facts, LaunchFailure, PrRef, SubjectKind } from '../../src/core/model.js'

const thread = { threadId: 'dk.abc.1' }
const launch = { threadId: 'dk.abc.1', kind: 'start' as const }
const pr: PrRef = { repo: 'o/r', number: 7, url: 'https://github.com/o/r/pull/7' }
const ended = (ending: Ending, draining = false): BusyWork => ({ kind: 'ended', thread, ending, draining })

const reviewItem = { text: 'a', referencePath: null }
export function idleCases(): Array<{ name: string; facts: Facts; subject: SubjectKind }> {
  const nj = (need: 'approve' | 'activate' | 'answer' | 'review' | 'define' | 'repro' | 'verify' | 'stopped'): Facts => ({ kind: 'needs-owner', need, detail: `detail-${need}` })
  return [
    { name: 'story closed done', facts: { kind: 'closed', how: 'done', reviewItems: [] }, subject: 'story' },
    { name: 'story closed dropped', facts: { kind: 'closed', how: 'dropped', reviewItems: [] }, subject: 'story' },
    { name: 'story closed with items', facts: { kind: 'closed', how: 'done', reviewItems: [reviewItem] }, subject: 'story' },
    { name: 'epic closed', facts: { kind: 'closed', how: 'done', reviewItems: [] }, subject: 'epic' },
    { name: 'deferred', facts: { kind: 'deferred', until: '2026-10-12' }, subject: 'story' },
    { name: 'held on-hold-label', facts: { kind: 'held', why: { code: 'on-hold-label' } }, subject: 'story' },
    { name: 'held marker', facts: { kind: 'held', why: { code: 'marker', text: 'why' } }, subject: 'story' },
    { name: 'held marker, empty text', facts: { kind: 'held', why: { code: 'marker', text: '' } }, subject: 'story' },
    { name: 'held external', facts: { kind: 'held', why: { code: 'external', text: 'MechE sign-off' } }, subject: 'story' },
    { name: 'held external with PR', facts: { kind: 'held', why: { code: 'external', text: 'MechE sign-off', prs: [pr] } }, subject: 'story' },
    { name: 'held data', facts: { kind: 'held', why: { code: 'data', finding: { code: 'no-epic', text: 'no epic' } } }, subject: 'story' },
    { name: 'blocked', facts: { kind: 'blocked', refs: ['o/r#1'] }, subject: 'story' },
    { name: 'in-review', facts: { kind: 'in-review', prs: [pr] }, subject: 'story' },
    { name: 'needs-owner approve', facts: nj('approve'), subject: 'story' },
    { name: 'needs-owner activate', facts: nj('activate'), subject: 'epic' },
    { name: 'needs-owner answer', facts: nj('answer'), subject: 'story' },
    { name: 'needs-owner review', facts: nj('review'), subject: 'story' },
    { name: 'needs-owner define', facts: nj('define'), subject: 'story' },
    { name: 'needs-owner repro', facts: nj('repro'), subject: 'story' },
    { name: 'needs-owner verify', facts: nj('verify'), subject: 'epic' },
    { name: 'needs-owner stopped', facts: nj('stopped'), subject: 'story' },
    { name: 'story ready', facts: { kind: 'ready' }, subject: 'story' },
    { name: 'epic ready', facts: { kind: 'ready' }, subject: 'epic' },
    { name: 'pr closed merged', facts: { kind: 'closed', how: 'merged' }, subject: 'pr' },
    { name: 'pr closed closed', facts: { kind: 'closed', how: 'closed' }, subject: 'pr' },
    { name: 'pr draft', facts: { kind: 'draft' }, subject: 'pr' },
    { name: 'pr red', facts: { kind: 'red', why: ['checks', 'conflict', 'changes-requested'] }, subject: 'pr' },
    { name: 'pr checking', facts: { kind: 'checking' }, subject: 'pr' },
    { name: 'pr needs-review', facts: { kind: 'needs-review', holds: ['no CI'] }, subject: 'pr' },
    { name: 'pr auto', facts: { kind: 'auto', mergesAt: '2026-10-09T18:00:00.000Z' }, subject: 'pr' },
    { name: 'pr mergeable', facts: { kind: 'mergeable' }, subject: 'pr' },
    { name: 'env red', facts: { kind: 'env-red', branch: 'develop', sha: 'abcdef0123' }, subject: 'env' },
  ]
}

export function busyCases(): Array<{ name: string; work: BusyWork }> {
  const endings: Ending[] = [
    { kind: 'claims-done' }, { kind: 'question', text: 'q' }, { kind: 'waiting-on', pr, text: 'PR #7', wait: { kind: 'checks', pr } }, { kind: 'waiting-on', pr: null, text: 'a person', wait: { kind: 'person', login: 'kiya' } },
    { kind: 'silent' }, { kind: 'missing' },
    { kind: 'errored', status: 'failed' }, { kind: 'errored', status: 'interrupted' }, { kind: 'errored', status: 'cancelled' }, { kind: 'errored', status: 'rolled_back' },
  ]
  const failures: LaunchFailure[] = ['worktree', 'no-project', 't3-unreachable', 't3-rejected', 'not-listed', 'config-blocked']
  return [
    { name: 'starting unlisted', work: { kind: 'starting', launch, listed: false, step: 'worktree', since: 't' } },
    { name: 'starting listed', work: { kind: 'starting', launch, listed: true, since: 't' } },
    { name: 'working', work: { kind: 'working', thread, lastActivityAt: 't' } },
    { name: 'delegating', work: { kind: 'delegating', thread, children: 2, lastActivityAt: 't' } },
    { name: 'asking', work: { kind: 'asking', thread, question: 'q' } },
    ...endings.flatMap((ending) => [false, true].map((draining) => ({ name: `ended ${ending.kind} draining=${draining}`, work: ended(ending, draining) }))),
    { name: 'stalled no-first-reply', work: { kind: 'stalled', thread, why: 'no-first-reply', since: 't' } },
    { name: 'stalled quiet', work: { kind: 'stalled', thread, why: 'quiet', since: 't' } },
    ...failures.map((why) => ({ name: `failed ${why}`, work: { kind: 'failed' as const, launch, why, at: 't' } })),
    { name: 'failed config-blocked parsed', work: { kind: 'failed' as const, launch, why: 'config-blocked' as const, at: 't', blocked: { instance: 'claudeAgent_example-org', project: '43e16854' } } },
  ]
}
