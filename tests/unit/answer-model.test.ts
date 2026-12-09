// docketship#2700: the answer pass's model call runs the configured command with the brief on stdin. No test spawns a process: the runner is injected.
import { describe, expect, it } from 'vitest'
import { createCommandAnswerer } from '../../src/adapters/answer-model.ts'
import { OWNER_ONLY_DEFAULT, type AnswerContext } from '../../src/core/answer-pass.ts'

const ctx: AnswerContext = { threadId: 'dk.x.1', question: 'Which backoff?', askedAt: '2026-11-09T20:00:00.000Z', repo: 'acme/app', story: 8, ownerOnly: OWNER_ONLY_DEFAULT, issueBody: '## Done when\n- test: x', issueState: 'open', prs: [{ number: 99, title: 'fix: backoff', state: 'MERGED', mergedAt: '2026-11-09T19:00:00Z' }] }

describe('createCommandAnswerer', () => {
  it('sends the brief on stdin and reads the decision from stdout', async () => {
    const calls: Array<{ file: string; args: readonly string[]; input: string; timeoutMs: number }> = []
    const answerer = createCommandAnswerer(['claude', '-p', '--model', 'claude-sonnet-5-5'], 5_000, async (file, args, opts) => {
      calls.push({ file, args, ...opts })
      return { stdout: '{"decision":"answer","answer":"Use 2 s.","rejected":"1 s"}' }
    })
    expect(await answerer(ctx)).toEqual({ kind: 'answer', text: 'Use 2 s.', rejected: '1 s' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ file: 'claude', args: ['-p', '--model', 'claude-sonnet-5-5'], timeoutMs: 5_000 })
    expect(calls[0]?.input).toContain('Which backoff?')
    expect(calls[0]?.input).toContain('#99 MERGED')
    expect(calls[0]?.input).toContain('secret, service-restart')
  })

  it('reads output it cannot parse as a decline', async () => {
    const answerer = createCommandAnswerer(['m'], 1_000, async () => ({ stdout: 'sure, go with 2 s' }))
    expect(await answerer(ctx)).toMatchObject({ kind: 'decline' })
  })

  it('rejects when the command fails, so the pass hands the question to James', async () => {
    const answerer = createCommandAnswerer(['m'], 1_000, async () => { throw new Error('exit 1') })
    await expect(answerer(ctx)).rejects.toThrow('exit 1')
  })
})
