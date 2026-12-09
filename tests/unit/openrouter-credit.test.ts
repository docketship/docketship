import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { selectModel, selectionLine, type SelectDeps } from '../../src/model-select/select.js'
import { openRouterApiKey, openRouterDeps } from '../../src/model-select/openrouter-key.js'
import { tmpDir } from '../helpers/tmp.js'

// #851: one launch is priced from the selected cell's model, and the key comes from the env or OpenCode's config.
const swap = (percent: number) => `Accounts:\n  1: a@x (active)\n     ├ 7d:     ${percent}%\n`
const deps = (over: Partial<SelectDeps> = {}): SelectDeps => ({
  env: {},
  fetch: async () => new Response('{}'),
  runSwap: async () => swap(90),
  issueText: async () => ({ title: 't', body: 'Triage: Standard' }),
  config: { overflow: true },
  ...over,
})
const input = { repo: 'o/r', number: 1, title: 't' }
const PRO = { instanceId: 'opencode', model: 'openrouter/google/gemini-3.8-pro' }
const prices: Record<string, number> = { 'openrouter/~z-ai/glm-flash-latest': 1, 'openrouter/google/gemini-3.8-pro': 10 }

describe('selectModel prices one launch from the selected cell model (#851)', () => {
  it('a flash cell and a pro cell with the same credit give different answers', async () => {
    const price = vi.fn(async (model: string) => prices[model] ?? null)
    const key = async () => ({ limitRemaining: 0.5 })
    const flash = await selectModel(deps({ openRouterKey: key, openRouterPrice: price }), input)
    const pro = await selectModel(deps({ openRouterKey: key, openRouterPrice: price, config: { overflow: true, table: { daily: { openrouter: PRO } } } }), input)
    expect(flash.lane).toBe('openrouter')
    expect(pro.lane).toBe('claude')
    expect(price.mock.calls.map((c) => c[0])).toEqual(['openrouter/~z-ai/glm-flash-latest', 'openrouter/google/gemini-3.8-pro'])
    expect(pro.notes.join(' ')).toMatch(/gemini-3\.8-pro at \$10\/Mtok/)
  })

  it('prices a model OpenRouter does not list at the fixed $3 per million and notes it', async () => {
    const s = await selectModel(deps({ openRouterKey: async () => ({ limitRemaining: 0.3 }), openRouterPrice: async () => null }), input)
    expect(s.lane).toBe('claude')
    expect(s.notes.join(' ')).toMatch(/no openrouter price for openrouter\/~z-ai\/glm-flash-latest/)
  })

  it('reads the key credit on a Claude-lane pick too, and the log line carries it', async () => {
    const s = await selectModel(deps({ runSwap: async () => swap(10), openRouterKey: async () => ({ limitRemaining: 4.25 }) }), input)
    expect(s.lane).toBe('claude')
    expect(s.openRouterCreditUsd).toBe(4.25)
    expect(selectionLine('t-1', s)).toMatch(/^model-select t-1: .*lane=claude .*openrouter_credit=4\.25/)
  })

  it('logs the weekly remaining beside the credit, and names the weekly allowance when it blocks the lane (#3316)', async () => {
    const weekly = { source: 'config' as const, allowanceUsd: 20, spendUsd: 20, remainingUsd: 0, resetsAt: null }
    const s = await selectModel(deps({ openRouterKey: async () => ({ limitRemaining: 50, weekly }) }), input)
    expect(s.lane).toBe('claude')
    expect(s.openRouterWeekRemainingUsd).toBe(0)
    expect(selectionLine('t', s)).toMatch(/openrouter_credit=50\.00 openrouter_week_remaining=0\.00/)
    expect(s.notes.join(' ')).toMatch(/weekly allowance has \$0\.00 left of \$20\.00/)
  })

  it('logs openrouter_credit=unlimited for a key with no limit, and no credit field with no key', async () => {
    const unlimited = await selectModel(deps({ openRouterKey: async () => ({ limitRemaining: null }) }), input)
    expect(selectionLine('t', unlimited)).toMatch(/openrouter_credit=unlimited/)
    expect(selectionLine('t', await selectModel(deps(), input))).not.toMatch(/openrouter_credit/)
  })
})

describe('openRouterApiKey (#851)', () => {
  const home = () => tmpDir('or-home-')
  const opencode = (dir: string, apiKey: string) => {
    mkdirSync(join(dir, '.config', 'opencode'), { recursive: true })
    writeFileSync(join(dir, '.config', 'opencode', 'opencode.jsonc'), `{\n  // OpenRouter for the overflow lane\n  "provider": { "openrouter": { "options": { "apiKey": "${apiKey}", "baseURL": "https://openrouter.ai/api/v1" } } }\n}\n`)
  }

  // #890: the bridge's env file (`~/.config/docketship/env`) holds OPENROUTER_API_KEY, so a regenerated launchd plist cannot drop it.
  it('reads OPENROUTER_API_KEY from the env file when the process env has none', () => {
    const dir = home()
    writeFileSync(join(dir, 'env'), 'TYPESAFE_API_KEY=tk\nOPENROUTER_API_KEY=sk-or-file\n')
    expect(openRouterApiKey({ env: {}, home: dir, envFile: join(dir, 'env') })).toBe('sk-or-file')
  })
  it('prefers the process env over the env file, and the env file over the OpenCode config', () => {
    const dir = home()
    opencode(dir, 'sk-config')
    writeFileSync(join(dir, 'env'), 'OPENROUTER_API_KEY=sk-or-file\n')
    expect(openRouterApiKey({ env: { OPENROUTER_API_KEY: 'sk-env' }, home: dir, envFile: join(dir, 'env') })).toBe('sk-env')
    expect(openRouterApiKey({ env: {}, home: dir, envFile: join(dir, 'env') })).toBe('sk-or-file')
    expect(openRouterApiKey({ env: {}, home: dir, envFile: join(dir, 'no-such-env') })).toBe('sk-config')
  })
  it('takes OPENROUTER_API_KEY first', () => {
    const dir = home()
    opencode(dir, 'sk-config')
    expect(openRouterApiKey({ env: { OPENROUTER_API_KEY: 'sk-env' }, home: dir })).toBe('sk-env')
  })
  it("reads the {file:} key OpenCode's config names, with ~ as home", () => {
    const dir = home()
    mkdirSync(join(dir, '.secrets'))
    writeFileSync(join(dir, '.secrets', 'openrouter-key'), 'sk-or-file\n')
    opencode(dir, '{file:~/.secrets/openrouter-key}')
    expect(openRouterApiKey({ env: {}, home: dir })).toBe('sk-or-file')
  })
  it('reads an {env:} key and a literal key from the config', () => {
    const dir = home()
    opencode(dir, '{env:OR_KEY}')
    expect(openRouterApiKey({ env: { OR_KEY: 'sk-or-env2' }, home: dir })).toBe('sk-or-env2')
    opencode(dir, 'sk-or-literal')
    expect(openRouterApiKey({ env: {}, home: dir })).toBe('sk-or-literal')
  })
  it('is undefined with no env key and no OpenCode config', () => {
    expect(openRouterApiKey({ env: {}, home: home() })).toBeUndefined()
  })
})

describe('openRouterDeps (#851)', () => {
  const models = { data: [{ id: 'z-ai/glm-5.3-flash', pricing: { prompt: '0.0000003', completion: '0.0000012' } }] }
  const fake = () =>
    vi.fn(async (url: unknown) =>
      String(url).endsWith('/models') ? new Response(JSON.stringify(models)) : new Response(JSON.stringify({ data: { limit_remaining: 2.5 } })),
    ) as unknown as typeof fetch & ReturnType<typeof vi.fn>

  it('is empty with no key', () => {
    expect(openRouterDeps({ env: {}, home: tmpDir('or-home-'), fetch: fake() })).toEqual({})
  })
  it('reads the key credit with the key as bearer, and prices a cell model from /models once per window', async () => {
    const f = fake()
    const d = openRouterDeps({ env: { OPENROUTER_API_KEY: 'sk-test' }, home: '/nonexistent', fetch: f })
    expect(await d.openRouterKey?.()).toEqual({ limitRemaining: 2.5 })
    const keyCall = f.mock.calls.find((c) => String(c[0]).endsWith('/key')) as [string, { headers: Record<string, string> }]
    expect(keyCall[1].headers.authorization).toBe('Bearer sk-test')
    expect(await d.openRouterPrice?.('openrouter/z-ai/glm-5.3-flash')).toBeCloseTo(1.2)
    expect(await d.openRouterPrice?.('openrouter/unknown/model')).toBeNull()
    expect(f.mock.calls.filter((c) => String(c[0]).endsWith('/models'))).toHaveLength(1)
  })
})
