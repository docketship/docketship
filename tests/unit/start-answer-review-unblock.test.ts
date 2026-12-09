import { describe, expect, it, vi } from 'vitest'
import type { ActionTarget as WorkOption } from '../../packages/hub/src/rows/action-target.js'
import { subjectKey } from '../../src/templates/context-bundle.js'
import { reviewMessage, unblockMessage } from '../../src/templates/briefs.js'
import { createReviewer } from '../../src/launch/runners.js'
import type { LaunchThreadInput } from '../../src/t3/rpc.js'
import type { GitRunner } from '../../src/launch/worktree.js'
import { option, config, t3Of, fakeGit, starter, firstLaunch, subjectInId, reviewer, unblocker, answerer, issueOption, blockedOption } from '../helpers/start-fixtures.js'

describe('createAnswerer', () => {
  it('starts the turn with a message listing the option questions in order', async () => {
    const { t3, launched } = t3Of()
    const result = await answerer(t3)({ ...option, questions: ['q1', 'q2'] })
    const launch = firstLaunch(launched)
    expect(launch.threadId).toMatch(/^dk\./)
    expect(result).toEqual({ threadId: launch.threadId })
    const indexQ1 = launch.text.indexOf('q1')
    const indexQ2 = launch.text.indexOf('q2')
    expect(indexQ1).toBeGreaterThanOrEqual(0)
    expect(indexQ2).toBeGreaterThan(indexQ1)
  })

  it('throws instead of dispatching a thread when questions is an empty array', async () => {
    const { t3, launched } = t3Of()
    await expect(answerer(t3)({ ...option, questions: [] })).rejects.toThrow('no open questions to answer')
    expect(launched).toEqual([])
  })

  it('throws instead of dispatching a thread when questions is absent', async () => {
    const { t3, launched } = t3Of()
    await expect(answerer(t3)({ ...option, questions: undefined })).rejects.toThrow('no open questions to answer')
    expect(launched).toEqual([])
  })
})

describe('createStarter vs createAnswerer worktree isolation', () => {
  it('requests different branch names for the same option, so an answer thread never collides with a later start', async () => {
    function captureGit(): { git: GitRunner; calls: string[][] } {
      const calls: string[][] = []
      const git: GitRunner = {
        runSync() { throw new Error('this fake scripts run() only') },
        async run(args) {
          calls.push(args)
          if (args[0] === 'worktree' && args[1] === 'list') return { stdout: '', stderr: '' }
          if (args[0] === 'show-ref') throw new Error('not found')
          if (args[0] === 'symbolic-ref') throw new Error('not found')
          if (args[0] === 'rev-parse') return { stdout: 'main\n', stderr: '' }
          return { stdout: '', stderr: '' }
        },
      }
      return { git, calls }
    }

    const starterCapture = captureGit()
    const answererCapture = captureGit()
    await starter(t3Of().t3, starterCapture.git)(option)
    await answerer(t3Of().t3, answererCapture.git)({ ...option, questions: ['q1'] })

    const starterAdd = starterCapture.calls.find((c) => c[0] === 'worktree' && c[1] === 'add')
    const answererAdd = answererCapture.calls.find((c) => c[0] === 'worktree' && c[1] === 'add')
    if (starterAdd === undefined || answererAdd === undefined) throw new Error('expected both to call worktree add')

    const starterBranch = starterAdd[3]
    const answererBranch = answererAdd[3]
    expect(starterBranch).not.toBe(answererBranch)
    expect(starterBranch).toBe('story/EP-1-login-retry')
    expect(answererBranch).toBe('answer/EP-1-login-retry')
  })
})

const reviewOption: WorkOption = {
  ...issueOption,
  status: 'needs-input',
  prUrl: 'https://github.com/example-org/example-app/pull/77',
}

describe('reviewMessage (PICKER-48)', () => {
  const text = reviewMessage(reviewOption)

  it('names the pull request and the GitHub issue record', () => {
    expect(text).toContain('https://github.com/example-org/example-app/pull/77')
    expect(text).toContain('https://github.com/example-org/example-app/issues/42')
  })

  it('tells the thread to post its findings as a message before it asks anything', () => {
    const findings = text.indexOf('Post your findings')
    const ask = text.indexOf('AskUserQuestion')
    expect(findings).toBeGreaterThanOrEqual(0)
    expect(ask).toBeGreaterThan(findings)
  })

  it('ends the first turn with one batched question whose answers map to deferred, blocked, ready or active', () => {
    expect(text).toContain('one AskUserQuestion call')
    expect(text).toContain('docketship issue-status example-org/example-app 42 ready')
    expect(text).toContain('docketship issue-status example-org/example-app 42 active')
    expect(text).toContain('docketship issue-status example-org/example-app 42 blocked "<what blocks it>"')
    expect(text).toContain('docketship issue-status --until <YYYY-MM-DD> example-org/example-app 42 deferred')
    expect(text).not.toContain('deferred: <why')
  })

  it('does not start the story or open a PR', () => {
    expect(text).toContain('Do not edit code')
  })

  it('throws naming the missing issue url when the row has none (docketship#425)', () => {
    expect(() => reviewMessage({ ...reviewOption, url: undefined })).toThrow(/has no issue url/)
  })
})

describe('createReviewer (PICKER-48)', () => {
  it('starts a thread on a review/ branch whose first turn is the review message', async () => {
    const { t3, launched } = t3Of()
    const calls: string[][] = []
    const base = fakeGit()
    const git: GitRunner = {
      runSync() { throw new Error('this fake scripts run() only') },
      async run(args, ...rest) {
        calls.push(args)
        return base.run(args, ...rest)
      },
    }
    const result = await reviewer(t3, git)(reviewOption)
    const launch = firstLaunch(launched)
    expect(launch.threadId).toMatch(/^dk\./)
    expect(result).toEqual({ threadId: launch.threadId })
    expect(launch.text).toBe(reviewMessage(reviewOption))
    const add = calls.find((c) => c[0] === 'worktree' && c[1] === 'add')
    expect(add?.[3]).toBe('review/EP-1-login-retry')
  })

  it('INBOX-11: appends the context bundle and records the subject when a thread context is set', async () => {
    const { t3, launched } = t3Of()
    const record = vi.fn()
    const history = vi.fn(() => [{ threadId: 'old-1', title: 'Earlier look', finalText: 'Checked the PR.' }])
    let n = 0
    const run = createReviewer({ t3, config, git: fakeGit(), newId: () => `id-${++n}`, now: () => '2026-10-08T12:00:00.000Z', sleep: async () => undefined, threads: { record, history } }, 'review')
    await run(reviewOption)
    expect(launched[0]?.text.startsWith(reviewMessage(reviewOption))).toBe(true)
    expect(launched[0]?.text).toContain('Intent: review')
    expect(launched[0]?.text).toContain('- old-1 "Earlier look": Checked the PR.')
    expect(firstLaunch(launched).threadId).toMatch(/^dk\./)
    expect(record).toHaveBeenCalledTimes(1)
    expect(record).toHaveBeenCalledWith(firstLaunch(launched).threadId, reviewOption, '2026-10-08T12:00:00.000Z')
  })

  it('INBOX-11: a record write that throws warns naming the thread and subject, and the launch goes ahead', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { t3, launched } = t3Of()
    const record = vi.fn(() => {
      throw new Error('SQLITE_BUSY')
    })
    let n = 0
    const run = createReviewer({ t3, config, git: fakeGit(), newId: () => `id-${++n}`, now: () => '2026-10-08T12:00:00.000Z', sleep: async () => undefined, threads: { record, history: () => [] } }, 'review')
    const result = await run(reviewOption)
    expect(launched).toHaveLength(1)
    expect(result).toEqual({ threadId: firstLaunch(launched).threadId })
    const message = warn.mock.calls.map((c) => String(c[0])).join('\n')
    expect(message).toContain(firstLaunch(launched).threadId)
    expect(message).toContain(`story:${reviewOption.id}`)
    expect(message).toContain('SQLITE_BUSY')
    warn.mockRestore()
  })

  it('INBOX-11: writes the subject record once, under the dk. id, even when T3 returns a different id', async () => {
    const received: LaunchThreadInput[] = []
    const { t3 } = t3Of({
      launchThread: async (input) => {
        received.push(input)
        return { threadId: 't3-chose-this' }
      },
    })
    const record = vi.fn()
    let n = 0
    const run = createReviewer({ t3, config, git: fakeGit(), newId: () => `id-${++n}`, now: () => '2026-10-08T12:00:00.000Z', sleep: async () => undefined, timing: () => undefined, threads: { record, history: () => [] } }, 'review')
    const result = await run(reviewOption)
    const assigned = firstLaunch(received).threadId
    expect(assigned).toMatch(/^dk\./)
    expect(subjectInId(assigned)).toBe(subjectKey(reviewOption))
    expect(record.mock.calls.map((c) => c[0])).toEqual([assigned])
    expect(result).toEqual({ threadId: assigned })
  })

  it('PICKER-65: dispatches a thread whose first message says there is no pull request yet', async () => {
    const { t3, launched } = t3Of()
    const result = await reviewer(t3)({ ...reviewOption, prUrl: undefined })
    expect(firstLaunch(launched).threadId).toMatch(/^dk\./)
    expect(result).toEqual({ threadId: firstLaunch(launched).threadId })
    expect(launched[0]?.text).toContain('It has no pull request yet.')
  })
})


describe('unblockMessage (PICKER-59)', () => {
  const text = unblockMessage(blockedOption)

  it("carries the story's blockedReason and its GitHub issue URL", () => {
    expect(text).toContain('after: EP-2 (needs the retry budget)')
    expect(text).toContain('https://github.com/example-org/example-app/issues/42')
  })

  it('tells the thread to post its findings as a message before it asks anything', () => {
    const findings = text.indexOf('Post your findings')
    const ask = text.indexOf('AskUserQuestion')
    expect(findings).toBeGreaterThanOrEqual(0)
    expect(ask).toBeGreaterThan(findings)
  })

  it('finishes with docketship issue-status: ready, active, or blocked with a new reason', () => {
    expect(text).toContain('docketship issue-status example-org/example-app 42 ready')
    expect(text).toContain('docketship issue-status example-org/example-app 42 active')
    expect(text).toContain('docketship issue-status example-org/example-app 42 blocked "<the new, sharper reason>"')
  })

  it('says so when the story has no recorded reason', () => {
    const bare = unblockMessage({ ...blockedOption, blockedReason: undefined })
    expect(bare).toContain('no blocked reason recorded')
  })

  it('throws naming the missing issue url when the row has none (docketship#425)', () => {
    expect(() => unblockMessage({ ...blockedOption, url: undefined })).toThrow(/has no issue url/)
  })
})

describe('createUnblocker (PICKER-59)', () => {
  it('starts a thread on an unblock/ branch whose first turn is the unblock message', async () => {
    const { t3, launched } = t3Of()
    const calls: string[][] = []
    const base = fakeGit()
    const git: GitRunner = {
      runSync() { throw new Error('this fake scripts run() only') },
      async run(args, ...rest) {
        calls.push(args)
        return base.run(args, ...rest)
      },
    }
    const result = await unblocker(t3, git)(blockedOption)
    const launch = firstLaunch(launched)
    expect(launch.threadId).toMatch(/^dk\./)
    expect(result).toEqual({ threadId: launch.threadId })
    expect(launch.text).toBe(unblockMessage(blockedOption))
    const add = calls.find((c) => c[0] === 'worktree' && c[1] === 'add')
    expect(add?.[3]).toBe('unblock/EP-1-login-retry')
  })
})
