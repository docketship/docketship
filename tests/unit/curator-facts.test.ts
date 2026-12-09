// docketship#4222 (reqts/lessons.md § Curator, step 2): `facts(threadId)` reads one settled thread's PR from GitHub: the human review comments, the failing checks with their first output line, the story's repo
// and the lessons the brief carried. A fake `gh` answers each call by its arguments; no test starts `gh` or touches the network.
import { describe, expect, it } from 'vitest'
import { createThreadFacts } from '../../packages/hub/src/curator-facts.ts'
import { threadIdFor } from '../../src/core/work.ts'

type Answer = string | Error
const calls: string[] = []
function fakeGh(answers: Record<string, Answer>) {
  calls.length = 0
  return {
    async run(args: readonly string[]) {
      const key = args.join(' ')
      calls.push(key)
      const hit = Object.entries(answers).find(([prefix]) => key.startsWith(prefix))
      if (hit === undefined) throw new Error(`unexpected gh call: ${key}`)
      if (hit[1] instanceof Error) throw hit[1]
      return { stdout: hit[1], stderr: '' }
    },
  }
}
const lines = (...items: unknown[]): string => items.map((item) => JSON.stringify(item)).join('\n')

const THREAD = threadIdFor('story:acme/app#42', 'u1')
const PRS = JSON.stringify([
  { number: 90, state: 'CLOSED', body: 'Refs #420', headRefOid: 'sha-other' },
  { number: 91, state: 'OPEN', body: 'short note\n\nCloses #42', headRefOid: 'sha91' },
  { number: 88, state: 'MERGED', body: 'Closes #42', headRefOid: 'sha88' },
])

describe('createThreadFacts', () => {
  it('returns the human review comments, the failing checks with their first output line, the repo and the carried lessons', async () => {
    const gh = fakeGh({
      'pr list': PRS,
      'api --paginate repos/acme/app/pulls/91/comments': lines('rename this helper', 'drop the second test\nit repeats the first'),
      'api --paginate repos/acme/app/pulls/91/reviews': lines('please split the PR'),
      'api --paginate repos/acme/app/commits/sha91/check-runs': lines(
        { name: 'unit', id: 7, conclusion: 'failure', summary: 'FAIL tests/unit/a.test.ts\n3 failed', title: 'unit', annotations: 1 },
        { name: 'lint', id: 8, conclusion: 'timed_out', summary: '', title: 'lint', annotations: 1 },
        { name: 'e2e', id: 9, conclusion: 'failure', summary: '', title: 'e2e', annotations: 0 },
        { name: 'build', id: 10, conclusion: 'success', summary: 'built', title: 'build', annotations: 0 },
      ),
      'api repos/acme/app/check-runs/8/annotations': 'src/a.ts:3 no-unused-vars\n',
    })
    const facts = createThreadFacts({ gh, carried: () => [{ id: 'L-41', title: 'Run vitest with two workers' }] })
    expect(await facts(THREAD)).toEqual({
      repo: 'acme/app',
      reviewComments: ['rename this helper', 'drop the second test\nit repeats the first', 'please split the PR'],
      failingChecks: ['unit: FAIL tests/unit/a.test.ts', 'lint: src/a.ts:3 no-unused-vars', 'e2e: failure'],
      carried: [{ id: 'L-41', title: 'Run vitest with two workers' }],
    })
  })

  it('picks the newest PR whose body closes or refs the story, and not one that names #420', async () => {
    const gh = fakeGh({ 'pr list': PRS, 'api --paginate repos/acme/app/pulls/91/comments': '', 'api --paginate repos/acme/app/pulls/91/reviews': '', 'api --paginate repos/acme/app/commits/sha91/check-runs': '' })
    await createThreadFacts({ gh })(THREAD)
    expect(calls.some((call) => call.includes('pulls/91/comments'))).toBe(true)
    expect(calls.some((call) => call.includes('pulls/90/') || call.includes('pulls/88/'))).toBe(false)
  })

  it('names the story repo and empty facts when the story has no PR', async () => {
    const facts = createThreadFacts({ gh: fakeGh({ 'pr list': '[]' }) })
    expect(await facts(THREAD)).toEqual({ repo: 'acme/app', reviewComments: [], failingChecks: [], carried: [] })
  })

  it('names repo * and empty facts for a thread that names no story', async () => {
    const gh = fakeGh({})
    expect(await createThreadFacts({ gh })('t3-plain-thread')).toEqual({ repo: '*', reviewComments: [], failingChecks: [], carried: [] })
    expect(calls).toEqual([])
  })

  it('takes the subject the hub resolved for an adopted thread over the thread id', async () => {
    const gh = fakeGh({ 'pr list': '[]' })
    expect(await createThreadFacts({ gh })('t3-adopted', 'story:acme/other#7')).toMatchObject({ repo: 'acme/other' })
  })

  it('caps the comments, the failing checks and the length of each line', async () => {
    const many = Array.from({ length: 25 }, (_, i) => `comment ${i} ${'x'.repeat(900)}`)
    const checks = Array.from({ length: 12 }, (_, i) => ({ name: `job${i}`, id: i, conclusion: 'failure', summary: `line ${i}`, title: '', annotations: 0 }))
    const gh = fakeGh({ 'pr list': PRS, 'api --paginate repos/acme/app/pulls/91/comments': lines(...many), 'api --paginate repos/acme/app/pulls/91/reviews': '', 'api --paginate repos/acme/app/commits/sha91/check-runs': lines(...checks) })
    const result = await createThreadFacts({ gh })(THREAD)
    expect(result.reviewComments).toHaveLength(10)
    expect(Math.max(...result.reviewComments.map((c) => c.length))).toBeLessThanOrEqual(500)
    expect(result.failingChecks).toHaveLength(8)
  })

  it('rejects when gh fails, so the run stays pending for a retry', async () => {
    const facts = createThreadFacts({ gh: fakeGh({ 'pr list': new Error('gh: HTTP 502') }) })
    await expect(facts(THREAD)).rejects.toThrow('HTTP 502')
  })
})
