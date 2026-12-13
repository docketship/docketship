// #168: `dryRunStory` runs the `cmd:` items of an open story at a commit of another repo, with no status, comment or body write. The shell and `gh` are fakes.
import { describe, expect, it } from 'vitest'
import { dryRunStory, type DoneCheckIo } from '../../src/done-check/done-check.js'
import { sourceReply } from '../helpers/done-check-source.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

const SHA = 'c'.repeat(40)
const DONE_WHEN = (...bullets: string[]): string => `intro\n\n## Done when\n\n${bullets.map((b) => `- ${b}`).join('\n')}\n`

function setup(body: string, exitOf: (command: string) => number, extra: { trusted?: boolean } = {}) {
  const calls: string[][] = []
  const ran: string[] = []
  let cleaned = 0
  const io: DoneCheckIo = {
    gh: fakeGitHub({ run: (args) => {
      calls.push([...args])
      return sourceReply(args, { 10: extra.trusted === false ? { body, author: { login: 'stranger', association: 'NONE' } } : body }) ?? ''
    } }),
    checkout: async () => { throw new Error('the head checkout must not run') },
    checkoutAt: async (sha) => {
      expect(sha).toBe(SHA)
      return { dir: '/tmp/dry-run-wt', cleanup: async () => void (cleaned += 1) }
    },
    exec: async (command) => (ran.push(command), { code: exitOf(command), output: '' }),
    nodeBinDir: () => '/usr/bin',
    pathExists: () => true,
    out: () => {},
    err: () => {},
  }
  return { io, calls, ran, cleaned: () => cleaned }
}

describe('dryRunStory', () => {
  it('runs each cmd: item at the commit, reports pass and fail per item, removes the scratch worktree and posts nothing', async () => {
    const { io, calls, ran, cleaned } = setup(DONE_WHEN('`cmd:` `true`', '`cmd:` `false`'), (c) => (c === 'false' ? 1 : 0))
    const result = await dryRunStory(io, { repo: 'old/tracker', number: 10 }, SHA)
    if (result.kind !== 'ran') throw new Error(`expected ran, got ${result.kind}`)
    expect(ran).toEqual(['true', 'false'])
    expect(result.results.map((r) => r.status)).toEqual(['pass', 'fail'])
    expect(cleaned()).toBe(1)
    expect(calls.filter((c) => c.includes('POST') || c.includes('PATCH') || c[1]?.includes('statuses') === true || c[0] === 'pr')).toEqual([])
  })

  it('reports a story with no cmd: item as ran with no results', async () => {
    const { io, ran } = setup(DONE_WHEN('`test:` it works'), () => 0)
    const result = await dryRunStory(io, { repo: 'old/tracker', number: 10 }, SHA)
    expect(result).toMatchObject({ kind: 'ran', results: [] })
    expect(ran).toEqual([])
  })

  it('runs nothing when the story body comes from an untrusted author', async () => {
    const { io, ran } = setup(DONE_WHEN('`cmd:` `true`'), () => 0, { trusted: false })
    const result = await dryRunStory(io, { repo: 'old/tracker', number: 10 }, SHA)
    expect(result.kind).toBe('untrusted')
    expect(ran).toEqual([])
  })
})
