// docketship#4536: pressing Send output on the deploy-wait card of a closed story records the output the post-merge run reads, over the hub's row text action.
// The card of a closed story (docketship#4481) carries the Run box; the press is an `answer-with-text` that launches an Answer thread and marks the story with a
// `docketship:run-output` comment, which the post-merge run reads before it counts a failed `post-deploy` item. The rig is tests/helpers/hub-rig.ts.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAutomationWriter, writableAutomationStore } from '../../../packages/hub/src/index.ts'
import type { AutomationRecord } from '../../../src/core/model.js'
import { awaitsRunOutput, runCommentText, runOutputText, type RunStep } from '../../../src/core/run-step.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import { fakeGitHub } from '../../helpers/fakes/github.js'
import { REPO, rig, stopRigs, verb, type Rig } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const SHA = 'f31b080'.padEnd(40, '0')
const STEP: RunStep = { when: { kind: 'after-merge', pr: 50, base: 'develop' }, where: { machine: 'beta', repo: REPO, ref: 'develop', dir: '.' }, command: 'pulumi up --stack dev', changes: 'one alarm' }
const OUTPUT = 'Resources: 3 updated'

const closedStory = (): MirrorIssue => ({
  ...{ number: 7, title: 'Story 7', state: 'open', stateReason: null, body: `## Done when\n- [ ] it works (7)\n`, url: `https://github.com/${REPO}/issues/7`, updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [], parent: { number: 1, state: 'open', labels: ['epic'] } },
  state: 'closed', stateReason: 'completed', closedAt: '2026-11-05T08:00:00Z',
  comments: [{ id: 1, body: runCommentText(STEP), createdAt: '2026-11-04T08:00:00Z' }],
})

const record = (rule: AutomationRecord['rule'], value: string | null, at: string): AutomationRecord => ({ threadId: `pr:${REPO}#50`, rule, key: SHA, value, at })
const waitingRecords = [record('post-merge-intent', JSON.stringify({ repo: REPO, pr: 50, repoDir: '/repo/app' }), '2026-11-06T11:00:00Z'), record('post-merge', null, '2026-11-06T11:01:00Z'), record('post-merge', 'waiting', '2026-11-06T11:02:00Z')]

async function seededRig(): Promise<{ r: Rig; writes: string[][] }> {
  const writes: string[][] = []
  const gh = fakeGitHub({ run: (args) => { if (args[0] === 'issue' && args[1] === 'comment') writes.push([...args]); return '' } })
  const r = await rig({ issues: [closedStory()], gh })
  const writer = createAutomationWriter(writableAutomationStore(r.raw))
  for (const [n, rec] of waitingRecords.entries()) await writer.record(`seed-${n}`, rec)
  return { r, writes }
}

interface CardRow { key: string; presentation?: { decision?: { deployWait?: { repo: string; pr: number; mergeSha: string; command: string } } } }

const rowOf = async (r: Rig): Promise<CardRow | undefined> => {
  const res = await fetch(`${r.hub.url}/api/rows?$limit=100`, { headers: { Authorization: 'Bearer test-token' } })
  const data = (await res.json()) as { data: CardRow[] }
  return data.data.find((row) => row.key === `story:${REPO}#7`)
}

describe('Send output on the deploy-wait card of a closed story', () => {
  it('sends the output to the thread and marks the story the post-merge run reads', async () => {
    const { r, writes } = await seededRig()
    await vi.waitFor(async () => {
      const row = await rowOf(r)
      expect(row?.presentation?.decision?.deployWait).toEqual({ repo: REPO, pr: 50, mergeSha: SHA, command: 'pulumi up --stack dev' })
    })
    expect(awaitsRunOutput([runCommentText(STEP)])).toBe(true)
    const res = await verb(r, 7, 'answer-with-text', { text: runOutputText(STEP, OUTPUT) })
    expect(res.status).toBe(200)
    const launches = r.machines.beta?.launches ?? []
    expect(launches).toHaveLength(1)
    expect(launches[0]?.brief).toContain(OUTPUT)
    await vi.waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]?.slice(0, 6)).toEqual(['issue', 'comment', '7', '--repo', REPO, '--body'])
    expect(writes[0]?.[6]).toMatch(/^<!-- docketship:run-output -->\n/)
    expect(writes[0]?.[6]).not.toContain(OUTPUT)
    expect(awaitsRunOutput([runCommentText(STEP), writes[0]![6]!])).toBe(false)
  })
})
