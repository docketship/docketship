// docketship#3257: `docketship run post` stores a thread's Run step as a marked comment; `docketship run backfill` starts a thread on each needs-you card that asks James to run something.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setStepMachine, stepMachineName } from '../../src/core/step-machine.js'
import { parseRunComment } from '../../src/core/run-step.js'
import { runRun, type RunIo } from '../../src/cli/commands/run-cli.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

// The hub's configured step machine; `Beta` is a neutral name the tests install, not a default.
const installedStepMachine = stepMachineName()
beforeEach(() => void setStepMachine('Beta'))
afterEach(() => void setStepMachine(installedStepMachine))

const STEP = { when: { kind: 'after-merge', pr: 3260, base: 'develop' }, where: { repo: 'acme/widgets', dir: 'infra' }, command: 'pulumi up --stack prod', changes: 'the prod stack' }
const fileOf = (json: unknown): string => {
  const file = join(mkdtempSync(join(tmpdir(), 'run-cli-')), 'run.json')
  writeFileSync(file, typeof json === 'string' ? json : JSON.stringify(json))
  return file
}
const commentLines = (bodies: string[]): string => bodies.map((body, i) => JSON.stringify({ id: 100 + i, body, user: 'u', userType: 'User', createdAt: null })).join('\n') + '\n'

function postSetup(bodies: string[] = []) {
  const calls: string[][] = []
  const out: string[] = []
  const err: string[] = []
  const gh = fakeGitHub({ run: (args) => { calls.push([...args]); return args.includes('--paginate') ? commentLines(bodies) : '' } })
  const io: RunIo = { gh, out: (t) => void out.push(t), err: (t) => void err.push(t) }
  return { io, calls, out, err, writes: () => calls.filter((c) => c.includes('-X')) }
}

describe('docketship run post', () => {
  it('posts a comment that opens with the run marker and parses back to the step with its defaults filled', async () => {
    const { io, writes, out } = postSetup()
    expect(await runRun(['post', 'acme/widgets', '12', '--file', fileOf(STEP)], io)).toBe(0)
    const [write] = writes()
    expect(write?.slice(0, 4)).toEqual(['api', '-X', 'POST', 'repos/acme/widgets/issues/12/comments'])
    const body = (write?.at(-1) ?? '').replace(/^body=/, '')
    expect(parseRunComment(body)).toMatchObject({ command: 'pulumi up --stack prod', where: { machine: 'Beta', ref: 'develop', dir: 'infra' } })
    expect(out.join('')).toContain('posted the Run step on acme/widgets#12')
  })

  it('updates the run comment already there, and leaves an identical one alone', async () => {
    const first = postSetup()
    await runRun(['post', 'acme/widgets', '12', '--file', fileOf(STEP)], first.io)
    const posted = (first.writes()[0]?.at(-1) ?? '').replace(/^body=/, '')
    const same = postSetup(['chatter', posted])
    expect(await runRun(['post', 'acme/widgets', '12', '--file', fileOf(STEP)], same.io)).toBe(0)
    expect(same.writes()).toEqual([])
    const changed = postSetup(['chatter', posted])
    await runRun(['post', 'acme/widgets', '12', '--file', fileOf({ ...STEP, command: 'pulumi up --stack dev' })], changed.io)
    expect(changed.writes()[0]?.slice(0, 4)).toEqual(['api', '-X', 'PATCH', 'repos/acme/widgets/issues/comments/101'])
  })

  it('refuses a read-only step, naming where its output goes, and posts nothing', async () => {
    const { io, writes, err } = postSetup()
    expect(await runRun(['post', 'acme/widgets', '12', '--file', fileOf({ ...STEP, changes: 'read-only' })], io)).toBe(2)
    expect(err.join('')).toContain("brief's Evidence")
    expect(writes()).toEqual([])
  })

  it('refuses an invalid step with the field that failed', async () => {
    const { io, writes, err } = postSetup()
    expect(await runRun(['post', 'acme/widgets', '12', '--file', fileOf({ ...STEP, command: 'a\nb' })], io)).toBe(2)
    expect(err.join('')).toContain('command')
    expect(writes()).toEqual([])
  })
})

describe('docketship run backfill', () => {
  const row = (key: string, question: string, over: Record<string, unknown> = {}) => ({
    repo: 'acme/widgets', key,
    presentation: { actions: [{ op: 'thread-on-this' }], decision: { question, why: 'It is James’s.', brief: { what: question, why: '', evidence: '', recommendation: '', options: '' } } },
    ...over,
  })
  const rows = [
    row('story:acme/widgets#1', 'Run `pulumi up` on the prod stack?'),
    row('story:acme/widgets#2', 'Run `aws codebuild start-build` for the relay?'),
    row('story:acme/widgets#3', 'Which database should we use?'),
    { ...row('story:acme/widgets#4', 'Run `pulumi preview`?'), presentation: { actions: [{ op: 'open' }], decision: { question: 'Run `pulumi preview`?', why: 'x' } } },
    { ...row('story:acme/widgets#5', 'Run `pulumi up`?'), presentation: { actions: [{ op: 'thread-on-this' }], decision: { question: 'Run `pulumi up`?', why: 'x', run: { step: {}, gate: { open: true, label: '' }, block: '' } } } },
  ]

  function backfillSetup(apply: boolean) {
    const out: string[] = []
    const posts: Array<{ url: string; body: string }> = []
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url)
      if (init?.method === 'POST') { posts.push({ url: href, body: String(init.body) }); return new Response('{}', { status: 200 }) }
      return new Response(JSON.stringify({ data: rows }), { status: 200 })
    }) as typeof fetch
    const io: RunIo = { gh: fakeGitHub({}), out: (t) => void out.push(t), err: () => undefined, fetch: fetcher, hub: { url: 'https://hub.test', token: 't' } }
    const run = () => runRun(['backfill', ...(apply ? ['--apply'] : []), '--config', join(mkdtempSync(join(tmpdir(), 'run-cli-')), 'config.json')], io)
    return { run, out, posts }
  }

  it('dry run counts the cards that ask James to run something and starts nothing', async () => {
    const { run, out, posts } = backfillSetup(false)
    expect(await run()).toBe(0)
    expect(posts).toEqual([])
    const text = out.join('')
    expect(text).toContain('would send the instruction to story:acme/widgets#1 (thread-on-this)')
    expect(text).toContain('would send the instruction to story:acme/widgets#2 (thread-on-this)')
    expect(text).not.toContain('#3')
    expect(text).toContain('remaining story:acme/widgets#4: the card takes no text (it offers open)')
    expect(text).toContain('1 cards already carry a Run step')
    expect(text).toContain('2 would convert, 1 remaining')
  })

  // docketship#284: a card whose owner run already tells the owner what to run needs no backfill thread, and counts with the cards that carry a Run step.
  it('leaves a card that carries an owner run alone and counts it as already carrying a how-to', async () => {
    rows.push(row('story:acme/widgets#7', 'Run `pulumi up`?', { presentation: { actions: [{ op: 'thread-on-this' }], decision: { question: 'Run `pulumi up`?', why: 'x', ownerRun: { commands: ['pulumi up'], where: null, when: null, changes: null, pasteBack: null } } } }))
    try {
      const { run, out, posts } = backfillSetup(false)
      expect(await run()).toBe(0)
      expect(posts).toEqual([])
      const text = out.join('')
      expect(text).not.toContain('#7')
      expect(text).toContain('2 cards already carry a Run step')
      expect(text).toContain('2 would convert, 1 remaining')
    } finally {
      rows.pop()
    }
  })

  it('prefers the card\'s answer-with-text over reply over thread-on-this', async () => {
    rows.push(row('story:acme/widgets#6', 'Run `pulumi up`?', { presentation: { actions: [{ op: 'thread-on-this' }, { op: 'reply' }, { op: 'answer-with-text' }], decision: { question: 'Run `pulumi up`?', why: 'x' } } }))
    try {
      const { run, posts } = backfillSetup(true)
      await run()
      expect(posts.map((p) => p.url).at(-1)).toBe('https://hub.test/api/rows/story%3Aacme%2Fwidgets%236:answer-with-text')
    } finally {
      rows.pop()
    }
  })

  it('--apply starts one thread per card through the row text action, telling it to run read-only steps itself', async () => {
    const { run, out, posts } = backfillSetup(true)
    expect(await run()).toBe(0)
    expect(posts.map((p) => p.url)).toEqual([
      'https://hub.test/api/rows/story%3Aacme%2Fwidgets%231:thread-on-this',
      'https://hub.test/api/rows/story%3Aacme%2Fwidgets%232:thread-on-this',
    ])
    const text = (JSON.parse(posts[0]!.body) as { text: string }).text
    expect(text).toContain('run it yourself on Beta')
    expect(text).toContain('Do not run it')
    expect(out.join('')).toContain('2 converted, 1 remaining')
  })
})
