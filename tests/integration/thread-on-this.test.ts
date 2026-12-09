// INBOX-11 (reqts/thread-on-this.md): the thread-on-this launcher starts a thread on any row, writes thread -> subject before the launch, and later threads see the settled ones as history.
// docketship#2273: these tests call the launcher on the row's action target. The hub's thread-on-this verb builds its brief with no thread history and writes no thread -> subject record,
// so the history tests have no hub equivalent yet; the hub's 404 for an unknown row is covered by tests/integration/hub/row-thread-verbs.test.ts.
import { mkdirSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { openSnapshotStore } from '../../src/producer/runtime/storage.js'
import { actionTargetOfRow } from '../../packages/hub/src/rows/action-target.js'
import { createThreadOnThis } from '../../src/launch/runners.js'
import { createThreadContext, type SettledThread } from '../helpers/thread-context.js'
import type { T3Shell } from '../../src/t3/client.js'
import type { LaunchThreadInput } from '../../src/t3/rpc.js'
import type { GitRunner } from '../../src/launch/worktree.js'
import { issueFacts, prSnapshot, rowFeed } from '../helpers/row-feed.js'
import { testConfig } from '../helpers/config.js'
import { tmpDir } from '../helpers/tmp.js'
import { fakeT3 } from '../helpers/fakes/t3.js'

const SETTINGS = { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access' as const, interactionMode: 'plan' as const }

function setup(opts: { missingT3?: boolean } = {}) {
  const root = tmpDir('thread-on-this-')
  const REPO = 'example-owner/docketship'
  const storyFacts = issueFacts(REPO, 30, { title: 'Every row offers Thread on this', closingPrs: [{ repo: REPO, number: 91, url: `https://github.com/${REPO}/pull/91` }] })
  const prFacts = prSnapshot(REPO, 91, { title: 'feat: thread on this', baseRef: 'develop', closes: [storyFacts.key] })
  const github = { issues: [storyFacts], prs: [prFacts], envs: [], problem: null }
  const feed = rowFeed({ issues: [storyFacts], prs: [prFacts], projects: [{ dir: root, repo: REPO }] })
  const storyRow = feed.automation.row(storyFacts.key)
  const prRow = feed.automation.row(prFacts.key)
  if (storyRow === undefined || prRow === undefined) throw new Error('a row is missing')
  const story = actionTargetOfRow(storyRow, { project: root, github })
  const pr = actionTargetOfRow(prRow, { project: root, github })
  const config = testConfig(testConfig({
    t3Url: 'http://127.0.0.1:3773',
    registryPath: '/nonexistent',
    stateDir: '/nonexistent',
    port: 8974,
    default: SETTINGS,
    workGraph: false,
  }))
  // T3's settled threads, newest settle first; `missingT3` stands for a T3 database that cannot be read.
  const settled: SettledThread[] = []
  const settle = (threadId: string, title: string, finalText: string) => {
    settled.unshift({ threadId, title, finalText })
  }
  const picker = openSnapshotStore(':memory:')
  const threads = createThreadContext(picker, { settledThreads: (ids) => (opts.missingT3 === true ? null : settled.filter((t) => ids.includes(t.threadId))) })

  const launched: LaunchThreadInput[] = []
  const subjectsAtLaunch: unknown[] = []
  const listed: T3Shell['threads'] = []
  const { t3 } = fakeT3({
    shell: async () => ({ projects: [{ id: 'proj-1', workspaceRoot: root }], threads: listed }),
    launchThread: async (input) => {
      // INBOX-11: thread_subject is written before this call.
      try {
        subjectsAtLaunch.push(picker.prepare('SELECT subject_key FROM thread_subject WHERE thread_id = ?').get(input.threadId))
      } catch {
        subjectsAtLaunch.push(null) // picker.db closed by a test
      }
      launched.push(input)
      listed.push({ id: input.threadId, projectId: input.projectId, worktreePath: input.worktreePath ?? null, settledAt: '2026-10-08T11:00:00Z' })
      return { threadId: input.threadId }
    },
  })
  const git: GitRunner = {
    runSync() { throw new Error('scripted run() only') },
    async run(args) {
      if (args[0] === 'show-ref' || args[0] === 'symbolic-ref') throw new Error('git failed')
      return { stdout: args[0] === 'rev-parse' ? 'main\n' : '', stderr: '' }
    },
  }
  let n = 0
  const threadOnOption = createThreadOnThis({ t3, config, git, newId: () => `id-${++n}`, now: () => '2026-10-08T12:00:00.000Z', sleep: async () => undefined, threads }, 'thread')
  mkdirSync(root, { recursive: true })
  const post = (target: typeof story) => threadOnOption(target)
  return { post, launched, subjectsAtLaunch, settle, story, pr, picker, threadOnOption, feed, prFacts }
}

describe('the thread-on-this launcher', () => {
  it('sends a PR row message whose neighbors list its closed issues and base branch', async () => {
    const { threadOnOption, launched, pr } = setup()
    await threadOnOption(pr)
    const text = launched[0]?.text ?? ''
    expect(text).toContain('Closes: example-owner/docketship#30 "Every row offers Thread on this"')
    expect(text).toContain('Base branch: develop')
    expect(text).toContain('Subject: pr pr:example-owner/docketship#91')
  })

  it('writes thread -> subject key before the launch call', async () => {
    const { post, subjectsAtLaunch, story } = setup()
    await post(story)
    expect(subjectsAtLaunch).toEqual([{ subject_key: 'story:example-owner/docketship#30' }])
  })

  it('lists a thread started from a row in that row history once it settles', async () => {
    const { post, launched, settle, story } = setup()
    const { threadId } = await post(story)
    expect(launched[0]?.text).toContain('History: no settled threads')
    // The thread id is the one docketship assigned before the T3 call, and it is the id the history reads back.
    expect(threadId).toBe(launched[0]?.threadId)
    expect(threadId).toMatch(/^dk\./)
    settle(threadId, 'first look at the row', 'Found the route; nothing left to do.')
    await post(story)
    const second = launched[1]?.text ?? ''
    // #336: a dk. thread id runs past 48 bytes, and the history line prints it whole so the thread can be opened.
    expect(threadId.length).toBeGreaterThan(48)
    expect(second).toContain(`- ${threadId} "first look at the row": Found the route; nothing left to do.`)
  })

  it('offers thread-on-this on a PR row and launches a thread on it', async () => {
    const { post, launched, pr, feed, prFacts } = setup()
    expect(feed.automation.row(prFacts.key)?.presentation.actions.map((a) => a.op)).toContain('thread-on-this')
    await post(pr)
    expect(launched).toHaveLength(1)
    expect(launched[0]?.text).toContain('Subject: pr pr:example-owner/docketship#91')
  })

  it('launches and says history is unavailable when picker.db is closed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { post, launched, picker, story } = setup()
    picker.close()
    await post(story)
    expect(launched).toHaveLength(1)
    expect(launched[0]?.text).toContain('History unavailable: ')
    expect(launched[0]?.text).not.toContain('no settled threads')
    expect(warn.mock.calls.some((c) => String(c[0]).includes('thread history'))).toBe(true)
    warn.mockRestore()
  })

  it('says history is unavailable, not empty, when the T3 database is unreadable', async () => {
    const { post, launched, story } = setup({ missingT3: true })
    await post(story) // records a thread, so the second call has ids to look up
    await post(story)
    expect(launched[1]?.text).toContain('History unavailable: ')
    expect(launched[1]?.text).not.toContain('no settled threads')
  })
})
