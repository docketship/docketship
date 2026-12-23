// docketship#2610 (reqts/self-healing.md) invariant `closed-with-open-pr`: `close-claimed` closed 17 docketship stories while their PRs were open, because a PR delivered by webhook carried no closing list.
// The events are the hub's own story close and a webhook `issues closed` delivery. When an open PR in the store closes the story (its body says `Closes #N`, its closing list names it, or its head branch is
// `story/<N>-...`), the hub reopens the story through its `gh` and posts one comment. It never merges or closes a PR and never edits a body. No test reaches `gh`, git or T3.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGithubRunner } from '../../../packages/hub/src/automation-github.ts'
import { testRowFeed } from '../../helpers/hub-row-feed.ts'
import { createClosedWithOpenPr } from '../../../packages/hub/src/closed-with-open-pr.ts'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { DEFAULT_REPO_POLICY, type AutomationAction, type PrSnapshot } from '../../../src/core/model.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { healRig } from '../../helpers/hub-heal-rig.ts'
import { issue, MIN, pr, REPO, STORY, T0, THREAD, iso } from '../../helpers/runtime-fixtures.ts'
import { keyOf as rigKeyOf, post as rigPost, rig as hubRig, stopRigs } from '../../helpers/hub-rig.ts'

const COMMENT = (n: number): string => `Reopened by the hub's self-heal: PR #${n} is open and closes this story. Close it again by merging or closing that PR.`
/** A PR delivered by webhook: its body names the story, and the closing list is empty. */
const WEBHOOK_PR = (over: Partial<PrSnapshot> = {}): PrSnapshot => pr({ body: 'Fixes the thing.\n\nCloses #5', closes: [], createdAt: iso(-10 * MIN), headRef: 'feature/thing', ...over })

/** docketship#3856: `gh issue view N --json closedByPullRequestsReferences` lists the PRs that close the story; `siblings` names them, and `prStates` gives each PR's live state (default OPEN). */
const CLOSED_BY = 'closedByPullRequestsReferences'
const closedByRefs = (siblings: number[] = []): string => JSON.stringify({ [CLOSED_BY]: siblings.map((n) => ({ number: n, repository: { name: REPO.split('/')[1], owner: { login: REPO.split('/')[0] } } })) })

async function rig(over: { prs?: PrSnapshot[]; prState?: 'OPEN' | 'MERGED' | 'CLOSED'; prStates?: Record<number, 'OPEN' | 'MERGED' | 'CLOSED'>; siblings?: number[]; holds?: boolean } = {}) {
  const heal = await healRig()
  const calls: string[][] = []
  const gh = {
    run: async (args: string[]) => {
      calls.push([...args])
      if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: over.prStates?.[Number(args[2])] ?? over.prState ?? 'OPEN' }), stderr: '' }
      if (args[0] === 'issue' && args[1] === 'view') return { stdout: closedByRefs(over.siblings), stderr: '' }
      return { stdout: '', stderr: '' }
    },
  }
  const prs = over.prs ?? [WEBHOOK_PR()]
  const closed = createClosedWithOpenPr({ heal: heal.heal, github: async () => ({ prs }), gh, ...(over.holds === undefined ? {} : { holds: async () => over.holds as boolean }), warn: (m) => void heal.warns.push(m) })
  const writes = (): string[][] => calls.filter((c) => c[0] === 'issue' || (c[0] === 'pr' && c[1] !== 'view') || c[0] === 'api')
  return { heal, calls, gh, closed, prs, writes }
}

describe('closed-with-open-pr (docketship#2610)', () => {
  it('reopens a story the hub closed with close-claimed while a webhook PR with "Closes #N" is open, with exactly one comment', async () => {
    const heal = await healRig()
    const calls: string[][] = []
    const gh = {
      run: async (args: string[]) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'OPEN' }), stderr: '' }
        if (args[0] === 'issue' && args[1] === 'view') return { stdout: closedByRefs(), stderr: '' }
        return { stdout: '', stderr: '' }
      },
    }
    const prs = [WEBHOOK_PR()]
    const closed = createClosedWithOpenPr({ heal: heal.heal, github: async () => ({ prs }), gh })
    const close: AutomationAction = { rule: 'close-claimed', threadId: THREAD, subject: STORY }
    let offered = 0
    const world = { github: { issues: [issue()], prs, envs: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: [] }, policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: false, risk: 'low' as const } } } }
    const runner = createGithubRunner({
      rowFeed: testRowFeed({ github: () => world.github, threads: () => [], ledger: () => world.ledger, policy: () => world.policy }, () => new Date(T0)),
      threads: { list: async () => [], command: async () => ({}) },
      github: () => ({ github: world.github, graphs: [] }),
      ledger: () => world.ledger,
      policy: () => world.policy,
      automation: heal.writer,
      claims: null,
      holds: async () => true,
      gh,
      reviewed: { get: () => undefined, has: () => false, mark: () => undefined },
      repoFile: async () => null,
      readBack: async () => ({ failed: [] }),
      inputs: { pendingRequests: () => new Set(), writableEpicIds: () => false, knownEpics: () => undefined, postMergeTrigger: async () => undefined, recoverStaleChecks: async () => undefined },
      // The guard of #2612 would skip this close; the test forces it, as a defect in that guard would.
      due: () => (++offered === 1 ? [close] : []),
      onStoryClosed: (story) => closed.onStoryClosed(story),
      now: () => new Date(T0),
      newId: () => `cmd-${calls.length}`,
      warn: (m) => void heal.warns.push(m),
    })
    await runner.pass()
    const verbs = calls.filter((c) => c[0] === 'issue' && c[1] !== 'view').map((c) => c.slice(0, 3).join(' '))
    expect(verbs).toEqual(['issue close 5', 'issue reopen 5'])
    const reopen = calls.find((c) => c[0] === 'issue' && c[1] === 'reopen') ?? []
    expect(reopen).toEqual(['issue', 'reopen', '5', '--repo', REPO, '--comment', COMMENT(7)])
    expect(calls.filter((c) => c.includes('--comment'))).toHaveLength(1)
    const heals = await heal.heals('closed-with-open-pr')
    expect(heals).toHaveLength(1)
    expect(heals[0]).toMatchObject({ threadId: STORY, key: `pr:${REPO}#7` })
    expect(heals[0]?.value).toEqual(expect.any(String))
  })

  it('makes no second repair of one story inside 24 h, whichever event reports the close', async () => {
    const r = await rig()
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.calls.filter((c) => c[1] === 'reopen')).toHaveLength(1)
    expect(await r.heal.heals('closed-with-open-pr')).toHaveLength(1)
  })

  it.each([
    ['its closing list', () => [pr({ closes: [STORY], body: '', headRef: 'feature/x' })]],
    ['its head branch', () => [pr({ closes: [], body: '', headRef: 'story/5-the-thing' })]],
    ['its head branch after an epic code (docketship#2654)', () => [pr({ closes: [], body: '', headRef: 'story/HUBLOAD-5-the-thing' })]],
    ['its body', () => [WEBHOOK_PR()]],
  ])('finds the open PR that closes the story by %s', async (_name, prs) => {
    const r = await rig({ prs: prs() })
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.calls.filter((c) => c[1] === 'reopen')).toHaveLength(1)
  })

  it.each([
    ['a PR that closes another story', () => [WEBHOOK_PR({ body: 'Closes #6', headRef: 'story/6-other' })]],
    ['a PR whose branch only starts with the number', () => [WEBHOOK_PR({ body: '', headRef: 'story/55-other' })]],
    ['no open PR', () => []],
  ])('leaves the story closed for %s', async (_name, prs) => {
    const r = await rig({ prs: prs() })
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.writes()).toEqual([])
    expect(await r.heal.heals('closed-with-open-pr')).toEqual([])
  })

  it('reads the PR live and leaves the story closed when the PR merged since the mirror last read it', async () => {
    const r = await rig({ prState: 'MERGED' })
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.calls.filter((c) => c[1] === 'reopen')).toEqual([])
    expect(await r.heal.heals('closed-with-open-pr')).toEqual([])
  })

  it('writes nothing while the hub does not hold the github lease', async () => {
    const r = await rig({ holds: false })
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.calls).toEqual([])
  })

  it('never merges or closes a PR and never edits a body', async () => {
    const r = await rig()
    await r.closed.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.calls.map((c) => c.slice(0, 2).join(' '))).toEqual(['pr view', 'issue view', 'issue reopen'])
  })

  describe('a webhook `issues closed` delivery', () => {
    const frame = (action: string, extra: Record<string, unknown> = {}): unknown => ({
      type: 'delivery', id: `d-${action}-${JSON.stringify(extra)}`, repo: REPO, event: 'issues', updatedAt: '2026-11-09T12:00:00Z',
      state: { action, issue: { number: 5, title: 'Story 5', state: 'closed', state_reason: 'completed', body: '', labels: [], updated_at: '2026-11-09T12:00:00Z', ...extra } },
    })
    const build = (seen: Array<{ repo: string; number: number }>) => createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onIssueClosed: (story) => void seen.push(story) })

    it('calls onIssueClosed with the issue for a closed delivery', async () => {
      const seen: Array<{ repo: string; number: number }> = []
      await build(seen).applyDelivery(frame('closed'))
      expect(seen).toEqual([{ repo: REPO, number: 5 }])
    })

    it('does not call it for another action or for a pull request delivered as an issue', async () => {
      const seen: Array<{ repo: string; number: number }> = []
      const github = build(seen)
      await github.applyDelivery(frame('reopened'))
      await github.applyDelivery(frame('closed', { pull_request: { url: 'x' } }))
      expect(seen).toEqual([])
    })

    it('reopens the story through the check', async () => {
      const r = await rig()
      const github = createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onIssueClosed: (story) => r.closed.onStoryClosed(story) })
      await github.applyDelivery(frame('closed'))
      await vi.waitFor(() => expect(r.calls.filter((c) => c[1] === 'reopen')).toHaveLength(1))
    })
  })
  describe('a webhook `pull_request opened` delivery (the PR opens after the story closed)', () => {
    async function openedRig(over: { issue?: { state: string; stateReason: string | null }; siblings?: number[]; prStates?: Record<number, 'OPEN' | 'MERGED' | 'CLOSED'>; holds?: boolean } = {}) {
      const heal = await healRig()
      const calls: string[][] = []
      const gh = {
        run: async (args: string[]) => {
          calls.push([...args])
          if (args[0] === 'issue' && args[1] === 'view' && args.includes(CLOSED_BY)) return { stdout: closedByRefs(over.siblings), stderr: '' }
          if (args[0] === 'issue' && args[1] === 'view') return { stdout: JSON.stringify(over.issue ?? { state: 'CLOSED', stateReason: 'COMPLETED' }), stderr: '' }
          if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: over.prStates?.[Number(args[2])] ?? 'OPEN' }), stderr: '' }
          return { stdout: '', stderr: '' }
        },
      }
      const closed = createClosedWithOpenPr({ heal: heal.heal, github: async () => ({ prs: [] }), gh, ...(over.holds === undefined ? {} : { holds: async () => over.holds as boolean }), warn: (m) => void heal.warns.push(m) })
      const writes = (): string[][] => calls.filter((c) => c[0] === 'issue' && c[1] !== 'view')
      return { heal, calls, closed, writes }
    }
    const opened = (over: { body?: string; headRef?: string } = {}) => ({ repo: REPO, number: 7, headRef: over.headRef ?? 'feature/thing', baseRef: 'develop', body: over.body ?? 'Fixes it.\n\nCloses #5' })

    it('reopens a story closed COMPLETED when the opened PR body says "Closes #N", with one comment and the PR as cause', async () => {
      const r = await openedRig()
      await r.closed.onPrOpened(opened())
      expect(r.calls[0]).toEqual(['issue', 'view', '5', '--repo', REPO, '--json', 'state,stateReason'])
      expect(r.calls[1]).toEqual(['issue', 'view', '5', '--repo', REPO, '--json', CLOSED_BY])
      expect(r.writes()).toEqual([['issue', 'reopen', '5', '--repo', REPO, '--comment', COMMENT(7)]])
      const heals = await r.heal.heals('closed-with-open-pr')
      expect(heals).toHaveLength(1)
      expect(heals[0]).toMatchObject({ threadId: STORY, key: `pr:${REPO}#7` })
    })

    it('reopens a story the opened PR names only by its head branch', async () => {
      const r = await openedRig()
      await r.closed.onPrOpened(opened({ body: '', headRef: 'story/HUBLOAD-5-the-thing' }))
      expect(r.writes().map((c) => c.slice(0, 3).join(' '))).toEqual(['issue reopen 5'])
    })

    it('leaves a story closed NOT_PLANNED', async () => {
      const r = await openedRig({ issue: { state: 'CLOSED', stateReason: 'NOT_PLANNED' } })
      await r.closed.onPrOpened(opened())
      expect(r.writes()).toEqual([])
      expect(await r.heal.heals('closed-with-open-pr')).toEqual([])
    })

    it.each([
      ['a Pipecraft promotion PR', { headRef: 'pipecraft-promote/develop-to-main-1.2.0', baseRef: 'main' }],
      ['a develop-to-main PR', { headRef: 'develop', baseRef: 'main' }],
    ])('makes no gh call for %s, whose body lists closed stories', async (_name, refs) => {
      const r = await openedRig({})
      await r.closed.onPrOpened({ ...opened(), ...refs })
      expect(r.calls).toEqual([])
    })

    it('writes nothing for a story that is open', async () => {
      const r = await openedRig({ issue: { state: 'OPEN', stateReason: null } })
      await r.closed.onPrOpened(opened())
      expect(r.writes()).toEqual([])
    })

    it('makes no gh call while the hub does not hold the github lease', async () => {
      const r = await openedRig({ holds: false })
      await r.closed.onPrOpened(opened())
      expect(r.calls).toEqual([])
    })

    it('logs and does not throw when the issue read fails', async () => {
      const heal = await healRig()
      const closed = createClosedWithOpenPr({ heal: heal.heal, github: async () => ({ prs: [] }), gh: { run: async () => Promise.reject(new Error('boom')) }, warn: (m) => void heal.warns.push(m) })
      await expect(closed.onPrOpened(opened())).resolves.toBeUndefined()
      expect(heal.warns.join('\n')).toContain('boom')
    })

    it('reopens through the hub github delivery, reading the body from the payload', async () => {
      const r = await openedRig()
      const github = createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onPrOpened: (pr) => r.closed.onPrOpened(pr) })
      await github.applyDelivery({
        type: 'delivery', id: 'd-opened-body', repo: REPO, event: 'pull_request', updatedAt: '2026-11-09T12:00:00Z',
        state: { action: 'opened', number: 7, pull_request: { number: 7, title: 'x', body: 'Closes #5', state: 'open', draft: false, merged: false, head: { ref: 'feature/x', sha: 'a'.repeat(40) }, base: { ref: 'develop' } } },
      })
      await vi.waitFor(() => expect(r.writes()).toHaveLength(1))
    })
  })

  // docketship#3856: two open PRs name one story and one merges first. The merge closes the story; the other PR is still open, and the check reopened a story that was done (3 of 4 repairs in 7 days).
  describe('a sibling PR already merged and closed the story (docketship#3856)', () => {
    const SIBLING_OPEN = WEBHOOK_PR({ number: 8, key: `pr:${REPO}#8`, body: 'Closes #5' })
    const merged: { siblings: number[]; prStates: Record<number, 'OPEN' | 'MERGED' | 'CLOSED'> } = { siblings: [9, 8], prStates: { 9: 'MERGED', 8: 'OPEN' } }

    it('onStoryClosed reopens nothing and writes no heal record while another open PR still names the story', async () => {
      const r = await rig({ prs: [SIBLING_OPEN], ...merged })
      await r.closed.onStoryClosed({ repo: REPO, number: 5 })
      expect(r.calls.filter((c) => c[1] === 'reopen')).toEqual([])
      expect(r.writes().filter((c) => c[1] === 'reopen')).toEqual([])
      expect(await r.heal.heals('closed-with-open-pr')).toEqual([])
    })

    it('reads the merged sibling through the story, not through the open PR', async () => {
      const r = await rig({ prs: [SIBLING_OPEN], ...merged })
      await r.closed.onStoryClosed({ repo: REPO, number: 5 })
      expect(r.calls).toContainEqual(['issue', 'view', '5', '--repo', REPO, '--json', CLOSED_BY])
      expect(r.calls).toContainEqual(['pr', 'view', '9', '--repo', REPO, '--json', 'state'])
    })

    it('a webhook `issues closed` delivery reopens nothing', async () => {
      const r = await rig({ prs: [SIBLING_OPEN], ...merged })
      const github = createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onIssueClosed: (story) => r.closed.onStoryClosed(story) })
      await github.applyDelivery({
        type: 'delivery', id: 'd-closed-sibling', repo: REPO, event: 'issues', updatedAt: '2026-11-19T17:15:53Z',
        state: { action: 'closed', issue: { number: 5, title: 'Story 5', state: 'closed', state_reason: 'completed', body: '', labels: [], updated_at: '2026-11-19T17:15:53Z' } },
      })
      await vi.waitFor(() => expect(r.calls.some((c) => c[0] === 'pr' && c[2] === '9')).toBe(true))
      await new Promise((resolve) => setImmediate(resolve))
      expect(r.calls.filter((c) => c[1] === 'reopen')).toEqual([])
      expect(await r.heal.heals('closed-with-open-pr')).toEqual([])
    })

    it('onPrOpened for the second PR reopens nothing and writes no heal record', async () => {
      const r = await (async () => {
        const heal = await healRig()
        const calls: string[][] = []
        const gh = {
          run: async (args: string[]) => {
            calls.push([...args])
            if (args[0] === 'issue' && args[1] === 'view' && args.includes(CLOSED_BY)) return { stdout: closedByRefs([9, 8]), stderr: '' }
            if (args[0] === 'issue' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'CLOSED', stateReason: 'COMPLETED' }), stderr: '' }
            if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: args[2] === '9' ? 'MERGED' : 'OPEN' }), stderr: '' }
            return { stdout: '', stderr: '' }
          },
        }
        return { heal, calls, closed: createClosedWithOpenPr({ heal: heal.heal, github: async () => ({ prs: [] }), gh, warn: (m) => void heal.warns.push(m) }) }
      })()
      await r.closed.onPrOpened({ repo: REPO, number: 8, headRef: 'feature/thing', baseRef: 'develop', body: 'Closes #5' })
      expect(r.calls.filter((c) => c[1] === 'reopen')).toEqual([])
      expect(await r.heal.heals('closed-with-open-pr')).toEqual([])
    })

    it('still reopens once, with one comment, a story closed while its only naming PR is open and unmerged (the #3732 case)', async () => {
      const r = await rig({ prs: [SIBLING_OPEN], siblings: [8], prStates: { 8: 'OPEN' } })
      await r.closed.onStoryClosed({ repo: REPO, number: 5 })
      expect(r.calls.filter((c) => c[1] === 'reopen')).toEqual([['issue', 'reopen', '5', '--repo', REPO, '--comment', COMMENT(8)]])
      expect(r.calls.filter((c) => c.includes('--comment'))).toHaveLength(1)
      expect(await r.heal.heals('closed-with-open-pr')).toHaveLength(1)
    })

    it('still reopens when the story lists a closed-unmerged PR and no merged one', async () => {
      const r = await rig({ prs: [SIBLING_OPEN], siblings: [4, 8], prStates: { 4: 'CLOSED', 8: 'OPEN' } })
      await r.closed.onStoryClosed({ repo: REPO, number: 5 })
      expect(r.calls.filter((c) => c[1] === 'reopen')).toHaveLength(1)
    })

    it('logs and reopens nothing when the sibling read fails', async () => {
      const heal = await healRig()
      const gh = {
        run: async (args: string[]) => {
          if (args[0] === 'pr') return { stdout: JSON.stringify({ state: 'OPEN' }), stderr: '' }
          if (args[1] === 'view') throw new Error('rate limited')
          return { stdout: '', stderr: '' }
        },
      }
      const closed = createClosedWithOpenPr({ heal: heal.heal, github: async () => ({ prs: [SIBLING_OPEN] }), gh, warn: (m) => void heal.warns.push(m) })
      await expect(closed.onStoryClosed({ repo: REPO, number: 5 })).resolves.toBeUndefined()
      expect(heal.warns.join('\n')).toContain('rate limited')
      expect(await heal.heals('closed-with-open-pr')).toEqual([])
    })
  })

  // docketship#346: two stories of a private repo reopened after the owner closed them, though their PRs say `Refs #N` and leave the story open. Each sat on a
  // `story/E865-<N>-` branch, and the check matched the branch alone. A `Refs` or `Part of` line for the story in the body outranks the branch.
  describe('a PR on the story branch whose body names the story on a Refs line (docketship#346)', () => {
    const REFS_PR = (): PrSnapshot => pr({ closes: [], body: 'Builds the list half of the story.\n\nRefs #5', headRef: 'story/E865-5-the-list' })

    it('onStoryClosed leaves the story closed and writes no heal record', async () => {
      const r = await rig({ prs: [REFS_PR()] })
      await r.closed.onStoryClosed({ repo: REPO, number: 5 })
      expect(r.writes()).toEqual([])
      expect(await r.heal.heals('closed-with-open-pr')).toEqual([])
    })

    it('onPrOpened leaves the story closed and writes no heal record, for `Refs` and `Part of` lines in any case', async () => {
      for (const body of ['Builds part of it.\n\nrefs #5', 'Part of #5']) {
        const heal = await healRig()
        const calls: string[][] = []
        const gh = { run: async (args: string[]) => (calls.push([...args]), { stdout: JSON.stringify(args.includes(CLOSED_BY) ? { [CLOSED_BY]: [] } : { state: 'CLOSED', stateReason: 'COMPLETED' }), stderr: '' }) }
        const closed = createClosedWithOpenPr({ heal: heal.heal, github: async () => ({ prs: [] }), gh })
        await closed.onPrOpened({ repo: REPO, number: 7, headRef: 'story/E865-5-the-list', baseRef: 'develop', body })
        expect(calls.filter((c) => c[0] === 'issue' && c[1] !== 'view')).toEqual([])
        expect(await heal.heals('closed-with-open-pr')).toEqual([])
      }
    })

    it('still reopens when the same body also says "Closes #5"', async () => {
      const r = await rig({ prs: [pr({ closes: [], body: 'Refs #5\n\nCloses #5', headRef: 'story/E865-5-the-list' })] })
      await r.closed.onStoryClosed({ repo: REPO, number: 5 })
      expect(r.calls.filter((c) => c[1] === 'reopen')).toHaveLength(1)
    })

    it('still reopens when the Refs line names another story', async () => {
      const r = await rig({ prs: [pr({ closes: [], body: 'Refs #6', headRef: 'story/E865-5-the-list' })] })
      await r.closed.onStoryClosed({ repo: REPO, number: 5 })
      expect(r.calls.filter((c) => c[1] === 'reopen')).toHaveLength(1)
    })
  })

  // docketship#346: the owner pressed the row's Close on two stories of a private repo while a PR with `Closes #N` was open for each. The heal reopened each
  // story within 3 seconds and the owner closed it again. The verb now reads GitHub's open PRs first and refuses the close, as the hub's own `closeStory` does (#2695).
  describe('the row Close verb on a story an open PR closes (docketship#346)', () => {
    afterEach(stopRigs)
    const listing = (prs: Array<{ number: number; headRefName: string; body: string }>) => {
      const calls: string[][] = []
      return { calls, gh: { run: async (args: readonly string[]) => (calls.push([...args]), { stdout: args[0] === 'pr' && args[1] === 'list' ? JSON.stringify(prs) : '', stderr: '' }) } }
    }

    it.each([
      ['a "Closes #7" body', { number: 41, headRefName: 'fix/thing', body: 'Closes #7' }],
      ['a head branch naming the story', { number: 41, headRefName: 'story/E865-7-the-thing', body: '' }],
    ])('answers 409 naming the PR for %s, closes nothing and reopens nothing', async (_name, open) => {
      const { calls, gh } = listing([open])
      const r = await hubRig({ gh })
      const res = await rigPost(r, rigKeyOf(7), 'close')
      expect(res.status).toBe(409)
      expect(((await res.json()) as { message: string }).message).toContain('PR #41')
      expect(calls.filter((c) => c[0] === 'issue' && (c[1] === 'close' || c[1] === 'reopen'))).toEqual([])
    })

    it('answers 409 for a dropped close too', async () => {
      const { calls, gh } = listing([{ number: 41, headRefName: 'fix/thing', body: 'Closes #7' }])
      const r = await hubRig({ gh })
      expect((await rigPost(r, rigKeyOf(7), 'close', { as: 'dropped' })).status).toBe(409)
      expect(calls.filter((c) => c[0] === 'issue' && c[1] === 'close')).toEqual([])
    })

    it.each([
      ['no open PR names the story', []],
      ['the only open PR names it on a Refs line', [{ number: 41, headRefName: 'story/E865-7-the-thing', body: 'Refs #7' }]],
      ['the open PR closes another story', [{ number: 42, headRefName: 'story/E865-70-other', body: 'Closes #70' }]],
    ])('closes the story when %s', async (_name, prs) => {
      const { calls, gh } = listing(prs)
      const r = await hubRig({ gh })
      expect((await rigPost(r, rigKeyOf(7), 'close')).status).toBe(200)
      expect(calls.filter((c) => c[0] === 'issue' && c[1] === 'close')).toEqual([['issue', 'close', '7', '--repo', 'acme/app', '--reason', 'completed']])
    })
  })
})
