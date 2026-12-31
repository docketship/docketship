// docketship#4079: `docketship lesson compact --closed [--dry-run] [--repo <owner/repo>]` folds the Guesses and Parked sections of stories that closed before the hub did it on the close event. With no
// `--repo` it covers the repos the hub serves. It lists closed issues and merged PRs over REST and writes with each repo's App token. The hub routes and `gh` are fakes; no test reaches either.
import { issueUpdatedAt } from '../../helpers/fakes/concurrent-issue.js'
import { describe, expect, it } from 'vitest'
import { lessonCli, type HubCliDeps } from '../../../packages/hub/src/cli.ts'
import { acceptedItemComment, reviewItemKey } from '../../../src/core/review-items.ts'
import { tmpDir } from '../../helpers/tmp.ts'

const REPO = 'acme/app'
const GUESSES = 'Story.\n\n## Guesses\n\n- one\n- two\n'

interface FakeIssue {
  number: number
  state?: 'open' | 'closed'
  body: string
  labels?: string[]
  pull?: boolean
  comments?: string[]
  /** The bodies the issue has held, as GitHub's edit history returns them. */
  edits?: string[]
}

interface World {
  repos: Record<string, FakeIssue[]>
  /** Merged and unmerged closed PRs by repo. */
  pulls?: Record<string, Array<{ number: number; body: string; merged: boolean; head?: string; base?: string }>>
  /** Runs before each comment is posted; a string is thrown as `gh`'s error. */
  failComment?: (number: number) => string | undefined
  /** Runs before each PATCH; a string is thrown as `gh`'s error. */
  failPatch?: (number: number, written: number) => string | undefined
  /** Repos the hub holds an App token for. */
  tokens?: string[]
  disabled?: string[]
  /** Issues that read open one at a time, though the closed list held them. */
  reopened?: number[]
}

function rig(world: World) {
  const patches: Array<{ repo: string; number: number; body: string; token: string | undefined }> = []
  const calls: string[][] = []
  const sleeps: number[] = []
  const posted: Array<{ repo: string; number: number; body: string; token: string | undefined }> = []
  const restOf = (issue: FakeIssue) => ({ number: issue.number, state: issue.state ?? 'closed', body: issue.body, labels: (issue.labels ?? []).map((name) => ({ name })), pull_request: issue.pull === true ? {} : null, comments: issue.comments?.length ?? 0, updated_at: issueUpdatedAt(issue.body, issue.state ?? 'closed') })
  const gh: NonNullable<HubCliDeps['gh']> = {
    run: async (args, opts) => {
      calls.push([...args])
      const reply = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: '' })
      const target = args[1] ?? ''
      const list = /^repos\/([^/]+\/[^/]+)\/(issues|pulls)\?.*&page=(\d+)$/.exec(target)
      if (list !== null) {
        const [, repo, kind, page] = list as unknown as [string, string, string, string]
        const all =
          kind === 'issues'
            ? (world.repos[repo] ?? []).filter((i) => (i.state ?? 'closed') === 'closed').map(restOf)
            : (world.pulls?.[repo] ?? []).map((p) => ({ number: p.number, body: p.body, merged_at: p.merged ? '2026-11-01T00:00:00Z' : null, head: { ref: p.head ?? 'feature/x' }, base: { ref: p.base ?? 'develop' } }))
        return reply(all.slice((Number(page) - 1) * 100, Number(page) * 100))
      }
      if (target === 'graphql') {
        const field = (name: string) => args.find((a) => a.startsWith(`${name}=`))!.slice(name.length + 1)
        const issue = world.repos[`${field('owner')}/${field('name')}`]!.find((i) => i.number === Number(field('number')))!
        return reply({ data: { repository: { issue: { userContentEdits: { nodes: (issue.edits ?? []).map((diff) => ({ diff })) } } } } })
      }
      const thread = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments(\?per_page=100&page=(\d+))?$/.exec(target)
      if (thread !== null) {
        const issue = world.repos[thread[1]!]!.find((i) => i.number === Number(thread[2]))!
        if (thread[3] !== undefined) return reply((issue.comments ?? []).slice((Number(thread[4]) - 1) * 100, Number(thread[4]) * 100).map((body) => ({ body })))
        const failure = world.failComment?.(issue.number)
        if (failure !== undefined) throw new Error(failure)
        const body = args.find((a) => a.startsWith('body='))!.slice('body='.length)
        ;(issue.comments ??= []).push(body)
        posted.push({ repo: thread[1]!, number: issue.number, body, token: opts?.env?.GH_TOKEN })
        return reply({})
      }
      const one = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(target)
      if (one === null) throw new Error(`unexpected gh ${args.join(' ')}`)
      const issue = world.repos[one[1]!]!.find((i) => i.number === Number(one[2]))!
      if (!args.includes('PATCH')) return reply((world.reopened ?? []).includes(issue.number) ? { ...restOf(issue), state: 'open' } : restOf(issue))
      const failure = world.failPatch?.(issue.number, patches.length)
      if (failure !== undefined) throw new Error(failure)
      issue.body = args.find((a) => a.startsWith('body='))!.slice('body='.length)
      patches.push({ repo: one[1]!, number: issue.number, body: issue.body, token: opts?.env?.GH_TOKEN })
      return reply({})
    },
  }
  const hub: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === '/api/repo-settings') return Response.json(Object.keys(world.repos).map((repo) => ({ repo, enabled: !(world.disabled ?? []).includes(repo) })))
    const token = /^\/api\/repos\/([^/]+\/[^/]+):token$/.exec(path)
    if (token !== null && init?.method === 'POST' && (world.tokens ?? []).includes(token[1]!)) return Response.json({ token: `app-${token[1]}`, expiresAt: '2026-11-26T13:00:00Z' })
    return Response.json({ name: 'NotFound' }, { status: 404 })
  }
  const run = async (argv: string[]) => {
    const out: string[] = []
    const err: string[] = []
    const deps: HubCliDeps = {
      env: { PATH: '/usr/bin' }, fetch: hub, out: (line) => out.push(line), err: (line) => err.push(line), pid: 1, tmpRoot: tmpDir('lesson-compact-'),
      now: () => new Date('2026-11-26T12:00:00Z'), newId: () => 'id', untilStopped: async () => undefined, gh, sleep: async (ms) => void sleeps.push(ms),
    }
    const code = await lessonCli([...argv, '--url', 'http://hub.test', '--token', 't'], deps)
    return { code, out, err: err.join('\n') }
  }
  return { run, patches, posted, calls, sleeps }
}

const closedStories = (): World => ({
  repos: {
    [REPO]: [
      { number: 1, body: GUESSES },
      { number: 2, body: `${GUESSES}\n## Parked\n\n- Still open?\n` },
      { number: 3, body: '## Parked\n\n- Only an open question?\n' },
      { number: 4, body: 'No log.\n' },
      { number: 5, body: GUESSES, state: 'open' },
      { number: 6, body: GUESSES, labels: ['epic'] },
      { number: 7, body: GUESSES, pull: true },
      { number: 8, body: '## Done when\n\n- [x] `owner:` reads well.\n\n## Guesses\n\n- one\n' },
    ],
  },
})

describe('docketship lesson compact --closed --dry-run (docketship#4079)', () => {
  it('counts the closed stories with a Guesses or Parked section and writes no body', async () => {
    const r = rig(closedStories())
    const result = await r.run(['compact', '--closed', '--dry-run'])
    expect(result.code).toBe(0)
    expect(result.out).toEqual(['4 closed stories with a Guesses or Parked section', '3 would change, 1 hold only open parked bullets, 0 held because a review item would change', 'would re-key 0 old-key accepted items; 0 cannot be re-keyed'])
    expect(r.patches).toEqual([])
    expect(r.calls.filter((c) => c.includes('PATCH'))).toEqual([])
  })

  it('covers each repo the hub serves with its switch on, and one repo with --repo', async () => {
    const world: World = { repos: { 'acme/app': [{ number: 1, body: GUESSES }], 'acme/lib': [{ number: 1, body: GUESSES }], 'acme/off': [{ number: 1, body: GUESSES }] }, disabled: ['acme/off'] }
    expect((await rig(world).run(['compact', '--closed', '--dry-run'])).out[0]).toBe('2 closed stories with a Guesses or Parked section')
    expect((await rig(world).run(['compact', '--closed', '--dry-run', '--repo', 'acme/lib'])).out[0]).toBe('1 closed stories with a Guesses or Parked section')
  })

  it('reads past the first page of closed issues', async () => {
    const r = rig({ repos: { [REPO]: Array.from({ length: 205 }, (_, i) => ({ number: i + 1, body: GUESSES })) } })
    expect((await r.run(['compact', '--closed', '--dry-run'])).out[0]).toBe('205 closed stories with a Guesses or Parked section')
  })

  it('needs --closed', async () => {
    const result = await rig(closedStories()).run(['compact', '--dry-run'])
    expect(result.code).toBe(2)
    expect(result.err).toContain('lesson compact --closed')
  })
})

describe('docketship lesson compact --closed (docketship#4079)', () => {
  it('folds each, names the merged PR, prints the counts, and a second run changes 0', async () => {
    const world = closedStories()
    world.pulls = { [REPO]: [{ number: 40, body: 'Closes #1', merged: true }, { number: 41, body: 'Closes #2', merged: false }, { number: 42, body: '', merged: true, head: 'story/LESSON-2-x' }, { number: 43, body: 'Closes #1\nCloses #2', merged: true, head: 'develop', base: 'main' }] }
    world.tokens = [REPO]
    const r = rig(world)
    const first = await r.run(['compact', '--closed'])
    expect(first.code).toBe(0)
    expect(first.out).toEqual(['re-keyed 0 old-key accepted items; 0 remain un-accepted', 'compacted 3 closed stories; 0 remain'])
    expect(r.patches.map((p) => [p.number, p.token])).toEqual([[1, `app-${REPO}`], [2, `app-${REPO}`], [8, `app-${REPO}`]])
    expect(r.patches[0]!.body).toBe('Story.\n\n## Outcome\n\nPR #40 merged; 2 guesses, 0 parked\n')
    expect(r.patches[1]!.body).toContain('PR #42 merged; 2 guesses, 1 parked, 1 still open')
    expect(r.sleeps).toEqual([1000, 1000, 1000])
    const second = await r.run(['compact', '--closed'])
    expect(second.out.at(-1)).toBe('compacted 0 closed stories; 0 remain')
    expect(r.patches).toHaveLength(3)
    expect(r.patches[2]!.body).toBe('## Done when\n\n- [x] `owner:` reads well.\n\n## Outcome\n\n1 guess, 0 parked\n')
  })

  it('writes with gh’s own login for a repo the hub holds no App token for', async () => {
    const r = rig({ repos: { [REPO]: [{ number: 1, body: GUESSES }] } })
    const result = await r.run(['compact', '--closed'])
    expect(result.code).toBe(0)
    expect(r.patches.map((p) => p.token)).toEqual([undefined])
    expect(result.err).toContain(`no App token for ${REPO}`)
  })

  it('stops at a GitHub rate limit with both counts, and the next run continues', async () => {
    let limited = true
    const r = rig({
      repos: { [REPO]: [1, 2, 3, 4].map((number) => ({ number, body: GUESSES })) },
      failPatch: (_number, written) => (limited && written === 1 ? 'gh: You have exceeded a secondary rate limit (HTTP 403)' : undefined),
    })
    const first = await r.run(['compact', '--closed'])
    expect(first.code).toBe(1)
    expect(first.out.at(-1)).toBe('compacted 1 closed stories; 3 remain')
    expect(first.err).toContain('rate limit')
    expect(r.patches).toHaveLength(1)
    limited = false
    const second = await r.run(['compact', '--closed'])
    expect(second.code).toBe(0)
    expect(second.out.at(-1)).toBe('compacted 3 closed stories; 0 remain')
    expect(r.patches.map((p) => p.number)).toEqual([1, 2, 3, 4])
  })

  // docketship#4515: 1,300 writes cannot finish inside one post-merge run, so `--wait` waits out a rate limit and retries the story it stopped at.
  it('with --wait, sleeps out a rate limit, retries the same story, and finishes with 0 remaining', async () => {
    let limitedTimes = 2
    const r = rig({
      repos: { [REPO]: [1, 2, 3].map((number) => ({ number, body: GUESSES })) },
      failPatch: (number) => (number === 2 && limitedTimes-- > 0 ? 'gh: You have exceeded a secondary rate limit (HTTP 403)' : undefined),
    })
    const result = await r.run(['compact', '--closed', '--wait'])
    expect(result.code).toBe(0)
    expect(result.out.at(-1)).toBe('compacted 3 closed stories; 0 remain')
    expect(r.patches.map((p) => p.number)).toEqual([1, 2, 3])
    expect(r.sleeps).toEqual([1000, 60_000, 120_000, 1000, 1000])
    expect(result.err).toContain('waiting 60 s')
    expect(result.err).toContain('waiting 120 s')
  })

  it('with --wait, gives up on a story after 12 waits and stops with both counts', async () => {
    const r = rig({
      repos: { [REPO]: [1, 2].map((number) => ({ number, body: GUESSES })) },
      failPatch: (number) => (number === 2 ? 'gh: API rate limit exceeded' : undefined),
    })
    const result = await r.run(['compact', '--closed', '--wait'])
    expect(result.code).toBe(1)
    expect(result.out.at(-1)).toBe('compacted 1 closed stories; 1 remain')
    expect(r.sleeps.filter((ms) => ms >= 60_000)).toHaveLength(12)
    expect(Math.max(...r.sleeps)).toBe(15 * 60_000)
  })

  it('counts a story whose write fails as remaining and goes on to the next', async () => {
    const r = rig({ repos: { [REPO]: [1, 2, 3].map((number) => ({ number, body: GUESSES })) }, failPatch: (number) => (number === 2 ? 'HTTP 422' : undefined) })
    const result = await r.run(['compact', '--closed'])
    expect(result.code).toBe(1)
    expect(result.err).toContain(`${REPO}#2`)
    expect(result.out.at(-1)).toBe('compacted 2 closed stories; 1 remain')
  })

  it('leaves a story that reopened between the list and the write', async () => {
    const r = rig({ repos: { [REPO]: [{ number: 1, body: GUESSES }] }, reopened: [1] })
    const result = await r.run(['compact', '--closed'])
    expect(result.out.at(-1)).toBe('compacted 0 closed stories; 0 remain')
    expect(r.patches).toEqual([])
  })
})

describe('docketship lesson compact --closed re-keys items accepted under the old whole-tail key (docketship#4451)', () => {
  const OWNED = '## Done when\n\n- [x] `owner:` reads well.\n\n## Guesses\n\n- one\n'
  const OLD_TEXT = 'reads well.\n\n## Guesses\n\n- one'
  const NEW_COMMENT = acceptedItemComment('reads well.')
  /** The same story after an earlier fold, which changed the tail the old key hashes. */
  const FOLDED_BEFORE = '## Done when\n\n- [x] `owner:` reads well.\n\n## Outcome\n\n1 guess, 0 parked\n'
  const marker = `<!-- conductor-review-item:${reviewItemKey(OLD_TEXT)} accepted -->`

  it('re-keys one the fold is about to change and one an earlier fold un-accepted, posts before each PATCH, and a second run re-keys 0', async () => {
    const r = rig({
      repos: { [REPO]: [{ number: 1, body: OWNED, comments: [acceptedItemComment(OLD_TEXT)] }, { number: 2, body: FOLDED_BEFORE, comments: [acceptedItemComment(OLD_TEXT)] }] },
      tokens: [REPO],
    })
    const first = await r.run(['compact', '--closed'])
    expect(first.code).toBe(0)
    expect(first.out).toEqual(['re-keyed 2 old-key accepted items; 0 remain un-accepted', 'compacted 1 closed stories; 0 remain'])
    expect(r.posted.map((p) => [p.number, p.body, p.token])).toEqual([[1, NEW_COMMENT, `app-${REPO}`], [2, NEW_COMMENT, `app-${REPO}`]])
    const writes = r.calls.filter((c) => c.includes('PATCH') || c.some((a) => a.startsWith('body=')))
    expect(writes.map((c) => (c.includes('PATCH') ? 'patch' : 'comment'))).toEqual(['comment', 'comment', 'patch'])
    expect(r.sleeps).toEqual([1000, 1000, 1000])
    const second = await r.run(['compact', '--closed'])
    expect(second.out).toEqual(['re-keyed 0 old-key accepted items; 0 remain un-accepted', 'compacted 0 closed stories; 0 remain'])
    expect(r.posted).toHaveLength(2)
  })

  it('finds the text of a body marker in the issue’s edit history, once a later edit changed the tail', async () => {
    const r = rig({ repos: { [REPO]: [{ number: 1, body: `${FOLDED_BEFORE}\n${marker}\n`, edits: [`${FOLDED_BEFORE}\n${marker}\n`, `${OWNED}${marker}\n`, OWNED] }] } })
    const result = await r.run(['compact', '--closed'])
    expect(result.out[0]).toBe('re-keyed 1 old-key accepted items; 0 remain un-accepted')
    expect(r.posted.map((p) => p.body)).toEqual([NEW_COMMENT])
    expect((await r.run(['compact', '--closed'])).out[0]).toBe('re-keyed 0 old-key accepted items; 0 remain un-accepted')
  })

  it('leaves an item the history shows was edited after its body marker', async () => {
    const edited = FOLDED_BEFORE.replace('reads well.', 'reads very well.')
    const r = rig({ repos: { [REPO]: [{ number: 1, body: `${edited}\n${marker}\n`, edits: [`${edited}\n${marker}\n`, `${OWNED}${marker}\n`] }] } })
    const result = await r.run(['compact', '--closed'])
    expect(result.out[0]).toBe('re-keyed 0 old-key accepted items; 0 remain un-accepted')
    expect(r.posted).toEqual([])
  })

  it('counts a body marker no revision explains as remaining, and names the story', async () => {
    const r = rig({ repos: { [REPO]: [{ number: 1, body: `${FOLDED_BEFORE}\n${marker}\n` }] } })
    const result = await r.run(['compact', '--closed'])
    expect(result.out[0]).toBe('re-keyed 0 old-key accepted items; 1 remain un-accepted')
    expect(result.err).toContain(`${REPO}#1`)
    expect(r.posted).toEqual([])
  })

  it('leaves the body of a story whose new-key comment fails, and counts its item as remaining', async () => {
    const r = rig({
      repos: { [REPO]: [{ number: 1, body: OWNED, comments: [acceptedItemComment(OLD_TEXT)] }, { number: 2, body: GUESSES }] },
      failComment: () => 'HTTP 422',
    })
    const result = await r.run(['compact', '--closed'])
    expect(result.code).toBe(1)
    expect(result.out).toEqual(['re-keyed 0 old-key accepted items; 1 remain un-accepted', 'compacted 1 closed stories; 1 remain'])
    expect(r.patches.map((p) => p.number)).toEqual([2])
  })

  it('writes no body when a rate limit stops the re-key, since an unread story may hold an old key', async () => {
    const r = rig({
      repos: { [REPO]: [{ number: 1, body: GUESSES }, { number: 2, body: OWNED, comments: [acceptedItemComment(OLD_TEXT)] }] },
      failComment: () => 'gh: You have exceeded a secondary rate limit (HTTP 403)',
    })
    const result = await r.run(['compact', '--closed'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('rate limit')
    expect(result.out.at(-1)).toBe('compacted 0 closed stories; 2 remain')
    expect(r.patches).toEqual([])
  })

  it('with --rekey-only posts the new-key comments, writes no body, and exits 0 only when none remain', async () => {
    const stories = [{ number: 1, body: OWNED, comments: [acceptedItemComment(OLD_TEXT)] }, { number: 2, body: GUESSES }]
    const r = rig({ repos: { [REPO]: stories } })
    const result = await r.run(['compact', '--closed', '--rekey-only'])
    expect(result.code).toBe(0)
    expect(result.out).toEqual(['re-keyed 1 old-key accepted items; 0 remain un-accepted'])
    expect(r.posted.map((p) => p.number)).toEqual([1])
    expect(r.patches).toEqual([])

    const lost = await rig({ repos: { [REPO]: [{ number: 1, body: `${FOLDED_BEFORE}\n${marker}\n` }] } }).run(['compact', '--closed', '--rekey-only'])
    expect(lost.code).toBe(1)
    expect(lost.out).toEqual(['re-keyed 0 old-key accepted items; 1 remain un-accepted'])
  })

  it('reads no comments for a closed story with no comment and no body marker', async () => {
    const r = rig({ repos: { [REPO]: [{ number: 1, body: OWNED }] } })
    await r.run(['compact', '--closed'])
    expect(r.calls.filter((c) => (c[1] ?? '').includes('/comments'))).toEqual([])
  })

  it('counts what a run would re-key on --dry-run, and posts nothing', async () => {
    const r = rig({ repos: { [REPO]: [{ number: 2, body: FOLDED_BEFORE, comments: [acceptedItemComment(OLD_TEXT)] }] } })
    const result = await r.run(['compact', '--closed', '--dry-run'])
    expect(result.out.at(-1)).toBe('would re-key 1 old-key accepted items; 0 cannot be re-keyed')
    expect(r.posted).toEqual([])
  })
})
