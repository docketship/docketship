// docketship#4222: `serve-live` passes `curator` to `startHubServer` only when the hub config names a model command. A hub with none runs no curator and prints one line that says so.
// The command runner is injected; no test starts a model.
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { curatorHealthLine, curatorOptionsOf } from '../../packages/hub/src/curator-live.ts'
import { createCurator } from '../../packages/hub/src/curator.ts'
import { openHubStore } from '../../src/adapters/hub-store.ts'
import { ConfigSchema } from '../../src/config/config.ts'
import { threadIdFor } from '../../src/core/work.ts'
import { tmpDir } from '../helpers/tmp.ts'

const BASE = { t3Url: 'http://127.0.0.1:3773', default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' } }
const gh = { run: async () => ({ stdout: '[]', stderr: '' }) }

describe('curatorOptionsOf', () => {
  it('returns no curator options when the config has no curator command', () => {
    expect(curatorOptionsOf({}, gh)).toBeUndefined()
  })

  it('returns the model call and the facts when the config names a command', async () => {
    const seen: Array<{ file: string; args: readonly string[]; timeoutMs: number }> = []
    const options = curatorOptionsOf({ curator: { command: ['claude', '-p', '--model', 'claude-sonnet-5-5'], timeoutMs: 9_000 } }, gh, async (file, args, opts) => {
      seen.push({ file, args, timeoutMs: opts.timeoutMs })
      return { stdout: '{"add":[],"harmed":[]}' }
    })
    expect(options).toBeDefined()
    expect(await options?.curator({ repo: 'acme/app', digest: 'd', facts: { reviewComments: [], failingChecks: [] }, carried: [], candidates: [] })).toEqual({ add: [], harmed: [] })
    expect(seen).toEqual([{ file: 'claude', args: ['-p', '--model', 'claude-sonnet-5-5'], timeoutMs: 9_000 }])
    expect(await options?.facts('t3-plain')).toMatchObject({ repo: '*' })
  })
})

describe('curatorHealthLine', () => {
  it('says the curator is off and names the config key to set', () => {
    expect(curatorHealthLine({})).toBe('curator: off (the hub config has no curator.command), no settled thread proposes lessons')
  })
  it('says the curator is on and names the program', () => {
    expect(curatorHealthLine({ curator: { command: ['/usr/local/bin/claude', '-p'] } })).toBe('curator: on (model command /usr/local/bin/claude)')
  })
})

describe('config curator key', () => {
  it('accepts command and timeoutMs and rejects an unknown key', () => {
    expect(ConfigSchema.safeParse({ ...BASE, curator: { command: ['m'], timeoutMs: 5 } }).success).toBe(true)
    expect(ConfigSchema.safeParse({ ...BASE, curator: { command: ['m'], extra: 1 } }).success).toBe(false)
  })
})

describe('a settled thread through the live wiring', () => {
  it('reads the PR facts, calls the configured command once and stores the proposed lesson', async () => {
    const answers: Array<[string, string]> = [
      ['pr list', JSON.stringify([{ number: 91, body: 'Closes #42', headRefOid: 'sha91' }])],
      ['api --paginate repos/acme/app/pulls/91/comments', '"please run the goldens with -u"'],
      ['api --paginate repos/acme/app/pulls/91/reviews', ''],
      ['api --paginate repos/acme/app/commits/sha91/check-runs', JSON.stringify({ name: 'unit', id: 7, conclusion: 'failure', summary: 'brief golden differs', annotations: 0 })],
    ]
    const fakeGh = { run: async (args: readonly string[]) => ({ stdout: answers.find(([prefix]) => args.join(' ').startsWith(prefix))?.[1] ?? '', stderr: '' }) }
    const prompts: string[] = []
    const options = curatorOptionsOf({ curator: { command: ['m'] } }, fakeGh, async (_file, _args, opts) => {
      prompts.push(opts.input)
      return { stdout: '{"add":[{"title":"Regenerate goldens","text":"Regenerate the brief goldens with -u after editing a template","repo":"acme/app","paths":[]}],"harmed":[]}' }
    })
    const store = openHubStore({ path: join(tmpDir('curator-live-'), 'hub.db') })
    try {
      const curator = createCurator({ curator: options!.curator, digest: async () => '', facts: (threadId) => options!.facts(threadId), lessons: store.lessons, runs: store.curator, now: () => 1_700_000_000_000, warn: () => undefined })
      await curator.onSettled(threadIdFor('story:acme/app#42', 'u1'))
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain('please run the goldens with -u')
      expect(prompts[0]).toContain('unit: brief golden differs')
      expect(store.lessons.list({ limit: 50, skip: 0 }).lessons.map((lesson) => [lesson.text, lesson.state, lesson.repo])).toEqual([['Regenerate the brief goldens with -u after editing a template', 'proposed', 'acme/app']])
    } finally {
      store.close()
    }
  })
})
