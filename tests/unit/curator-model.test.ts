// docketship#4222 (reqts/lessons.md § Curator, step 3): the curator's model call as a configured command. The prompt goes to the command's stdin and one JSON reply comes back on stdout.
// The test replays tests/fixtures/lessons/curator-exchange.json through an injected runner; no test starts the command or touches the network.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createCommandCurator } from '../../src/adapters/curator-model.ts'
import { curatorPrompt, parseCuratorStdout } from '../../src/core/curator-prompt.ts'
import { CuratorReplySchema, type CuratorInput } from '../../src/core/lesson-delta.ts'

interface Exchange {
  command: [string, ...string[]]
  input: CuratorInput
  stdout: string
}
const EXCHANGE = JSON.parse(readFileSync(new URL('../fixtures/lessons/curator-exchange.json', import.meta.url), 'utf8')) as Exchange

describe('createCommandCurator', () => {
  it('returns a reply that passes CuratorReplySchema for a recorded exchange', async () => {
    const calls: Array<{ file: string; args: readonly string[]; input: string; timeoutMs: number }> = []
    const curator = createCommandCurator(EXCHANGE.command, 5_000, async (file, args, opts) => {
      calls.push({ file, args, ...opts })
      return { stdout: EXCHANGE.stdout }
    })
    const reply = CuratorReplySchema.parse(await curator(EXCHANGE.input))
    expect(reply.add.map((add) => add.title)).toEqual(['Regenerate brief goldens'])
    expect(reply.harmed).toEqual([{ id: 'L-41', reason: 'the thread ran vitest bare after the lesson and was corrected' }])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ file: 'claude', args: ['-p', '--model', 'claude-sonnet-5-5'], timeoutMs: 5_000 })
  })

  it('sends the stored lessons it may supersede, and tells the model how to name one (#4223)', async () => {
    let sent = ''
    const curator = createCommandCurator(['m'], 1_000, async (_file, _args, opts) => {
      sent = opts.input
      return { stdout: '{"add":[],"harmed":[]}' }
    })
    await curator({ ...EXCHANGE.input, candidates: [{ id: 'L-77', title: 'Run vitest bare', text: 'Run vitest bare to save time' }] })
    for (const part of ['L-77', 'Run vitest bare to save time', 'supersedes']) expect(sent).toContain(part)
    await curator({ ...EXCHANGE.input, candidates: [] })
    expect(sent).toContain('Stored lessons that may share words with this thread:\n(none)')
  })

  it('sends the digest, the review comments, the failing checks and the carried lessons on stdin', async () => {
    let sent = ''
    const curator = createCommandCurator(['m'], 1_000, async (_file, _args, opts) => {
      sent = opts.input
      return { stdout: '{"add":[],"harmed":[]}' }
    })
    await curator({ ...EXCHANGE.input, facts: { reviewComments: ['please rename this helper'], failingChecks: ['unit: 3 tests failed'] } })
    expect(sent).toBe(curatorPrompt({ ...EXCHANGE.input, facts: { reviewComments: ['please rename this helper'], failingChecks: ['unit: 3 tests failed'] } }))
    for (const part of ['acme/app', 'regenerate the goldens with -u', 'please rename this helper', 'unit: 3 tests failed', 'L-41', 'Run vitest with two workers']) expect(sent).toContain(part)
  })

  it('rejects when the command fails, so the curator writes nothing', async () => {
    const curator = createCommandCurator(['m'], 1_000, async () => { throw new Error('exit 1') })
    await expect(curator(EXCHANGE.input)).rejects.toThrow('exit 1')
  })

  it('rejects stdout that holds no JSON object', async () => {
    const curator = createCommandCurator(['m'], 1_000, async () => ({ stdout: 'I would add a lesson about goldens.' }))
    await expect(curator(EXCHANGE.input)).rejects.toThrow(/no JSON object/)
  })

  it('returns a reply that fails the schema unchanged, for the curator to reject', async () => {
    const curator = createCommandCurator(['m'], 1_000, async () => ({ stdout: '{"add":"none"}' }))
    expect(CuratorReplySchema.safeParse(await curator(EXCHANGE.input)).success).toBe(false)
  })
})

describe('parseCuratorStdout', () => {
  it('reads bare JSON', () => {
    expect(parseCuratorStdout('{"add":[]}')).toEqual({ add: [] })
  })
  it('reads the first fenced block when prose surrounds it', () => {
    expect(parseCuratorStdout('ok\n```json\n{"add":[]}\n```\nthanks')).toEqual({ add: [] })
  })
  it('reads the outermost object when braces appear in a string', () => {
    expect(parseCuratorStdout('{"add":[{"title":"t","text":"use {x}","repo":"*","paths":[]}]}')).toMatchObject({ add: [{ text: 'use {x}' }] })
  })
})
