// #1133: the pure `pull_request`/`check_run`/`check_suite` reducers. No store, no clock, no picker imports.
import { describe, expect, it } from 'vitest'
import { applyCheckEvent, applyPullRequestEvent } from '../../../src/github-mirror/reduce-pr.js'
import type { MirrorPr, WebhookEvent } from '../../../src/github-mirror/types.js'

const REPO = 'acme/app'

function prPayload(number: number, over: Record<string, unknown> = {}) {
  return {
    number,
    title: `PR ${number}`,
    state: 'open',
    draft: false,
    merged: false,
    head: { sha: `sha-${number}`, ref: `feature-${number}` },
    base: { ref: 'main' },
    updated_at: '2026-10-29T12:00:00Z',
    labels: [{ name: 'ready', color: '0e8a16' }],
    ...over,
  }
}

function held(number: number, over: Partial<MirrorPr> = {}): MirrorPr {
  return {
    number,
    title: `PR ${number}`,
    state: 'open',
    draft: false,
    headSha: `sha-${number}`,
    headRef: `feature-${number}`,
    baseRef: 'main',
    updatedAt: '2026-10-29T11:00:00Z',
    labels: [{ name: 'ready', color: '0e8a16' }],
    checks: 'success',
    ...over,
  }
}

function prEvent(action: string, pullRequest: Record<string, unknown>): WebhookEvent {
  return { id: 'd-1', repo: REPO, event: 'pull_request', action, payload: { action, pull_request: pullRequest } }
}

function checkRun(headSha: string, over: Record<string, unknown> = {}, pullRequests: Array<{ number: number }> = []): WebhookEvent {
  const checkRun = { head_sha: headSha, status: 'completed', conclusion: 'success', pull_requests: pullRequests, ...over }
  return { id: 'd-2', repo: REPO, event: 'check_run', action: 'completed', payload: { action: 'completed', check_run: checkRun } }
}

function checkSuite(headSha: string, over: Record<string, unknown> = {}, pullRequests: Array<{ number: number }> = []): WebhookEvent {
  const checkSuite = { head_sha: headSha, status: 'completed', conclusion: 'success', pull_requests: pullRequests, ...over }
  return { id: 'd-3', repo: REPO, event: 'check_suite', action: 'completed', payload: { action: 'completed', check_suite: checkSuite } }
}

describe('applyPullRequestEvent (#1133)', () => {
  it('adds an opened PR with unknown checks and asks for no backfill (#2201)', () => {
    const after = applyPullRequestEvent([held(2)], prEvent('opened', prPayload(1)))

    expect(after?.prs.map((pr) => pr.number)).toEqual([1, 2])
    expect(after?.prs[0]).toMatchObject({
      number: 1,
      title: 'PR 1',
      state: 'open',
      draft: false,
      headSha: 'sha-1',
      headRef: 'feature-1',
      baseRef: 'main',
      labels: [{ name: 'ready', color: '0e8a16' }],
      checks: 'unknown',
    })
    expect(after?.changed).toEqual([1])
    expect(after?.removed).toEqual([])
    expect(after?.needsBackfill).toBe(false)
  })

  it('keeps the body an opened PR delivered, and refreshes it on an edit', () => {
    const opened = applyPullRequestEvent([], prEvent('opened', { ...prPayload(1), body: 'Closes #5' }))
    expect(opened?.prs[0]?.body).toBe('Closes #5')
    const edited = applyPullRequestEvent(opened?.prs ?? [], prEvent('edited', { ...prPayload(1), body: 'Closes #6' }))
    expect(edited?.prs[0]?.body).toBe('Closes #6')
  })

  it('leaves the body absent when the payload carries none', () => {
    expect(applyPullRequestEvent([], prEvent('opened', prPayload(1)))?.prs[0]).not.toHaveProperty('body')
  })

  it('returns null when the opened PR is already held', () => {
    expect(applyPullRequestEvent([held(1)], prEvent('opened', prPayload(1)))).toBeNull()
  })

  it('updates an edited PR in place and keeps its checks', () => {
    const after = applyPullRequestEvent(
      [held(1), held(2)],
      prEvent('edited', prPayload(1, { title: 'Renamed', draft: true, labels: [{ name: 'blocked', color: 'd73a4a' }] })),
    )

    expect(after?.changed).toEqual([1])
    expect(after?.removed).toEqual([])
    expect(after?.needsBackfill).toBe(false)
    expect(after?.prs.map((pr) => pr.number)).toEqual([1, 2])
    expect(after?.prs[0]).toMatchObject({
      title: 'Renamed',
      draft: true,
      labels: [{ name: 'blocked', color: 'd73a4a' }],
      checks: 'success',
    })
  })

  it('updates labeled, unlabeled, reopened and ready_for_review in place', () => {
    const labeled = applyPullRequestEvent([held(1)], prEvent('labeled', prPayload(1, { labels: [{ name: 'blocked', color: 'd73a4a' }] })))
    expect(labeled?.prs[0]?.labels).toEqual([{ name: 'blocked', color: 'd73a4a' }])
    expect(labeled?.changed).toEqual([1])

    const unlabeled = applyPullRequestEvent([held(1)], prEvent('unlabeled', prPayload(1, { labels: [] })))
    expect(unlabeled?.prs[0]?.labels).toEqual([])

    const reopened = applyPullRequestEvent([held(1, { state: 'closed' })], prEvent('reopened', prPayload(1)))
    expect(reopened?.prs[0]?.state).toBe('open')

    const ready = applyPullRequestEvent([held(1, { draft: true })], prEvent('ready_for_review', prPayload(1)))
    expect(ready?.prs[0]?.draft).toBe(false)
  })

  it('returns null for an update to a PR the mirror does not hold', () => {
    expect(applyPullRequestEvent([held(1)], prEvent('edited', prPayload(2)))).toBeNull()
    expect(applyPullRequestEvent([held(1)], prEvent('labeled', prPayload(2)))).toBeNull()
    expect(applyPullRequestEvent([held(1)], prEvent('synchronize', prPayload(2)))).toBeNull()
  })

  it('resets checks to pending and adopts the new head on synchronize', () => {
    const after = applyPullRequestEvent(
      [held(1, { checks: 'failure' }), held(2, { checks: 'failure' })],
      prEvent('synchronize', prPayload(1, { head: { sha: 'sha-new', ref: 'feature-1-v2' } })),
    )

    expect(after?.prs[0]).toMatchObject({ number: 1, headSha: 'sha-new', headRef: 'feature-1-v2', checks: 'pending' })
    // Another PR keeps its aggregate: old results only stop applying to the SHA that moved.
    expect(after?.prs[1]?.checks).toBe('failure')
    expect(after?.changed).toEqual([1])
    expect(after?.needsBackfill).toBe(false)
  })

  // docketship#426: a push moves the draft row's last-push time; a PR with no `ext` (no full read yet) has none to move.
  it('moves ext.lastPushAt to the delivery time on synchronize, and adds none to a PR with no ext', () => {
    const after = applyPullRequestEvent([held(1, { ext: { author: 'reviewer-a', lastPushAt: '2026-10-01T00:00:00Z' } }), held(2)], prEvent('synchronize', prPayload(1, { head: { sha: 'sha-new', ref: 'feature-1' } })))
    expect(after?.prs[0]?.ext).toEqual({ author: 'reviewer-a', lastPushAt: '2026-10-29T12:00:00Z' })
    const bare = applyPullRequestEvent([held(2)], prEvent('synchronize', prPayload(2, { head: { sha: 'sha-new', ref: 'feature-2' } })))
    expect(bare?.prs[0]?.ext).toBeUndefined()
    const edited = applyPullRequestEvent([held(1, { ext: { lastPushAt: '2026-10-01T00:00:00Z' } })], prEvent('edited', prPayload(1, { title: 'Changed' })))
    expect(edited?.prs[0]?.ext).toEqual({ lastPushAt: '2026-10-01T00:00:00Z' })
  })

  it('removes a merged PR', () => {
    const after = applyPullRequestEvent([held(1), held(2)], prEvent('closed', prPayload(1, { state: 'closed', merged: true })))

    expect(after?.prs.map((pr) => pr.number)).toEqual([2])
    expect(after?.removed).toEqual([1])
    expect(after?.changed).toEqual([])
    expect(after?.needsBackfill).toBe(false)
  })

  it('removes a closed PR the mirror holds, because it holds open PRs only', () => {
    const after = applyPullRequestEvent([held(1)], prEvent('closed', prPayload(1, { state: 'closed', merged: false })))

    expect(after?.prs).toEqual([])
    expect(after?.removed).toEqual([1])
  })

  it('writes nothing when a close names a PR the mirror does not hold', () => {
    const after = applyPullRequestEvent([held(1)], prEvent('closed', prPayload(2, { state: 'closed' })))

    expect(after?.prs.map((pr) => pr.number)).toEqual([1])
    expect(after?.changed).toEqual([])
    expect(after?.removed).toEqual([])
  })

  it('returns null for a malformed payload', () => {
    expect(applyPullRequestEvent([held(1)], prEvent('edited', { number: 'one', title: null }))).toBeNull()
    expect(applyPullRequestEvent([held(1)], { id: 'd-4', repo: REPO, event: 'pull_request', payload: null })).toBeNull()
    expect(applyPullRequestEvent([held(1)], { id: 'd-5', repo: REPO, event: 'issues', payload: { pull_request: prPayload(1) } })).toBeNull()
  })

  it('returns null for an action it does not model', () => {
    expect(applyPullRequestEvent([held(1)], prEvent('assigned', prPayload(1)))).toBeNull()
  })

  // reqts/merge-queue-enqueue.md: a PR joins or leaves a merge queue with these actions. The payload cannot settle `mergeable` or `isInMergeQueue`, so the reducer returns null and the consumer reads GitHub once.
  it.each(['enqueued', 'dequeued', 'auto_merge_enabled', 'auto_merge_disabled'])('returns null for the merge queue action %s, so the PR is read again', (action) => {
    expect(applyPullRequestEvent([held(1)], prEvent(action, prPayload(1)))).toBeNull()
  })

  it('is pure: it leaves its input untouched', () => {
    const before = [held(1), held(2)]
    const copy = structuredClone(before)
    applyPullRequestEvent(before, prEvent('edited', prPayload(1, { title: 'Changed' })))
    applyPullRequestEvent(before, prEvent('synchronize', prPayload(2, { head: { sha: 'sha-x', ref: 'x' } })))
    applyPullRequestEvent(before, prEvent('closed', prPayload(1, { state: 'closed', merged: true })))
    applyPullRequestEvent(before, prEvent('opened', prPayload(3)))
    expect(before).toEqual(copy)
  })
})

describe('applyCheckEvent (#1133)', () => {
  it('changes only the PR its number names', () => {
    const after = applyCheckEvent([held(1, { checks: 'pending' }), held(2, { checks: 'pending' })], checkRun('sha-1', { conclusion: 'failure' }, [{ number: 1 }]))

    expect(after?.prs[0]?.checks).toBe('failure')
    expect(after?.prs[1]?.checks).toBe('pending')
    expect(after?.changed).toEqual([1])
    expect(after?.removed).toEqual([])
    expect(after?.needsBackfill).toBe(false)
  })

  // docketship#4552: docketship/docketship#4537 ran `test-app` from 11:56Z to 12:09Z while `Validate PR title` (a workflow each edit and label reruns) finished green in 8 seconds. One finished run cannot
  // prove the head's other runs passed, so the held value stays and the read the delivery asks for settles it; the old reducer wrote `success` and the merge lane tried 13 times.
  it('keeps a pending PR pending when one check run or suite finished without failing, and asks for a read (#4552)', () => {
    for (const conclusion of ['success', 'neutral', 'skipped']) {
      const run = applyCheckEvent([held(1, { checks: 'pending' })], checkRun('sha-1', { conclusion }, [{ number: 1 }]))
      expect(run?.prs[0]?.checks).toBe('pending')
      expect(run?.needsBackfill).toBe(true)
      const suite = applyCheckEvent([held(1, { checks: 'pending' })], checkSuite('sha-1', { conclusion }, [{ number: 1 }]))
      expect(suite?.prs[0]?.checks).toBe('pending')
      expect(suite?.needsBackfill).toBe(true)
    }
  })

  it('keeps a failed PR failed when a finished run did not fail, and asks for a read, since the passing run may be the rerun of the failed check (#4552)', () => {
    const after = applyCheckEvent([held(1, { checks: 'failure' })], checkRun('sha-1', { conclusion: 'success' }, [{ number: 1 }]))
    expect(after?.prs[0]?.checks).toBe('failure')
    expect(after?.needsBackfill).toBe(true)
  })

  it('keeps a success PR success and asks for no read when a finished run did not fail (#4552)', () => {
    const after = applyCheckEvent([held(1, { checks: 'success' })], checkRun('sha-1', { conclusion: 'success' }, [{ number: 1 }]))
    expect(after?.prs[0]?.checks).toBe('success')
    expect(after?.needsBackfill).toBe(false)
  })

  it('finds the PR by head SHA when the check names no PR', () => {
    const after = applyCheckEvent(
      [held(1, { checks: 'pending' }), held(2, { checks: 'pending' })],
      checkRun('sha-2', { conclusion: 'failure' }),
    )

    expect(after?.prs[0]?.checks).toBe('pending')
    expect(after?.prs[1]?.checks).toBe('failure')
    expect(after?.changed).toEqual([2])
  })

  it('maps a running check to pending, even over a previous failure', () => {
    const queued = applyCheckEvent([held(1, { checks: 'failure' })], checkRun('sha-1', { status: 'queued', conclusion: null }, [{ number: 1 }]))
    expect(queued?.prs[0]?.checks).toBe('pending')

    const running = applyCheckEvent([held(1, { checks: 'failure' })], checkSuite('sha-1', { status: 'in_progress', conclusion: null }, [{ number: 1 }]))
    expect(running?.prs[0]?.checks).toBe('pending')
  })

  it('maps every failure conclusion and reads a check suite as well as a check run', () => {
    for (const conclusion of ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale', 'error']) {
      const after = applyCheckEvent([held(1)], checkRun('sha-1', { conclusion }, [{ number: 1 }]))
      expect(after?.prs[0]?.checks).toBe('failure')
    }
    const suite = applyCheckEvent([held(1)], checkSuite('sha-1', { conclusion: 'failure' }, [{ number: 1 }]))
    expect(suite?.prs[0]?.checks).toBe('failure')
  })

  // docketship#4280: a cancelled run is what a newer run of the same check leaves behind, and its delivery can land after the newer run's success. One delivery cannot tell which, so the
  // mirror keeps the failure it shows and asks for a read, which keeps only the newest run of each check name.
  it('asks for a read when a check run was cancelled, because a newer run of the same check may have passed', () => {
    const cancelled = applyCheckEvent([held(1, { checks: 'success' })], checkRun('sha-1', { conclusion: 'cancelled' }, [{ number: 1 }]))
    expect(cancelled?.prs[0]?.checks).toBe('failure')
    expect(cancelled?.needsBackfill).toBe(true)
    const suite = applyCheckEvent([held(1, { checks: 'success' })], checkSuite('sha-1', { conclusion: 'cancelled' }, [{ number: 1 }]))
    expect(suite?.needsBackfill).toBe(true)
  })

  it('asks for no read when a check run failed for another reason', () => {
    for (const conclusion of ['failure', 'timed_out', 'action_required', 'startup_failure', 'error']) {
      expect(applyCheckEvent([held(1)], checkRun('sha-1', { conclusion }, [{ number: 1 }]))?.needsBackfill).toBe(false)
    }
  })

  it('writes nothing and asks for a read when the check names an unknown SHA or PR', () => {
    const before = [held(1, { checks: 'success' })]
    const after = applyCheckEvent(before, checkRun('sha-unknown', { conclusion: 'failure' }, [{ number: 9 }]))

    expect(after?.prs).toEqual(before)
    expect(after?.changed).toEqual([])
    expect(after?.removed).toEqual([])
    expect(after?.needsBackfill).toBe(true)
  })

  it('returns null for a malformed payload', () => {
    expect(applyCheckEvent([held(1)], { id: 'd-6', repo: REPO, event: 'check_run', payload: { check_run: { head_sha: 7 } } })).toBeNull()
    expect(applyCheckEvent([held(1)], { id: 'd-7', repo: REPO, event: 'check_run', payload: { action: 'completed' } })).toBeNull()
    expect(applyCheckEvent([held(1)], { id: 'd-8', repo: REPO, event: 'issues', payload: { check_run: { head_sha: 'sha-1' } } })).toBeNull()
  })

  it('is pure: it leaves its input untouched', () => {
    const before = [held(1, { checks: 'pending' })]
    const copy = structuredClone(before)
    applyCheckEvent(before, checkRun('sha-1', { conclusion: 'failure' }, [{ number: 1 }]))
    applyCheckEvent(before, checkRun('sha-other', { conclusion: 'failure' }))
    expect(before).toEqual(copy)
  })
})
// #2200: a commit status names a SHA and no PR; the one-run rule keeps a green held value.
describe('applyCheckEvent for a status delivery (#2200)', () => {
  const statusEvent = (sha: string, state: unknown): WebhookEvent => ({
    id: 'd-s',
    repo: REPO,
    event: 'status',
    payload: { sha, context: 'docketship/done-when', state, branches: [{ name: 'feature-1' }] },
  })

  it('sets the held PR on that SHA to failure for a failure or error state, and to pending for a pending state', () => {
    for (const state of ['failure', 'error']) {
      expect(applyCheckEvent([held(1, { checks: 'success' })], statusEvent('sha-1', state))?.prs[0]?.checks).toBe('failure')
    }
    expect(applyCheckEvent([held(1, { checks: 'success' })], statusEvent('sha-1', 'pending'))?.prs[0]?.checks).toBe('pending')
  })

  it('keeps the held value for a success state, since one context cannot prove the other checks passed', () => {
    expect(applyCheckEvent([held(1, { checks: 'pending' })], statusEvent('sha-1', 'success'))?.prs[0]?.checks).toBe('pending')
    expect(applyCheckEvent([held(1, { checks: 'success' })], statusEvent('sha-1', 'success'))?.prs[0]?.checks).toBe('success')
  })

  // docketship#4559: a success status on a PR held pending proves nothing about the head's other checks, so the PR stays pending and the consumer reads it; otherwise it waits for some later event.
  it('asks for a read for a success state on a PR held pending, and for none when the held value is already settled', () => {
    expect(applyCheckEvent([held(1, { checks: 'pending' })], statusEvent('sha-1', 'success'))?.needsBackfill).toBe(true)
    expect(applyCheckEvent([held(1, { checks: 'success' })], statusEvent('sha-1', 'success'))?.needsBackfill).toBe(false)
    for (const state of ['failure', 'error', 'pending']) {
      expect(applyCheckEvent([held(1, { checks: 'pending' })], statusEvent('sha-1', state))?.needsBackfill, state).toBe(false)
    }
  })

  it('asks for a backfill for a SHA no held PR names, and returns null for a malformed patch', () => {
    expect(applyCheckEvent([held(1)], statusEvent('sha-unknown', 'failure'))?.needsBackfill).toBe(true)
    expect(applyCheckEvent([held(1)], statusEvent('sha-1', 'bogus'))).toBeNull()
    expect(applyCheckEvent([held(1)], { id: 'd-s2', repo: REPO, event: 'status', payload: { state: 'failure' } })).toBeNull()
  })
})

// docketship#3477: a delivery that settles a held PR's checks also moves `ext.checksAt` (the newest check or status time) to its time, so `spentMergeRecord` sees a status newer than the red attempts.
describe('applyCheckEvent keeps ext.checksAt current (#3477)', () => {
  const withExt = (checksAt?: string): MirrorPr => held(1, { ext: { body: '', ...(checksAt === undefined ? {} : { checksAt }) } })
  const status = (updatedAt: string): WebhookEvent => ({ id: 'd-s3', repo: REPO, event: 'status', payload: { sha: 'sha-1', context: 'docketship/done-when', state: 'failure', updated_at: updatedAt } })

  it('moves it to a status delivery time that is newer, and to a check run completed_at', () => {
    expect(applyCheckEvent([withExt('2026-11-13T17:00:00Z')], status('2026-11-13T17:30:00Z'))?.prs[0]?.ext?.checksAt).toBe('2026-11-13T17:30:00Z')
    expect(applyCheckEvent([withExt()], checkRun('sha-1', { completed_at: '2026-11-13T18:00:00Z' }, [{ number: 1 }]))?.prs[0]?.ext?.checksAt).toBe('2026-11-13T18:00:00Z')
  })

  it('keeps a held time that is newer than the delivery, and leaves a PR with no ext alone', () => {
    expect(applyCheckEvent([withExt('2026-11-13T19:00:00Z')], status('2026-11-13T17:30:00Z'))?.prs[0]?.ext?.checksAt).toBe('2026-11-13T19:00:00Z')
    expect(applyCheckEvent([held(1)], status('2026-11-13T17:30:00Z'))?.prs[0]?.ext).toBeUndefined()
  })
})
