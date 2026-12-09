import { describe, expect, it, vi } from 'vitest'
import { createLauncher, LaunchFailure, type LaunchPlan } from '../../src/launch/launcher.js'
import type { LaunchRecord } from '../../src/core/model.js'
import { createLedger } from '../../src/launch/ledger.js'
import type { ListedThread } from '../../src/launch/phase.js'
import { subjectOf } from '../../src/launch/ids.js'
import { createRepoLock } from '../../src/launch/repo-lock.js'
import { openSnapshotStore } from '../../src/producer/runtime/storage.js'

const SUBJECT = 'story:a/b#1'
const plan = (over: Partial<LaunchPlan> = {}): LaunchPlan => ({ kind: 'start', subjectKey: SUBJECT, root: '/repo', dir: '/repo/.worktrees/story-1', branch: 'story/1-x', args: { option: 'o' }, ...over })

function setup(over: { attempt?: (record: LaunchRecord) => Promise<unknown>; threads?: Map<string, ListedThread> } = {}) {
  let n = 0
  let clock = Date.parse('2026-10-09T10:00:00.000Z')
  const threads = over.threads ?? new Map<string, ListedThread>()
  const attempts: LaunchRecord[] = []
  const ledger = createLedger(openSnapshotStore(':memory:'))
  // Like the real attempt, this one sends launchThread (and so stamps the record) before it returns.
  const attempt = vi.fn(async (record: LaunchRecord, _timing: unknown, sent: () => void) => {
    attempts.push(record)
    sent()
    return over.attempt === undefined ? { ok: true } : over.attempt(record)
  })
  const launcher = createLauncher({
    ledger,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    now: () => new Date(clock).toISOString(),
    shell: async () => threads,
    findExisting: async () => undefined,
  })
  launcher.register('start', attempt)
  return { launcher, ledger, attempt, attempts, threads, advance: (ms: number) => void (clock += ms) }
}

describe('launcher (reqts/row-lifecycle.md §5.2)', () => {
  it('inserts a record with a dk. thread id for the subject and runs the attempt once', async () => {
    const { launcher, ledger, attempts } = setup()
    const outcome = await launcher.launch(plan())
    expect(outcome.existing).toBe(false)
    expect(subjectOf(outcome.threadId)).toBe(SUBJECT)
    expect(attempts).toHaveLength(1)
    expect(ledger.latest(SUBJECT)).toMatchObject({ threadId: outcome.threadId, commandId: attempts[0]?.commandId, branch: 'story/1-x', attempts: 1, errorCode: null })
  })

  it('two concurrent launches for one subject run one attempt, and both answer the same thread id', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => void (release = resolve))
    const { launcher, attempt } = setup({ attempt: async () => gate })
    const first = launcher.launch(plan())
    const second = launcher.launch(plan())
    await new Promise((r) => setTimeout(r, 10))
    release()
    const [a, b] = await Promise.all([first, second])
    expect(attempt).toHaveBeenCalledTimes(1)
    expect(a.threadId).toBe(b.threadId)
    expect([a.existing, b.existing].sort()).toEqual([false, true])
  })

  // docketship#554: the step is written under the repo lock, so it orders with every other launch decision in that repo.
  it('setStep waits for the repo lock, then stores the step and republishes the record', async () => {
    const lock = createRepoLock()
    const ledger = createLedger(openSnapshotStore(':memory:'))
    const recorded: string[] = []
    const launcher = createLauncher({ ledger, lock, now: () => '2026-10-09T10:00:00.000Z', shell: async () => new Map(), findExisting: async () => undefined, recorded: (r) => void recorded.push(r.step) })
    ledger.insertLaunch({ threadId: 'dk.t1', subjectKey: SUBJECT, kind: 'start', commandId: 'c1', branch: null, args: null, at: '2026-10-09T10:00:00.000Z' })
    let release: () => void = () => undefined
    const held = lock.run('/repo', () => new Promise<void>((resolve) => void (release = resolve)))

    const writing = launcher.setStep('/repo', 'dk.t1', 'thread')
    await new Promise((r) => setTimeout(r, 10))
    expect(ledger.get('dk.t1')?.step).toBe('worktree')

    release()
    await held
    await writing
    expect(ledger.get('dk.t1')?.step).toBe('thread')
    expect(recorded).toEqual(['thread'])
  })

  // docketship#517: both reads wait on T3, so the record step costs the slower of the two, not their sum.
  it('reads the shell and asks findExisting at once, so neither waits on the other', { timeout: 2_000 }, async () => {
    const started = new Set<string>()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => void (release = resolve))
    const began = async (name: string): Promise<void> => {
      started.add(name)
      if (started.size === 2) release()
      await gate
    }
    const launcher = createLauncher({
      ledger: createLedger(openSnapshotStore(':memory:')),
      newId: () => 'x',
      now: () => '2026-10-09T10:00:00.000Z',
      shell: async () => {
        await began('shell')
        return new Map()
      },
      findExisting: async () => {
        await began('findExisting')
        return undefined
      },
    })
    launcher.register('start', async (_record, timing) => timing)
    const outcome = await launcher.launch(plan())
    expect(outcome.result).toEqual({ recordMs: expect.any(Number) })
  })

  it('answers the current thread without a new attempt while it is starting, even from another kind', async () => {
    const { launcher, attempt } = setup()
    const first = await launcher.launch(plan())
    const again = await launcher.launch(plan({ kind: 'answer' }))
    expect(again).toMatchObject({ threadId: first.threadId, existing: true })
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('launches a new thread once the listed thread has ended', async () => {
    const { launcher, threads, attempt } = setup()
    const first = await launcher.launch(plan())
    threads.set(first.threadId, { id: first.threadId, settledAt: '2026-10-09T11:00:00.000Z' })
    const second = await launcher.launch(plan())
    expect(second.existing).toBe(false)
    expect(second.threadId).not.toBe(first.threadId)
    expect(attempt).toHaveBeenCalledTimes(2)
  })

  it('treats a settled thread as no obstacle to a new launch (#285)', async () => {
    const { launcher, threads } = setup()
    const first = await launcher.launch(plan())
    threads.set(first.threadId, { id: first.threadId, settledAt: '2026-10-09T11:00:00.000Z' })
    const second = await launcher.launch(plan())
    expect(second).toMatchObject({ existing: false })
    expect(second.threadId).not.toBe(first.threadId)
  })

  it('records a definite failure, rethrows it, and a repeat Start retries the same thread with a new command id', async () => {
    let calls = 0
    const { launcher, ledger, attempts } = setup({
      attempt: async () => {
        if (++calls === 1) throw new LaunchFailure('t3-rejected', 'T3 said no')
        return { ok: true }
      },
    })
    await expect(launcher.launch(plan())).rejects.toThrow('T3 said no')
    const failed = ledger.latest(SUBJECT)
    expect(failed).toMatchObject({ errorCode: 't3-rejected', errorText: 'T3 said no', attempts: 1 })
    const outcome = await launcher.launch(plan())
    expect(outcome).toMatchObject({ threadId: failed?.threadId, existing: false })
    expect(attempts).toHaveLength(2)
    expect(attempts[1]?.threadId).toBe(attempts[0]?.threadId)
    expect(attempts[1]?.commandId).not.toBe(attempts[0]?.commandId)
    expect(ledger.latest(SUBJECT)).toMatchObject({ attempts: 2, errorCode: null })
  })

  it('retry after not-listed keeps the command id and the thread id', async () => {
    const { launcher, ledger, attempts, advance } = setup()
    const first = await launcher.launch(plan())
    advance(61_000)
    const outcome = await launcher.launch(plan())
    expect(outcome.threadId).toBe(first.threadId)
    expect(attempts).toHaveLength(2)
    expect(attempts[1]?.commandId).toBe(attempts[0]?.commandId)
    expect(ledger.launches()).toHaveLength(1)
    expect(ledger.latest(SUBJECT)?.attempts).toBe(2)
  })

  it('an unknown outcome records nothing and rethrows', async () => {
    const { launcher, ledger } = setup({
      attempt: async () => {
        throw new Error('socket closed')
      },
    })
    await expect(launcher.launch(plan())).rejects.toThrow('socket closed')
    expect(ledger.latest(SUBJECT)).toMatchObject({ errorCode: null })
  })

  it('returns an existing thread found on the worktree without a record, and adopts it', async () => {
    const ledger = createLedger(openSnapshotStore(':memory:'))
    const attempt = vi.fn(async () => ({}))
    const launcher = createLauncher({ ledger, newId: () => 'x', now: () => '2026-10-09T10:00:00.000Z', shell: async () => new Map(), findExisting: async () => 'legacy-thread' })
    launcher.register('start', attempt)
    expect(await launcher.launch(plan())).toMatchObject({ threadId: 'legacy-thread', existing: true })
    expect(attempt).not.toHaveBeenCalled()
    expect(ledger.get('legacy-thread')).toMatchObject({ kind: 'adopted', subjectKey: SUBJECT })
  })

  it('recover repeats the attempt with the same thread id and command id for a record with no error that T3 has not listed', async () => {
    const { launcher, ledger, attempts } = setup({
      attempt: async () => {
        throw new Error('bridge killed here')
      },
    })
    await expect(launcher.launch(plan())).rejects.toThrow('bridge killed here')
    const before = ledger.latest(SUBJECT)
    // a restarted bridge: same ledger, a fresh launcher
    const fresh = createLauncher({ ledger, newId: () => 'unused', now: () => before?.attemptedAt ?? '', shell: async () => new Map(), findExisting: async () => undefined })
    const attempt = vi.fn(async (_record: LaunchRecord) => ({}))
    fresh.register('start', attempt)
    await fresh.recover()
    expect(attempt).toHaveBeenCalledTimes(1)
    expect(attempt.mock.calls[0]?.[0]).toMatchObject({ threadId: before?.threadId, commandId: before?.commandId })
    expect(attempts).toHaveLength(1)
  })

  // docketship#530: the listed deadline counts from the send, so recovery reaches a record whose step 4 outlasted 60 s from the insert.
  it('recover repeats the attempt for an unsent record older than 60 s, and skips a sent record whose 60 s have passed', async () => {
    const ledger = createLedger(openSnapshotStore(':memory:'))
    const at = '2026-10-09T10:00:00.000Z'
    ledger.insertLaunch({ subjectKey: 's1', threadId: 'dk.unsent', kind: 'start', commandId: 'c1', branch: null, args: {}, at })
    ledger.insertLaunch({ subjectKey: 's2', threadId: 'dk.sent', kind: 'start', commandId: 'c2', branch: null, args: {}, at })
    ledger.markSent('dk.sent', '2026-10-09T10:00:05.000Z')
    const fresh = createLauncher({ ledger, newId: () => 'x', now: () => '2026-10-09T10:02:00.000Z', shell: async () => new Map(), findExisting: async () => undefined })
    const attempt = vi.fn(async (_record: LaunchRecord) => ({}))
    fresh.register('start', attempt)
    await fresh.recover()
    expect(attempt.mock.calls.map((call) => call[0].threadId)).toEqual(['dk.unsent'])
  })

  it('gives the attempt a way to stamp sentAt on the record, and republishes the row when it does', async () => {
    const { launcher, ledger, advance } = setup()
    const sentAts = new Set<string | null>()
    launcher.register('start', async (record, _timing, sent) => {
      advance(68_000)
      sent()
      sentAts.add(ledger.get(record.threadId)?.sentAt ?? null)
      return {}
    })
    const outcome = await launcher.launch(plan())
    expect([...sentAts]).toEqual(['2026-10-09T10:01:08.000Z'])
    expect(ledger.get(outcome.threadId)).toMatchObject({ attemptedAt: '2026-10-09T10:00:00.000Z', sentAt: '2026-10-09T10:01:08.000Z' })
  })

  it('recover skips a listed thread, a failed record, an adopted record, and a record past the listed deadline', async () => {
    const ledger = createLedger(openSnapshotStore(':memory:'))
    const at = '2026-10-09T10:00:00.000Z'
    ledger.insertLaunch({ subjectKey: 's1', threadId: 'listed', kind: 'start', commandId: 'c', branch: null, args: {}, at })
    ledger.insertLaunch({ subjectKey: 's2', threadId: 'failed', kind: 'start', commandId: 'c', branch: null, args: {}, at })
    ledger.setLaunchError('failed', 't3-rejected', 'no')
    ledger.adopt('adopted', 's3', at)
    ledger.insertLaunch({ subjectKey: 's4', threadId: 'old', kind: 'start', commandId: 'c', branch: null, args: {}, at: '2026-10-09T09:00:00.000Z' })
    const fresh = createLauncher({ ledger, newId: () => 'x', now: () => '2026-10-09T10:00:30.000Z', shell: async () => new Map([['listed', { id: 'listed' }]]), findExisting: async () => undefined })
    const attempt = vi.fn(async () => ({}))
    fresh.register('start', attempt)
    await fresh.recover()
    expect(attempt).not.toHaveBeenCalled()
  })

  it('recover retries a shell read that throws, then attempts each unlisted record once the read succeeds', async () => {
    const ledger = createLedger(openSnapshotStore(':memory:'))
    const at = '2026-10-09T10:00:00.000Z'
    ledger.insertLaunch({ subjectKey: 's1', threadId: 'dk.one', kind: 'start', commandId: 'c1', branch: null, args: {}, at })
    ledger.insertLaunch({ subjectKey: 's2', threadId: 'dk.two', kind: 'start', commandId: 'c2', branch: null, args: {}, at })
    let clock = Date.parse(at) + 15_000
    let reads = 0
    const fresh = createLauncher({
      ledger,
      newId: () => 'x',
      now: () => new Date(clock).toISOString(),
      shell: async () => {
        if (++reads <= 2) throw new Error('terminated')
        return new Map()
      },
      sleep: async (ms) => void (clock += ms),
      findExisting: async () => undefined,
    })
    const attempt = vi.fn(async (_record: LaunchRecord) => ({}))
    fresh.register('start', attempt)
    await fresh.recover()
    expect(reads).toBe(3)
    expect(attempt.mock.calls.map((call) => call[0].threadId).sort()).toEqual(['dk.one', 'dk.two'])
  })

  it('recover that cannot read the shell before the listed deadline leaves each record without an error and logs one line naming the failure', async () => {
    const ledger = createLedger(openSnapshotStore(':memory:'))
    const at = '2026-10-09T10:00:00.000Z'
    ledger.insertLaunch({ subjectKey: 's1', threadId: 'dk.one', kind: 'start', commandId: 'c1', branch: null, args: {}, at })
    ledger.insertLaunch({ subjectKey: 's2', threadId: 'dk.two', kind: 'start', commandId: 'c2', branch: null, args: {}, at })
    let clock = Date.parse(at) + 15_000
    const warnings: string[] = []
    const fresh = createLauncher({
      ledger,
      newId: () => 'x',
      now: () => new Date(clock).toISOString(),
      shell: async () => {
        throw new Error('terminated')
      },
      sleep: async (ms) => void (clock += ms),
      findExisting: async () => undefined,
      warn: (message) => void warnings.push(message),
    })
    const attempt = vi.fn(async (_record: LaunchRecord) => ({}))
    fresh.register('start', attempt)
    await fresh.recover()
    expect(attempt).not.toHaveBeenCalled()
    expect(ledger.get('dk.one')).toMatchObject({ errorCode: null })
    expect(ledger.get('dk.two')).toMatchObject({ errorCode: null })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('terminated')
  })

  it('notifies after it records an insert and after it records an error', async () => {
    const seen: string[] = []
    const ledger = createLedger(openSnapshotStore(':memory:'))
    const launcher = createLauncher({
      ledger,
      newId: () => '00000000-0000-4000-8000-000000000001',
      now: () => '2026-10-09T10:00:00.000Z',
      shell: async () => new Map(),
      findExisting: async () => undefined,
      recorded: (record) => seen.push(`${record.threadId.startsWith('dk.')}:${record.errorCode}`),
    })
    launcher.register('start', async () => {
      throw new LaunchFailure('worktree', 'git broke')
    })
    await expect(launcher.launch(plan())).rejects.toThrow('git broke')
    expect(seen).toEqual(['true:null', 'true:worktree'])
  })

  it('retry repeats the attempt on the failed record in place, with a new command id after a definite failure', async () => {
    let fail = true
    const { launcher, ledger, attempts } = setup({
      attempt: async () => {
        if (fail) throw new LaunchFailure('t3-rejected', 'no such project')
        return { ok: true }
      },
    })
    await expect(launcher.launch(plan())).rejects.toThrow('no such project')
    const failed = ledger.latest(SUBJECT)
    fail = false
    const outcome = await launcher.retry(SUBJECT, '/repo')
    expect(outcome).toMatchObject({ threadId: failed?.threadId, existing: false })
    expect(ledger.launches()).toHaveLength(1)
    expect(ledger.latest(SUBJECT)).toMatchObject({ attempts: 2, errorCode: null, errorText: null })
    expect(attempts[1]?.commandId).not.toBe(failed?.commandId)
  })

  it('retry after not-listed keeps the command id', async () => {
    const { launcher, ledger, attempts, advance } = setup()
    await launcher.launch(plan())
    advance(61_000)
    const outcome = await launcher.retry(SUBJECT, '/repo')
    expect(outcome.existing).toBe(false)
    expect(attempts[1]?.commandId).toBe(attempts[0]?.commandId)
    expect(ledger.latest(SUBJECT)?.attempts).toBe(2)
  })

  it('retry answers the current thread without an attempt when the record is not failed', async () => {
    const { launcher, attempt } = setup()
    const first = await launcher.launch(plan())
    const outcome = await launcher.retry(SUBJECT, '/repo')
    expect(outcome).toMatchObject({ threadId: first.threadId, existing: true })
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('retry throws when the subject has no launch record', async () => {
    const { launcher } = setup()
    await expect(launcher.retry(SUBJECT, '/repo')).rejects.toThrow(`no launch record for ${SUBJECT}`)
  })

  it('a fresh plan launches a new thread beside a listed thread that has not been settled, without asking findExisting', async () => {
    const findExisting = vi.fn(async (): Promise<string | undefined> => undefined)
    const ledger = createLedger(openSnapshotStore(':memory:'))
    let n = 0
    const threads = new Map<string, ListedThread>()
    const launcher = createLauncher({ ledger, newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, now: () => '2026-10-09T10:00:00.000Z', shell: async () => threads, findExisting })
    const attempt = vi.fn(async (_record: LaunchRecord) => ({}))
    launcher.register('start', attempt)
    const first = await launcher.launch(plan())
    findExisting.mockClear()
    findExisting.mockResolvedValue('live-thread')
    threads.set(first.threadId, { id: first.threadId })
    const second = await launcher.launch(plan({ fresh: true }))
    expect(second).toMatchObject({ existing: false })
    expect(second.threadId).not.toBe(first.threadId)
    expect(findExisting).not.toHaveBeenCalled()
    expect(ledger.launches()).toHaveLength(2)
    expect(attempt).toHaveBeenCalledTimes(2)
  })

  it('two concurrent fresh plans on a subject whose thread ended create one new launch record; the second answers the first', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => void (release = resolve))
    let calls = 0
    const { launcher, ledger, attempt, threads } = setup({ attempt: async () => (++calls === 1 ? {} : gate) })
    const first = await launcher.launch(plan())
    threads.set(first.threadId, { id: first.threadId })
    const a = launcher.launch(plan({ fresh: true }))
    const b = launcher.launch(plan({ fresh: true }))
    await new Promise((r) => setTimeout(r, 10))
    release()
    const [one, two] = await Promise.all([a, b])
    expect(ledger.launches()).toHaveLength(2)
    expect(attempt).toHaveBeenCalledTimes(2)
    expect(one.threadId).toBe(two.threadId)
    expect(one.threadId).not.toBe(first.threadId)
    expect([one.existing, two.existing].sort()).toEqual([false, true])
  })
})

// docketship#1424: the shell read one launch shares travels as an argument, so a launch that does not pass one reads for itself.
describe('launcher launch scope', () => {
  const build = () => {
    const seen: { shell: unknown[]; findExisting: unknown[]; attempt: unknown[] } = { shell: [], findExisting: [], attempt: [] }
    let n = 0
    const launcher = createLauncher({
      ledger: createLedger(openSnapshotStore(':memory:')),
      newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
      now: () => '2026-10-09T10:00:00.000Z',
      shell: async (scope) => {
        seen.shell.push(scope)
        return new Map()
      },
      findExisting: async (_plan, scope) => {
        seen.findExisting.push(scope)
        return undefined
      },
    })
    launcher.register('start', async (_record, _timing, sent, scope) => {
      seen.attempt.push(scope)
      sent()
      return { ok: true }
    })
    return { launcher, seen }
  }

  it('hands the scope launch received to the shell read, the existing-thread lookup and the attempt', async () => {
    const { launcher, seen } = build()
    const scope = {}
    await launcher.launch(plan(), scope)
    expect(seen.shell).toEqual([scope])
    expect(seen.shell[0]).toBe(scope)
    expect(seen.findExisting[0]).toBe(scope)
    expect(seen.attempt[0]).toBe(scope)
  })

  it('gives two launches their own scopes and a launch with none an undefined one', async () => {
    const { launcher, seen } = build()
    const a = {}
    const b = {}
    await Promise.all([launcher.launch(plan({ subjectKey: 'story:a/b#1', root: '/r1' }), a), launcher.launch(plan({ subjectKey: 'story:a/b#2', root: '/r2' }), b)])
    expect(new Set(seen.attempt)).toEqual(new Set([a, b]))
    await launcher.launch(plan({ subjectKey: 'story:a/b#3', root: '/r3' }))
    expect(seen.attempt.at(-1)).toBeUndefined()
  })
})
