// docketship#2341: a started hub wires the replay endpoint to its own sources: the shared ledger (adopted and automation records), the shared row log and the held threads.
// The store is in memory; no test reaches Redis, `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { createStateThreadStore } from '../../../packages/hub/src/index.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { createRowLog } from '../../../packages/hub/src/rows/row-log.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

const KEY = 'story:acme/app#7'
const THREAD = 'thread-7'
const at = (clock: string): string => `2026-11-07T12:${clock}Z`

const hubs: RunningHub[] = []
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.stop()
})

describe('a started hub serves the replay of a thread from its own sources', () => {
  it('joins the adopted subject, its row log and the automation record and the held thread', async () => {
    const raw = createMemoryStateStore()
    const bridgeLog = createRowLog(raw, () => at('00:00.000'), 'alpha')
    bridgeLog.recordAction('acme/app#7', { op: 'start', requestId: 'req-1', actor: 'james', durationMs: 5, outcome: 'accepted', httpStatus: 202 }, at('00:01.000'))
    await bridgeLog.flush()
    await raw.putRecords('adopted', { [THREAD]: KEY })
    await raw.putRecords('automation', { 'cmd-1': { threadId: THREAD, rule: 'nudge', key: 'm1', value: null, at: at('00:02.000'), messageId: 'm1', status: 'sent', attempts: 1, commandId: 'cmd-1' } })
    const held = { threadId: THREAD, title: 't', projectId: 'p', createdAt: at('00:00.000'), updatedAt: at('00:04.000'), settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null, runs: [], messages: [{ id: 'm1', role: 'assistant' as const, createdAt: at('00:04.000'), text: 'done', streaming: false, createdBy: null }], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null }
    await createStateThreadStore(withKeyPrefix(raw)).replace('m1', { bootId: 'b', lastSeq: 1, stale: false, threads: [held] })
    const hub = await startHubServer({ port: 0, token: 't', version: 'test', store: raw, repos: () => [], log: () => undefined, ledgerPollMs: 20 })
    hubs.push(hub)
    const auth = { Authorization: 'Bearer t' }
    // The ledger refreshes on a poll; the first read may come before it holds the seeded records.
    let kinds: string[] = []
    for (let tries = 0; tries < 100 && kinds.length < 3; tries += 1) {
      const res = await fetch(`${hub.url}/api/threads/${THREAD}/replay`, { headers: auth })
      expect(res.status).toBe(200)
      kinds = ((await res.json()) as Array<{ source: string; kind: string }>).map((item) => `${item.source} ${item.kind}`)
      if (kinds.length < 3) await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(kinds).toEqual(['rowlog action.attempt', 'automation rule.nudge', 't3 message.assistant'])
    expect((await fetch(`${hub.url}/api/threads/nobody/replay`, { headers: auth })).status).toBe(404)
  })
})
