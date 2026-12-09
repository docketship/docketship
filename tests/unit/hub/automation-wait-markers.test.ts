// docketship#4459: the wait-marker, restart and ready-marker functions the hub's settle and github classes call (packages/hub/src/automation/perform.ts).
// The cases come from the deleted bridge-runtime tests (tests/unit/shell/runtime-wait-markers.test.ts), now over the live functions and real derived rows.
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_REPO_POLICY, NO_STORIES_HEADING, type AutomationAction, type IssueFacts, type Row, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import { statusCommentText, storyMarkerOf } from '../../../src/producer/common/status-comment.js'
import { markSettledStoryReady, restartExternalWaits, writeExternalWaitMarker } from '../../../packages/hub/src/automation/perform.js'
import { fakeGitHub } from '../../helpers/fakes/github.js'
import { testRowFeed } from '../../helpers/hub-row-feed.js'
import { iso, issue, message, REPO, STORY, T0, THREAD, thread } from '../../helpers/runtime-fixtures.js'

/** A fake `gh` over one story issue: serves the live body and comments, records each status write, and can fail. */
function githubWait() {
  let body = ''
  let writes = 0
  let fail = false
  const comments: Array<{ login: string; createdAt: string; isBot?: boolean }> = []
  const run = fakeGitHub({ run: async (args) => {
    if (fail) throw new Error('GitHub unavailable')
    if (args.includes('--jq') && args.includes('{body,state,state_reason}')) return JSON.stringify({ body: '', state: liveState, state_reason: null })
    if (args.includes('--paginate')) {
      return [
        ...(body ? [{ id: 1, body }] : []),
        ...comments.map((c, i) => ({ id: i + 2, body: 'reply', user: c.login, userType: c.isBot ? 'Bot' : 'User', createdAt: c.createdAt })),
      ].map((c) => JSON.stringify(c)).join('\n')
    }
    const arg = args.find((a) => a.startsWith('body='))
    if (arg !== undefined) { writes += 1; body = arg.slice(5); return '{}' }
    throw new Error(`unexpected gh call ${args.join(' ')}`)
  } })
  let liveState = 'open'
  const marker = (): IssueFacts['marker'] => {
    const parsed = storyMarkerOf('', body ? [body] : [])
    return parsed.kind === 'valid'
      ? { status: parsed.status, rawStatus: parsed.rawStatus, reason: parsed.reason, until: parsed.until, confirmedAt: parsed.confirmedAt ?? null, ...(parsed.refs === undefined ? {} : { refs: parsed.refs }) } as IssueFacts['marker']
      : null
  }
  const recent = () => comments.slice(-3).map((c) => ({ login: c.login, createdAt: c.createdAt, isBot: c.isBot === true }))
  return { run, comments, recent, marker, writes: () => writes, fail: (v: boolean) => { fail = v }, replace: (text: string) => { body = text }, close: () => { liveState = 'closed' } }
}

const EMPTY = { launches: [], adopted: {}, snoozes: [], automation: [] }

/** The rows derived from `issues` and `threads`, the way the hub's row feed derives them. */
async function rowsOf(issues: IssueFacts[], threads: ThreadFacts[]): Promise<(key: string) => Row | undefined> {
  const feed = testRowFeed({
    github: () => ({ issues, prs: [], envs: [], problem: null }),
    threads: () => threads,
    ledger: () => EMPTY,
    policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }),
  }, () => new Date(T0))
  await feed.settle()
  return feed.rowOf
}

const settleBlocked = (subject = STORY, threadId = THREAD): AutomationAction => ({ rule: 'settle-blocked', subject, threadId })
const waiting = (text: string): ThreadFacts => thread({ messages: [message('wait', text)] })

describe('writeExternalWaitMarker', () => {
  const io = (gh: ReturnType<typeof githubWait>, warn: (m: string) => void = () => undefined) => ({ gh: gh.run, now: () => new Date(T0), warn })

  it('writes the blocked marker with the person named and says the thread may settle', async () => {
    const gh = githubWait()
    const threads = [waiting('WAITING ON PERSON @Kiya-Rah: reply')]
    const row = (await rowsOf([issue()], threads))(STORY)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(), issue())).toBe(true)
    expect(gh.writes()).toBe(1)
    expect(gh.marker()).toMatchObject({ status: 'blocked', reason: expect.stringContaining('@Kiya-Rah') })
  })

  it('writes a date wait with its date', async () => {
    const gh = githubWait()
    const row = (await rowsOf([issue()], [waiting('WAITING ON UNTIL 2026-10-11: try again')]))(STORY)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(), issue())).toBe(true)
    expect(gh.marker()).toMatchObject({ status: 'blocked', reason: expect.stringContaining('2026-10-11') })
  })

  it('writes the refs of a close-trigger merge wait', async () => {
    const gh = githubWait()
    const row = (await rowsOf([issue()], [waiting('WAITING ON MERGE #7: another story')]))(STORY)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(), issue())).toBe(true)
    expect(gh.marker()).toMatchObject({ status: 'blocked', refs: [`${REPO}#7`] })
  })

  it('writes the child refs of an epic waiting on its filed children', async () => {
    const gh = githubWait()
    const key = `epic:${REPO}#1`
    const epic = issue({ key, number: 1, kind: 'epic', children: [{ ref: `${REPO}#5`, state: 'open' }, { ref: `${REPO}#6`, state: 'open' }], epicChildren: { problems: [] } } as Partial<IssueFacts>)
    const threadId = threadIdFor(key, 'epic')
    const row = (await rowsOf([epic], [thread({ threadId, messages: [message('epic-wait', 'WAITING ON #children')] })]))(key)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(key, threadId), epic)).toBe(true)
    expect(gh.marker()).toMatchObject({ status: 'blocked', refs: [`${REPO}#5`, `${REPO}#6`], reason: expect.stringContaining('#children') })
  })

  // docketship#4615: a missing ## Stories heading blocks nothing, so the marker writes like on a clean epic.
  it('writes the marker for an epic whose only child problem is a missing ## Stories heading', async () => {
    const gh = githubWait()
    const key = `epic:${REPO}#1`
    const epic = issue({ key, number: 1, kind: 'epic', children: [{ ref: `${REPO}#5`, state: 'open' }], epicChildren: { problems: [NO_STORIES_HEADING] } } as Partial<IssueFacts>)
    const threadId = threadIdFor(key, 'epic')
    const row = (await rowsOf([epic], [thread({ threadId, messages: [message('epic-wait', 'WAITING ON #children')] })]))(key)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(key, threadId), epic)).toBe(true)
    expect(gh.marker()).toMatchObject({ status: 'blocked', refs: [`${REPO}#5`] })
  })

  // The row of an epic with a problem child never reaches `settle-blocked` (`due()` names the problem in the row instead), so these hand the function the clean epic's row and the snapshot issue the guard reads.
  it.each([
    ['a child that is not linked as a sub-issue', { problems: ['#6 is not linked as a sub-issue'] }],
    ['a child with no Done-when heading', { problems: ['#5 has no ## Done when heading'] }],
  ])('refuses an epic with %s', async (_name, epicChildren) => {
    const gh = githubWait()
    const key = `epic:${REPO}#1`
    const children = [{ ref: `${REPO}#5`, state: 'open' as const }]
    const clean = issue({ key, number: 1, kind: 'epic', children, epicChildren: { problems: [] } } as Partial<IssueFacts>)
    const problem = issue({ key, number: 1, kind: 'epic', children, epicChildren } as Partial<IssueFacts>)
    const threadId = threadIdFor(key, 'epic')
    const row = (await rowsOf([clean], [thread({ threadId, messages: [message('epic-wait', 'WAITING ON #children')] })]))(key)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(key, threadId), problem)).toBe(false)
    expect(gh.writes()).toBe(0)
  })

  it('refuses an epic with no children', async () => {
    const gh = githubWait()
    const key = `epic:${REPO}#1`
    const clean = issue({ key, number: 1, kind: 'epic', children: [{ ref: `${REPO}#5`, state: 'open' }], epicChildren: { problems: [] } } as Partial<IssueFacts>)
    const threadId = threadIdFor(key, 'epic')
    const row = (await rowsOf([clean], [thread({ threadId, messages: [message('epic-wait', 'WAITING ON #children')] })]))(key)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(key, threadId), { ...clean, children: [] })).toBe(false)
    expect(gh.writes()).toBe(0)
  })

  it('refuses a wait on the repository bot', async () => {
    const gh = githubWait()
    const row = (await rowsOf([issue()], [waiting('WAITING ON PERSON @docketship[bot]: reply')]))(STORY)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(), issue())).toBe(false)
    expect(gh.writes()).toBe(0)
  })

  it('refuses and warns when the marker cannot be written, then succeeds once GitHub is back', async () => {
    const gh = githubWait()
    const warn = vi.fn<(message: string) => void>()
    const row = (await rowsOf([issue()], [waiting('WAITING ON PERSON @alice: reply')]))(STORY)
    gh.fail(true)
    expect(await writeExternalWaitMarker(io(gh, warn), row, settleBlocked(), issue())).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('wait marker failed'))
    gh.fail(false)
    expect(await writeExternalWaitMarker(io(gh, warn), row, settleBlocked(), issue())).toBe(true)
  })

  it('refuses when the story has no snapshot issue', async () => {
    const gh = githubWait()
    const row = (await rowsOf([issue()], [waiting('WAITING ON PERSON @alice: reply')]))(STORY)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(), undefined)).toBe(false)
  })

  it('refuses when the live issue is closed', async () => {
    const gh = githubWait()
    gh.close()
    const row = (await rowsOf([issue()], [waiting('WAITING ON PERSON @alice: reply')]))(STORY)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(), issue())).toBe(false)
    expect(gh.writes()).toBe(0)
  })

  it('does not overwrite a newer human status the snapshot does not hold', async () => {
    const gh = githubWait()
    gh.replace(statusCommentText({ status: 'needs-input', reason: 'human edit' }))
    const row = (await rowsOf([issue()], [waiting('WAITING ON PERSON @alice: reply')]))(STORY)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(), issue())).toBe(false)
    expect(gh.marker()).toMatchObject({ status: 'needs-input', reason: 'human edit' })
    expect(gh.writes()).toBe(0)
  })

  it('writes nothing a second time when the live marker already records the wait', async () => {
    const gh = githubWait()
    const row = (await rowsOf([issue()], [waiting('WAITING ON PERSON @alice: reply')]))(STORY)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(), issue())).toBe(true)
    // The marker's confirmedAt is only set by the hub's own write; the second call reads a marker that now equals the wait.
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(), issue({ marker: gh.marker() }))).toBe(true)
    expect(gh.writes()).toBe(1)
  })

  it('lets a thread with no wait settle without reading GitHub', async () => {
    const gh = githubWait()
    const row = (await rowsOf([issue()], [waiting('Done.')]))(STORY)
    expect(await writeExternalWaitMarker(io(gh), row, settleBlocked(), issue())).toBe(true)
    expect(gh.writes()).toBe(0)
  })

  it('writes no marker for a rule other than settle-blocked', async () => {
    const gh = githubWait()
    const row = (await rowsOf([issue()], [waiting('WAITING ON PERSON @alice: reply')]))(STORY)
    expect(await writeExternalWaitMarker(io(gh), row, { rule: 'settle-superseded', subject: STORY, threadId: THREAD }, issue())).toBe(true)
    expect(gh.writes()).toBe(0)
  })
})

describe('restartExternalWaits', () => {
  const NOW = new Date(T0)

  /** The story's idle row for a blocked marker `gh` holds, settled thread included. */
  async function blockedStory(gh: ReturnType<typeof githubWait>, text: string, over: Partial<IssueFacts> = {}) {
    const first = waiting(text)
    const row0 = (await rowsOf([issue()], [first]))(STORY)
    expect(await writeExternalWaitMarker({ gh: gh.run, now: () => new Date(T0 - 1000), warn: () => undefined }, row0, settleBlocked(), issue())).toBe(true)
    const settled = { ...first, settledAt: iso(-500) }
    const issues = (): IssueFacts[] => [issue({ marker: gh.marker(), ...over })]
    return { settled, issues }
  }

  const restart = async (gh: ReturnType<typeof githubWait>, issues: IssueFacts[], threads: ThreadFacts[], now = NOW, passed = new Map<string, ReadonlySet<string>>(), warn: (m: string) => void = () => undefined) => {
    const rowOf = await rowsOf(issues, threads)
    await restartExternalWaits({ row: rowOf, waitGh: gh.run, warn }, { issues, prs: [], envs: [], problem: null }, { problem: null }, now, passed)
  }

  it('makes a PERSON wait ready once, and only for a newer comment of the named human', async () => {
    const gh = githubWait()
    const { settled, issues } = await blockedStory(gh, 'WAITING ON PERSON @Kiya-Rah: reply')
    expect(gh.writes()).toBe(1)
    // An older comment of the person, a newer comment of someone else and a newer comment of a bot do not restart it.
    gh.comments.push({ login: 'Kiya-Rah', createdAt: iso(-2000) }, { login: 'other', createdAt: iso(1) }, { login: 'Kiya-Rah', createdAt: iso(2), isBot: true })
    await restart(gh, issues().map((i) => ({ ...i, recentComments: gh.recent() })), [settled])
    expect(gh.marker()?.status).toBe('blocked')
    expect(gh.writes()).toBe(1)
    gh.comments.push({ login: 'kiya-rah', createdAt: iso(3) })
    await restart(gh, issues().map((i) => ({ ...i, recentComments: gh.recent() })), [settled])
    expect(gh.marker()?.status).toBe('ready')
    expect(gh.writes()).toBe(2)
    // The marker now reads ready, so a later pass writes nothing.
    await restart(gh, issues().map((i) => ({ ...i, recentComments: gh.recent() })), [settled])
    expect(gh.writes()).toBe(2)
  })

  it('does not restart a PERSON wait when the live comments no longer hold the reply the snapshot shows', async () => {
    const gh = githubWait()
    const { settled, issues } = await blockedStory(gh, 'WAITING ON PERSON @alice: reply')
    await restart(gh, issues().map((i) => ({ ...i, recentComments: [{ login: 'alice', createdAt: iso(2), isBot: false }] })), [settled])
    expect(gh.marker()?.status).toBe('blocked')
    expect(gh.writes()).toBe(1)
  })

  it('makes a date wait ready on the first pass after its date, not before', async () => {
    const gh = githubWait()
    const { settled, issues } = await blockedStory(gh, 'WAITING ON UNTIL 2026-10-11: try again')
    await restart(gh, issues(), [settled], new Date(2026, 9, 10, 23, 0, 0))
    expect(gh.writes()).toBe(1)
    await restart(gh, issues(), [settled], new Date(2026, 9, 12, 0, 0, 0))
    expect(gh.marker()?.status).toBe('ready')
    expect(gh.writes()).toBe(2)
  })

  it('makes a merge-ref wait ready once the named ref closes, not another ref and not an unknown state', async () => {
    const gh = githubWait()
    const dependency = (state: 'open' | 'closed' | 'unknown', ref = `${REPO}#7`) => ({ ref, state })
    const { settled, issues } = await blockedStory(gh, 'WAITING ON #7: another story')
    await restart(gh, issues().map((i) => ({ ...i, markerRefs: [dependency('open'), dependency('closed', `${REPO}#8`)] })), [settled])
    expect(gh.writes()).toBe(1)
    await restart(gh, issues().map((i) => ({ ...i, markerRefs: [dependency('unknown')] })), [settled])
    expect(gh.writes()).toBe(1)
    await restart(gh, issues().map((i) => ({ ...i, markerRefs: [dependency('closed')] })), [settled])
    expect(gh.marker()?.status).toBe('ready')
    expect(gh.writes()).toBe(2)
  })

  it('makes a merge-ref wait ready when the shared checks of the ref passed for the story', async () => {
    const gh = githubWait()
    const { settled, issues } = await blockedStory(gh, 'WAITING ON MERGE #7: the parser story')
    await restart(gh, issues(), [settled], NOW, new Map([[`${REPO}#7`.toLowerCase(), new Set([STORY])]]))
    expect(gh.marker()?.status).toBe('ready')
  })

  it('restarts nothing while GitHub or T3 reports a problem', async () => {
    const gh = githubWait()
    const { settled, issues } = await blockedStory(gh, 'WAITING ON UNTIL 2026-10-11: try again')
    const rowOf = await rowsOf(issues(), [settled])
    const later = new Date(2026, 9, 12)
    await restartExternalWaits({ row: rowOf, waitGh: gh.run, warn: () => undefined }, { issues: issues(), prs: [], envs: [], problem: { kind: 'gh-down' } as never }, { problem: null }, later)
    await restartExternalWaits({ row: rowOf, waitGh: gh.run, warn: () => undefined }, { issues: issues(), prs: [], envs: [], problem: null }, { problem: { kind: 't3-db-locked' } as never }, later)
    expect(gh.writes()).toBe(1)
  })

  it('warns and moves to the next story when a live read fails', async () => {
    const gh = githubWait()
    const warn = vi.fn<(message: string) => void>()
    const { settled, issues } = await blockedStory(gh, 'WAITING ON UNTIL 2026-10-11: try again')
    gh.fail(true)
    await restart(gh, issues(), [settled], new Date(2026, 9, 12), new Map(), warn)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('wait restart failed'))
  })
})

describe('markSettledStoryReady', () => {
  const io = (gh: ReturnType<typeof githubWait>, warn: (m: string) => void = () => undefined) => ({ gh: gh.run, now: () => new Date(T0), warn })
  const active = { status: 'active' as const, rawStatus: 'active', reason: null, until: null, confirmedAt: null }

  it('writes ready over an active marker the snapshot and the live issue agree on', async () => {
    const gh = githubWait()
    gh.replace(statusCommentText({ status: 'active' }))
    expect(await markSettledStoryReady(io(gh), issue({ marker: active }), 'settled')).toBe('written')
    expect(gh.marker()).toMatchObject({ status: 'ready', reason: 'settled' })
  })

  it.each([
    ['no snapshot issue', undefined],
    ['a story whose marker is not active', issue({ marker: { ...active, status: 'blocked' as never, rawStatus: 'blocked' } })],
    ['a closed story', issue({ marker: active, state: 'closed', stateReason: 'completed' })],
    ['an epic', issue({ marker: active, kind: 'epic' })],
  ])('skips %s', async (_name, snapshot) => {
    const gh = githubWait()
    gh.replace(statusCommentText({ status: 'active' }))
    expect(await markSettledStoryReady(io(gh), snapshot, 'settled')).toBe('skipped')
    expect(gh.writes()).toBe(0)
  })

  it('skips when somebody wrote the live marker after the snapshot', async () => {
    const gh = githubWait()
    gh.replace(statusCommentText({ status: 'needs-input', reason: 'human edit' }))
    expect(await markSettledStoryReady(io(gh), issue({ marker: active }), 'settled')).toBe('skipped')
    expect(gh.marker()).toMatchObject({ status: 'needs-input' })
  })

  it('warns and reports failed when GitHub cannot be read', async () => {
    const gh = githubWait()
    const warn = vi.fn<(message: string) => void>()
    gh.fail(true)
    expect(await markSettledStoryReady(io(gh, warn), issue({ marker: active }), 'settled')).toBe('failed')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ready marker failed'))
  })
})
