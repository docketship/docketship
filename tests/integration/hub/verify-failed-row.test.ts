// docketship#4092 (reqts/policy-guards.md, "The picker shows the ceiling card, the verify-failed row"): over `GET /api/rows`, a thread row whose verify gate reads `failed` ships the verify-failed
// actions and, as its own fields, the command and the output tail the page prints.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type LedgerSnapshot } from '../../../src/core/model.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { iso, message, MIN, T0, THREAD, thread } from '../../helpers/runtime-fixtures.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const KEY = `story:${REPO}#5`
const auth = { Authorization: `Bearer ${TOKEN}` }
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const VERIFY = { cmd: 'pnpm typecheck', timeoutMs: 10 * MIN }
const STORY: MirrorIssue = {
  number: 5, title: 'Story 5', state: 'open', stateReason: null, body: '## Done when\n- [ ] it works\n', url: `https://github.com/${REPO}/issues/5`, updatedAt: iso(-60 * MIN), createdAt: iso(-120 * MIN),
  labels: [{ name: 'story' }, { name: 'approved' }], comments: [], parent: { number: 1, state: 'open', labels: ['epic'] },
}
const LAUNCH: LaunchRecord = { threadId: THREAD, subjectKey: KEY, kind: 'start', commandId: 'c1', attempts: 1, branch: null, createdAt: iso(-31 * MIN), attemptedAt: iso(-31 * MIN), sentAt: iso(-31 * MIN), step: 'thread', errorCode: null, errorText: null, dismissedAt: null }
const gate = (value: string): AutomationRecord => ({ threadId: THREAD, rule: 'verify-gate', key: 'm9', value, at: iso(-MIN) })

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

async function storyRow(value: string, more: AutomationRecord[] = []): Promise<PageRow> {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveIssues(REPO, [STORY], [STORY.number], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, META)
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const ended = { ...thread({ branch: 'story/5-x', messages: [message('m9', 'done.\nYOU CAN SETTLE THIS ISSUE NOW.')] }), machineId: 'beta', stale: false }
  const ledger: LedgerSnapshot = { launches: [LAUNCH], adopted: {}, snoozes: [], automation: [gate(value), ...more] }
  const app = createHubApp({
    token: TOKEN, version: '1', github: createHubGithub({ store: state, repos: [REPO] }),
    link: { ...link, list: async () => [ended as never] },
    rows: { now: () => new Date(T0), ledger: () => ledger, policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, verify: VERIFY } } }) },
  })
  const { server, base } = await listenHub(app)
  servers.push(server)
  const res = await fetch(`${base}/api/rows?$limit=100`, { headers: auth })
  expect(res.status).toBe(200)
  const row = ((await res.json()) as { data: PageRow[] }).data.find((r) => r.key === KEY)
  if (row === undefined) throw new Error('the story has no row')
  return row
}

describe('a thread row with a failed verify gate, over GET /api/rows', () => {
  it('ships the verify-failed actions with Open thread first, and the command and output tail as fields', async () => {
    const row = await storyRow('failed:def\nsrc/a.ts(1,1): error TS2345: bad\nTest Files  1 failed')
    expect(row.state.facts).toMatchObject({ kind: 'needs-owner', need: 'verify-failed', verify: { cmd: 'pnpm typecheck', why: 'failed', tail: 'src/a.ts(1,1): error TS2345: bad\nTest Files  1 failed' } })
    expect(row.presentation.label).toBe('Verify failed')
    expect(row.presentation.primary).toBe('open')
    // The hub's later layers add `reply`, `discuss` and the links; the verify-failed set adds these three, in this order.
    const ops = row.presentation.actions.map((a) => a.op)
    expect(ops.filter((op) => ['open', 'thread-on-this', 'close', 'start'].includes(op))).toEqual(['open', 'thread-on-this', 'close'])
  })

  it('ships the head the failed run was at and when the first output went to the thread', async () => {
    const sent: AutomationRecord = { threadId: THREAD, rule: 'verify-feedback', key: 'm8', value: null, at: iso(-5 * MIN) }
    const row = await storyRow('failed:8d21c0e9f\nboom', [sent])
    expect(row.state.facts).toMatchObject({ verify: { headSha: '8d21c0e9f', sentAt: iso(-5 * MIN) } })
  })

  it('names why a gate that never ran did not run, with an empty tail', async () => {
    const row = await storyRow('not-run:agent-offline')
    expect(row.state.facts).toMatchObject({ need: 'verify-failed', verify: { cmd: 'pnpm typecheck', why: 'agent-offline', tail: '' } })
  })
})
