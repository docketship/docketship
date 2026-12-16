// docketship#4808: a red PR whose one `not-listed` relaunch also fails `not-listed` launches nothing more, so its Fix note says so and `fix-clear` leaves it out of the rows a Fix thread can clear.
// The hub derives the row from a launch T3 never listed, and `fix-clear` reads that hub over HTTP. No test spawns `gh` or reaches T3.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type SubjectKey } from '../../../src/core/model.js'
import { classifyFixNote } from '../../../src/core/red-card.js'
import { runFixClear } from '../../../src/cli/commands/fix-clear-cli.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { threadIdFor } from '../../../src/launch/ids.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = new Date('2026-11-05T12:00:00.000Z')
const KEY: SubjectKey = `pr:${REPO}#40`
const SHA = 'a'.repeat(40)
const iso = (time: string): string => `2026-11-05T${time}:00.000Z`

const PR: MirrorPr = {
  number: 40, title: 'feat: hub rows', state: 'open', draft: false, baseRef: 'develop', headRef: 'story/40-hub-rows', headSha: SHA, updatedAt: '2026-11-04T09:00:00Z',
  url: `https://github.com/${REPO}/pull/40`, merged: false, mergeable: true, reviewDecision: null, checks: 'failure', closes: [], labels: [], files: ['src/a.ts'], filesTruncated: false, additions: 1, deletions: 1,
} as MirrorPr

const record = (rule: AutomationRecord['rule'], time: string, value: string | null = null): AutomationRecord => ({ threadId: KEY, rule, key: SHA, value, at: iso(time) })
/** The Fix launch whose last attempt, at `time`, T3 never listed: past the unsent deadline the row reads busy on `failed: not-listed`. */
const lost = (time: string, attempts: number): LaunchRecord => ({
  threadId: threadIdFor(KEY, 'cccccccc-cccc-4ccc-8ccc-000000000009'), subjectKey: KEY, kind: 'fix', commandId: 'cccccccc-cccc-4ccc-8ccc-000000000090', attempts, branch: null, args: {},
  createdAt: iso(time), attemptedAt: iso(time), sentAt: iso(time), step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
})

/** The first Fix, then its one relaunch. */
const relaunched = [record('fix', '09:00'), record('fix-relaunch', '10:00'), record('fix', '10:00')]
/** A head that spent its relaunch on an earlier Fix, then sent the escalated Fix. */
const escalated = [...relaunched, record('fix-escalated', '10:40')]
/** The escalated Fix's own relaunch. */
const escalatedRelaunched = [...escalated, record('fix-relaunch', '11:10', 'escalated'), record('fix', '11:10')]

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

/** A hub that computes its own Fix notes (the fix path on, one agent connected) over one red PR and its Fix ledger. */
async function hub(automation: AutomationRecord[], launch: LaunchRecord): Promise<string> {
  const state = createMemoryStateStore()
  const mirrorStore = createStateStoreMirrorStore({ store: state })
  await mirrorStore.savePrs(REPO, [PR], [PR.number], [])
  await mirrorStore.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const github = createHubGithub({ store: state, repos: [REPO] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({
    token: TOKEN, version: '1', github, link: { ...link, connected: () => ['m1'] },
    rows: {
      now: () => NOW,
      fixPath: true,
      ledger: () => ({ launches: [launch], snoozes: [], automation, adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 2, labels: ['approved'] } } } }),
    },
  })
  const { server, base } = await listenHub(app)
  servers.push(server)
  return base
}

async function prRowOf(base: string): Promise<PageRow> {
  const res = await fetch(`${base}/api/rows?%24limit=100`, { headers: { authorization: `Bearer ${TOKEN}` } })
  const row = ((await res.json()) as { data: PageRow[] }).data.find((candidate) => candidate.key === KEY)
  expect(row, KEY).toBeDefined()
  return row as PageRow
}

async function fixClear(base: string): Promise<{ code: number; out: string }> {
  const out: string[] = []
  const code = await runFixClear([REPO], {
    fetch, now: () => NOW, hub: { url: base, token: TOKEN }, out: (text) => void out.push(text), err: (text) => void out.push(text),
    gh: { runSync: () => ({ stdout: JSON.stringify(Array.from({ length: 25 }, (_, i) => ({ number: i + 1 }))), stderr: '' }) },
  })
  return { code, out: out.join('') }
}

/** Every case serves the same shape of row: red, busy on a Fix launch T3 never listed, in the Fix section. */
async function servedRow(base: string): Promise<PageRow> {
  const row = await prRowOf(base)
  expect(row.state).toMatchObject({ kind: 'busy', work: { kind: 'failed', why: 'not-listed' }, facts: { kind: 'red', why: ['checks'] } })
  expect(row.presentation).toMatchObject({ section: 'needs-you', need: 'fix' })
  return row
}

describe('a not-listed Fix whose relaunch is spent', () => {
  it.each([
    ['the first Fix, 30 minutes after the second failure', relaunched, lost('10:00', 2)],
    ['the first Fix, minutes after the second failure', [record('fix', '09:00'), record('fix-relaunch', '11:50'), record('fix', '11:50')], lost('11:50', 2)],
    ['the escalated Fix', escalatedRelaunched, lost('11:10', 2)],
  ])('reads a gated Fix note and leaves the fix-clear count: %s', async (_name, automation, launch) => {
    const base = await hub(automation, launch)
    const row = await servedRow(base)
    expect(fixNoteText(row.fixNote ?? '')).toBe('Fix thread is not listed in T3 after its relaunch')
    expect(classifyFixNote(row.fixNote)).toEqual({ kind: 'relaunch-lost', note: 'Fix thread is not listed in T3 after its relaunch', cause: 'not-listed' })
    const run = await fixClear(base)
    expect(run.out).toContain('Fix rows a Fix thread can clear: 0')
    expect(run.out).toContain('Fix rows gated on a person or the launch cap, not counted: 1')
    expect(run.code).toBe(0)
  })
})

describe('a not-listed Fix whose relaunch is unspent', () => {
  it.each([
    ['the first Fix, inside the 30-minute pause', [record('fix', '11:50')], lost('11:50', 1)],
    ['the first Fix, with its relaunch due', [record('fix', '10:00')], lost('10:00', 1)],
    ['the escalated Fix, inside the pause, after the head spent its other relaunch', escalated, lost('11:40', 1)],
    ['the escalated Fix, with its relaunch due', escalated, lost('10:40', 1)],
  ])('reads no Fix note and stays in the fix-clear count: %s', async (_name, automation, launch) => {
    const base = await hub(automation, launch)
    expect((await servedRow(base)).fixNote).toBeNull()
    const run = await fixClear(base)
    expect(run.out).toContain('Fix rows a Fix thread can clear: 1')
    expect(run.code).toBe(1)
  })
})
