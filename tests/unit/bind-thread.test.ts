// #313 S4 (reqts/row-lifecycle.md §3.4, §7.1): binding a thread docketship did not launch to a subject.
import { describe, expect, it } from 'vitest'
import { threadIdFor } from '../../src/core/work.js'
import { createLedger } from '../../src/launch/ledger.js'
import { bindThread, isSubjectKey } from '../../src/launch/bind-thread.js'
import { openSnapshotStore } from '../../src/producer/runtime/storage.js'

const SUBJECT = 'story:acme/widgets#5'
const NOW = '2026-10-09T12:00:00.000Z'

function setup(over: { listed?: string[]; rowThread?: string | null | undefined } = {}) {
  const ledger = createLedger(openSnapshotStore(':memory:'))
  const listed = over.listed ?? ['t-1']
  const t3 = { shell: async () => ({ projects: [], threads: listed.map((id) => ({ id, projectId: 'p', worktreePath: null })) }) }
  const bind = (threadId: string, subject = SUBJECT) =>
    bindThread({ ledger, t3, now: () => NOW, ...(over.rowThread === undefined ? {} : { rowThread: () => over.rowThread as string | null }) }, threadId, subject)
  return { ledger, bind }
}

describe('isSubjectKey', () => {
  it('accepts story, epic, pr and env keys', () => {
    for (const key of ['story:a/b#1', 'epic:a/b#12', 'pr:a/b#3', 'env:a/b@develop']) expect(isSubjectKey(key), key).toBe(true)
  })
  it('rejects anything else', () => {
    for (const key of ['', 'story:', 'story:ab#1', 'story:a/b', 'issue:a/b#1', 'a/b#1', 'env:a/b']) expect(isSubjectKey(key), key).toBe(false)
  })
})

describe('bindThread', () => {
  it('writes an adopted launch record for a listed thread on a free subject', async () => {
    const { ledger, bind } = setup({ rowThread: null })
    expect(await bind('t-1')).toEqual({ ok: true, bound: true })
    expect(ledger.get('t-1')).toMatchObject({ subjectKey: SUBJECT, kind: 'adopted', createdAt: NOW })
  })

  it('answers 404 when T3 does not list the thread, and writes nothing', async () => {
    const { ledger, bind } = setup({ listed: [], rowThread: null })
    expect(await bind('t-1')).toEqual({ ok: false, status: 404, reason: 'T3 does not list thread t-1' })
    expect(ledger.launches()).toEqual([])
  })

  it('answers 409 naming the current thread when the row already has one', async () => {
    const { ledger, bind } = setup({ rowThread: 'dk.other' })
    expect(await bind('t-1')).toEqual({ ok: false, status: 409, reason: `${SUBJECT} already has the current thread dk.other` })
    expect(ledger.launches()).toEqual([])
  })

  it('is idempotent: binding the same thread to the same subject again is ok and writes no second record', async () => {
    const { ledger, bind } = setup({ rowThread: null })
    await bind('t-1')
    expect(await bind('t-1')).toEqual({ ok: true, bound: false })
    // The row now reads the thread as current; the second call still answers ok.
    const again = setup({ rowThread: 't-1' })
    again.ledger.adopt('t-1', SUBJECT, NOW)
    expect(await again.bind('t-1')).toEqual({ ok: true, bound: false })
    expect(ledger.launches()).toHaveLength(1)
  })

  it('treats a dk. thread id as already bound to the subject it names', async () => {
    const id = threadIdFor(SUBJECT, '00000000-0000-4000-8000-000000000001')
    const { ledger, bind } = setup({ listed: [id], rowThread: id })
    expect(await bind(id)).toEqual({ ok: true, bound: false })
    expect(ledger.launches()).toEqual([])
  })

  it('answers 409 when the thread is already bound to another subject', async () => {
    const { ledger, bind } = setup({ rowThread: null })
    ledger.adopt('t-1', 'story:acme/widgets#9', NOW)
    expect(await bind('t-1')).toEqual({ ok: false, status: 409, reason: 'thread t-1 is already bound to story:acme/widgets#9' })
  })

  it('compares subject keys without regard to case', async () => {
    const { ledger, bind } = setup({ rowThread: null })
    ledger.adopt('t-1', SUBJECT, NOW)
    expect(await bind('t-1', 'story:Acme/Widgets#5')).toEqual({ ok: true, bound: false })
  })

  it('without a row, reads the subject\'s newest launch record: a listed unsettled thread is current', async () => {
    const { ledger, bind } = setup({ listed: ['t-1', 't-2'] })
    ledger.insertLaunch({ threadId: 't-2', subjectKey: SUBJECT, kind: 'start', commandId: 'c', branch: null, args: null, at: NOW })
    expect(await bind('t-1')).toEqual({ ok: false, status: 409, reason: `${SUBJECT} already has the current thread t-2` })
  })

  it('without a row, a failed or absent launch record leaves the subject free', async () => {
    const { ledger, bind } = setup({ listed: ['t-1'] })
    ledger.insertLaunch({ threadId: 't-2', subjectKey: SUBJECT, kind: 'start', commandId: 'c', branch: null, args: null, at: NOW })
    ledger.setLaunchError('t-2', 't3-rejected', 'no')
    expect(await bind('t-1')).toEqual({ ok: true, bound: true })
  })

  it('answers 409 naming the holder when the insert loses the race to another subject, and ok when the winner bound the same subject', async () => {
    const { ledger } = setup({ rowThread: null })
    const racing = (holder: string): Parameters<typeof bindThread>[0]['ledger'] => ({
      get: (id) => ledger.get(id),
      latest: (key) => ledger.latest(key),
      adopt: (id, _subject, at) => {
        ledger.adopt(id, holder, at)
        return false
      },
    })
    const t3 = { shell: async () => ({ projects: [], threads: [{ id: 't-1', projectId: 'p', worktreePath: null }] }) }
    const lost = await bindThread({ ledger: racing('story:acme/widgets#9'), t3, now: () => NOW, rowThread: () => null }, 't-1', SUBJECT)
    expect(lost).toEqual({ ok: false, status: 409, reason: 'thread t-1 is already bound to story:acme/widgets#9' })
    const t3Both = { shell: async () => ({ projects: [], threads: [{ id: 't-2', projectId: 'p', worktreePath: null }] }) }
    const again = await bindThread({ ledger: racing(SUBJECT), t3: t3Both, now: () => NOW, rowThread: () => null }, 't-2', SUBJECT)
    expect(again).toEqual({ ok: true, bound: false })
  })

  it('without a row, an adopted record on a listed thread is the current thread', async () => {
    const { ledger, bind } = setup({ listed: ['t-1', 't-2'] })
    ledger.adopt('t-2', SUBJECT, NOW)
    expect(await bind('t-1')).toEqual({ ok: false, status: 409, reason: `${SUBJECT} already has the current thread t-2` })
  })

  it('without a row, a start record whose thread T3 lists late still holds the subject after the listed deadline', async () => {
    const { ledger, bind } = setup({ listed: ['t-1', 't-2'] })
    ledger.insertLaunch({ threadId: 't-2', subjectKey: SUBJECT, kind: 'start', commandId: 'c', branch: null, args: null, at: '2026-10-09T10:00:00.000Z' })
    expect(await bind('t-1')).toEqual({ ok: false, status: 409, reason: `${SUBJECT} already has the current thread t-2` })
  })
})
