// docketship#316: the shared `launch` set keeps one record per subject, so a second launch on a PR replaces the first thread's record, and nothing then says who started that thread. The hub keeps one
// `thread-launch` record per thread beside it. A start of the hub fills the records missing from before the set, out of the row log, and drops those of settled threads.
import { describe, expect, it } from 'vitest'
import { readSharedLedger } from '../../../packages/hub/src/ledger-sync.ts'
import { syncThreadLaunches, type ThreadLaunchDeps } from '../../../packages/hub/src/thread-launches.ts'
import { putSharedLaunch, THREAD_LAUNCH_SET, type SharedLaunch } from '../../../src/launch/shared-ledger.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { threadIdFor } from '../../../src/core/work.ts'
import type { SubjectKey, ThreadFacts, ThreadLaunch } from '../../../src/core/model.ts'
import { iso, MIN, REPO, thread } from '../../helpers/runtime-fixtures.ts'

const PR: SubjectKey = `pr:${REPO}#41`
const DAY = 24 * 60 * MIN
const idOf = (tag: string): string => threadIdFor(PR, `${tag.repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`)
const [A, B] = [idOf('a'), idOf('b')]

const shared = (threadId: string, at: string, over: Partial<SharedLaunch> = {}): SharedLaunch => ({
  threadId, subjectKey: PR, kind: 'fix', createdAt: at, attempts: 1, attemptedAt: at, errorCode: null, errorText: null, dismissedAt: null, autostart: true, owner: 'hub:h', ...over,
})

describe('the launch record kept per thread', () => {
  const kept = async (store: ReturnType<typeof createMemoryStateStore>) => (await readSharedLedger(store, () => undefined)).threadLaunches

  it('keeps the first thread of a PR after a second launch replaces the PR record', async () => {
    const store = createMemoryStateStore()
    await putSharedLaunch(store, shared(A, iso(-2 * DAY)))
    await putSharedLaunch(store, shared(B, iso(-DAY), { kind: 'review', autostart: undefined }))
    const read = await readSharedLedger(store, () => undefined)
    expect(read.launches.map((l) => l.threadId)).toEqual([B])
    expect(read.threadLaunches).toEqual([
      { threadId: A, subjectKey: PR, kind: 'fix', createdAt: iso(-2 * DAY), autostart: true },
      { threadId: B, subjectKey: PR, kind: 'review', createdAt: iso(-DAY) },
    ])
  })

  it('keeps the owner press of a thread that autostart launches again', async () => {
    const store = createMemoryStateStore()
    await putSharedLaunch(store, shared(A, iso(-DAY), { autostart: undefined }))
    await putSharedLaunch(store, shared(A, iso(-DAY), { attempts: 2, autostart: true }))
    expect((await kept(store))?.map((l) => l.autostart)).toEqual([undefined])
  })
})

describe('syncThreadLaunches', () => {
  const press = (over: Record<string, unknown> = {}) => ({ layer: 'action', at: iso(-2 * DAY), entry: { op: 'fix', actor: 'autostart', outcome: 'accepted', args: { autostart: true }, resultThreadId: A, ...over } })
  async function sync(entries: ReturnType<typeof press>[], over: Partial<ThreadLaunchDeps> & { facts?: Partial<ThreadFacts>; seed?: ThreadLaunch[] } = {}) {
    const store = createMemoryStateStore()
    for (const l of over.seed ?? []) await store.putRecords(THREAD_LAUNCH_SET, { [l.threadId]: l })
    const reads: string[] = []
    await syncThreadLaunches({
      store, threads: [thread({ threadId: A, createdAt: iso(-2 * DAY), ...over.facts })], launches: over.launches ?? [],
      rowLog: async (subject) => { reads.push(subject); return entries }, now: () => new Date(iso(0)), warn: () => undefined,
    })
    return { records: Object.values(await store.getAllRecords(THREAD_LAUNCH_SET)), reads }
  }

  it('restores the record of an open thread the row log says autostart launched', async () => {
    const { records } = await sync([press()])
    expect(records).toEqual([{ threadId: A, subjectKey: PR, kind: 'fix', createdAt: iso(-2 * DAY), autostart: true }])
  })

  it('reads the log of a story and an epic under the name the hub writes it: the subject without its kind', async () => {
    for (const kind of ['story', 'epic'] as const) {
      const id = threadIdFor(`${kind}:${REPO}#7`, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')
      const { records, reads } = await sync([press({ op: 'start', resultThreadId: id })], { facts: { threadId: id } })
      expect(reads).toEqual([`${REPO}#7`])
      expect(records).toEqual([{ threadId: id, subjectKey: `${kind}:${REPO}#7`, kind: 'start', createdAt: iso(-2 * DAY), autostart: true }])
    }
    expect((await sync([press()])).reads).toEqual([PR])
  })

  it.each<[string, ReturnType<typeof press>[]]>([
    ['the log names another thread', [press({ resultThreadId: B })]],
    ['the owner pressed the launch', [press({ actor: 'owner', args: {} })]],
    ['the owner pressed Start now on a queued launch', [press(), press({ op: 'start-now', actor: 'owner', args: {} })]],
    ['the launch was refused', [press({ outcome: 'refused' })]],
    ['the launch answered a question, whose record carries no autostart', [press({ op: 'answer-with-text' })]],
    ['the log is empty', []],
  ])('restores nothing when %s', async (_name, entries) => {
    expect((await sync(entries)).records).toEqual([])
  })

  it('reads no log for a settled thread or one whose launch is on record', async () => {
    expect((await sync([press()], { facts: { settledAt: iso(-MIN) } })).reads).toEqual([])
    expect((await sync([press()], { launches: [{ threadId: A }] })).reads).toEqual([])
  })

  it('drops the record of a settled thread and of one no machine has reported for 14 days, and keeps a new one', async () => {
    const seed = (threadId: string, at: string): ThreadLaunch => ({ threadId, subjectKey: PR, kind: 'fix', createdAt: at, autostart: true })
    const { records } = await sync([], { facts: { settledAt: iso(-MIN) }, seed: [seed(A, iso(-2 * DAY)), seed(B, iso(-MIN)), seed(idOf('c'), iso(-15 * DAY))] })
    expect(records).toEqual([seed(B, iso(-MIN))])
  })
})
