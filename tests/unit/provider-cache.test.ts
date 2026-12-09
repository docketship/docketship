import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ProviderInstance } from '../../src/config/config.js'
import { readInstanceAccounts, readInstanceWorkspaces, readProviderCache, resolveProviders } from '../../src/t3/provider-cache.js'
import { tmpDir } from '../helpers/tmp.js'

function cacheDir(): string {
  return tmpDir('picker-t3-cache-')
}

function write(dir: string, instanceId: string, body: unknown): void {
  writeFileSync(join(dir, `${instanceId}.json`), typeof body === 'string' ? body : JSON.stringify(body))
}

const READY = {
  instanceId: 'claudeAgent',
  displayName: 'Example-org',
  enabled: true,
  installed: true,
  status: 'ready',
  models: [
    { slug: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { slug: 'claude-fable-5-1', name: 'Claude Fable 5.1' },
  ],
}

describe('readProviderCache', () => {
  it('lists an enabled, ready instance mapped to instanceId/label/models', () => {
    const dir = cacheDir()
    write(dir, 'claudeAgent', READY)
    expect(readProviderCache(dir)).toEqual<ProviderInstance[]>([
      {
        instanceId: 'claudeAgent',
        label: 'Example-org',
        models: [
          { model: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
          { model: 'claude-fable-5-1', label: 'Claude Fable 5.1' },
        ],
      },
    ])
  })

  // #804: the reasoning select of a model's capabilities keeps T3's option order and default; a model with none has no `reasoning` key.
  it('maps a model\'s Reasoning select to reasoning levels in cache order (#804)', () => {
    const dir = cacheDir()
    const select = (id: string, label: string, options: unknown[]) => ({ id, label, type: 'select', options })
    write(dir, 'claudeAgent', {
      ...READY,
      models: [
        {
          slug: 'claude-opus-4-5',
          name: 'Opus 4.5',
          capabilities: {
            optionDescriptors: [
              { id: 'thinking', label: 'Thinking', type: 'boolean' },
              select('effort', 'Reasoning', [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium', isDefault: true }, { id: 'high', label: 'High' }, { id: 'max', label: 'Max' }]),
            ],
          },
        },
        { slug: 'plain', name: 'Plain', capabilities: { optionDescriptors: [select('context', 'Context window', [{ id: '1m', label: '1M' }])] } },
        { slug: 'bare', name: 'Bare' },
      ],
    })
    write(dir, 'opencode', {
      ...READY,
      instanceId: 'opencode',
      models: [{ slug: 'mimo-v2.6-pro', name: 'MiMo', capabilities: { optionDescriptors: [select('variant', 'Reasoning', [{ id: 'none', label: 'None' }, { id: 'thinking', label: 'Thinking' }])] } }],
    })
    const [claude, opencode] = readProviderCache(dir)
    expect(claude?.models).toEqual([
      { model: 'claude-opus-4-5', label: 'Opus 4.5', reasoning: { optionId: 'effort', levels: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }, { id: 'max', label: 'Max' }], defaultLevel: 'medium' } },
      { model: 'plain', label: 'Plain' },
      { model: 'bare', label: 'Bare' },
    ])
    expect(opencode?.models[0]?.reasoning).toEqual({ optionId: 'variant', levels: [{ id: 'none', label: 'None' }, { id: 'thinking', label: 'Thinking' }] })
  })

  it('excludes a disabled instance', () => {
    const dir = cacheDir()
    write(dir, 'claudeAgent', READY)
    write(dir, 'antigravity', { instanceId: 'antigravity', displayName: 'Antigravity', enabled: false, installed: false, status: 'disabled', models: [] })
    expect(readProviderCache(dir).map((p) => p.instanceId)).toEqual(['claudeAgent'])
  })

  it('excludes an enabled instance whose status is not ready', () => {
    const dir = cacheDir()
    write(dir, 'claudeAgent', READY)
    write(dir, 'grok', {
      instanceId: 'grok',
      displayName: 'Grok',
      enabled: true,
      installed: false,
      status: 'error',
      models: [{ slug: 'grok-build', name: 'Grok Build' }],
    })
    expect(readProviderCache(dir).map((p) => p.instanceId)).toEqual(['claudeAgent'])
  })

  it('skips a malformed file and warns naming it, without failing the whole read', () => {
    const dir = cacheDir()
    write(dir, 'claudeAgent', READY)
    write(dir, 'broken', 'not json')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const result = readProviderCache(dir)
    expect(result.map((p) => p.instanceId)).toEqual(['claudeAgent'])
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0]?.[0]).toContain(join(dir, 'broken.json'))
    warnSpy.mockRestore()
  })

  it('returns an empty array for a directory that does not exist', () => {
    expect(readProviderCache(join(tmpdir(), 'picker-t3-cache-does-not-exist'))).toEqual([])
  })
})

describe('resolveProviders', () => {
  it('prefers the cache when it has a ready instance', () => {
    const dir = cacheDir()
    write(dir, 'claudeAgent', READY)
    const configProviders: ProviderInstance[] = [{ instanceId: 'openaiAgent', label: 'OpenAI', models: [{ model: 'gpt-5', label: 'GPT-5' }] }]
    const result = resolveProviders({ providers: configProviders, t3CacheDir: dir })
    expect(result.map((p) => p.instanceId)).toEqual(['claudeAgent'])
  })

  it('falls back to the config providers array when the cache dir yields nothing', () => {
    const dir = cacheDir()
    const configProviders: ProviderInstance[] = [{ instanceId: 'openaiAgent', label: 'OpenAI', models: [{ model: 'gpt-5', label: 'GPT-5' }] }]
    expect(resolveProviders({ providers: configProviders, t3CacheDir: dir })).toEqual(configProviders)
  })
})

describe('readInstanceAccounts (#808)', () => {
  it('maps the auth email of each enabled, ready instance to its instance id, and skips one without an email', () => {
    const dir = cacheDir()
    write(dir, 'claudeAgent_example-org', { ...READY, instanceId: 'claudeAgent_example-org', auth: { status: 'authenticated', email: 'Owner@Example.com' } })
    write(dir, 'claudeAgent', { ...READY, enabled: false, auth: { status: 'unknown' } })
    write(dir, 'opencode', { ...READY, instanceId: 'opencode' })
    expect(readInstanceAccounts(dir)).toEqual({ 'owner@example.com': 'claudeAgent_example-org' })
  })
  it('reads a missing directory as no accounts', () => expect(readInstanceAccounts('/nonexistent-cache-dir-808')).toEqual({}))

  // T3's caches no longer carry auth.email (#3784). Its settings.json names each instance's claude-swap session home, whose .claude.json holds the login.
  describe('from T3 settings homePath', () => {
    function t3Root(): { root: string; cache: string; home: string } {
      const root = tmpDir('picker-t3-root-')
      const cache = join(root, '.t3', 'caches')
      mkdirSync(cache, { recursive: true })
      mkdirSync(join(root, '.t3', 'userdata'), { recursive: true })
      return { root, cache, home: root }
    }
    function session(root: string, name: string, email: string | null): void {
      mkdirSync(join(root, 'sessions', name), { recursive: true })
      writeFileSync(join(root, 'sessions', name, '.claude.json'), JSON.stringify(email === null ? { numStartups: 1 } : { oauthAccount: { emailAddress: email } }))
    }
    function settings(root: string, instances: Record<string, unknown>): void {
      writeFileSync(join(root, '.t3', 'userdata', 'settings.json'), JSON.stringify({ providerInstances: instances }))
    }

    it('maps the login in each ready instance’s homePath .claude.json, expanding a leading ~', () => {
      const { root, cache, home } = t3Root()
      write(cache, 'claudeAgent', { ...READY, auth: { status: 'authenticated' } })
      write(cache, 'claudeAgent_2', { ...READY, instanceId: 'claudeAgent_2', auth: { status: 'authenticated' } })
      session(root, '1-owner_example.com', 'Owner@Example.com')
      session(root, '2-work_example.org', 'work@example.org')
      settings(root, {
        claudeAgent: { driver: 'claudeAgent', config: { homePath: '~/sessions/1-owner_example.com' } },
        claudeAgent_2: { driver: 'claudeAgent', config: { homePath: join(root, 'sessions', '2-work_example.org') } },
      })
      expect(readInstanceAccounts(cache, { home })).toEqual({ 'owner@example.com': 'claudeAgent', 'work@example.org': 'claudeAgent_2' })
    })

    it('skips a disabled instance, a home with no login, and an instance with no homePath; a cache email wins', () => {
      const { root, cache, home } = t3Root()
      write(cache, 'claudeAgent', { ...READY, enabled: false })
      write(cache, 'claudeAgent_2', { ...READY, instanceId: 'claudeAgent_2' })
      write(cache, 'claudeAgent_3', { ...READY, instanceId: 'claudeAgent_3' })
      write(cache, 'claudeAgent_4', { ...READY, instanceId: 'claudeAgent_4', auth: { status: 'authenticated', email: 'cache@example.com' } })
      session(root, 'a', 'off@example.com')
      session(root, 'b', null)
      session(root, 'd', 'home@example.com')
      settings(root, {
        claudeAgent: { config: { homePath: '~/sessions/a' } },
        claudeAgent_2: { config: { homePath: '~/sessions/b' } },
        claudeAgent_3: { config: {} },
        claudeAgent_4: { config: { homePath: '~/sessions/d' } },
      })
      expect(readInstanceAccounts(cache, { home })).toEqual({ 'cache@example.com': 'claudeAgent_4' })
    })

    it('reads a missing or unparseable settings.json as no homePath accounts', () => {
      const { root, cache, home } = t3Root()
      write(cache, 'claudeAgent', { ...READY })
      expect(readInstanceAccounts(cache, { home })).toEqual({})
      writeFileSync(join(root, '.t3', 'userdata', 'settings.json'), 'not json')
      expect(readInstanceAccounts(cache, { home })).toEqual({})
    })
  })
})

describe('readInstanceWorkspaces', () => {
  it('maps each instance in settings.json to its homePath .claude.json oauthAccount.organizationUuid', () => {
    const root = tmpDir('picker-t3-ws-')
    mkdirSync(join(root, '.t3', 'userdata'), { recursive: true })
    mkdirSync(join(root, 'sessions', 'team'), { recursive: true })
    mkdirSync(join(root, 'sessions', 'ultra'), { recursive: true })
    writeFileSync(join(root, 'sessions', 'team', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'a@example.com', organizationUuid: 'org-team-uuid' } }))
    writeFileSync(join(root, 'sessions', 'ultra', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'b@example.com', organizationUuid: 'org-ultra-uuid' } }))
    writeFileSync(
      join(root, '.t3', 'userdata', 'settings.json'),
      JSON.stringify({
        providerInstances: {
          claudeAgent: { config: { homePath: '~/sessions/team' } },
          claudeAgent_2: { config: { homePath: join(root, 'sessions', 'ultra') } },
        },
      }),
    )
    expect(readInstanceWorkspaces({ settingsPath: join(root, '.t3', 'userdata', 'settings.json'), home: root })).toEqual({
      claudeAgent: 'org-team-uuid',
      claudeAgent_2: 'org-ultra-uuid',
    })
  })

  it('ignores sibling providers with empty homePath or null config so Claude workspaces and accounts still resolve', () => {
    const root = tmpDir('picker-t3-ws-empty-')
    const cache = join(root, '.t3', 'caches')
    mkdirSync(cache, { recursive: true })
    mkdirSync(join(root, '.t3', 'userdata'), { recursive: true })
    mkdirSync(join(root, 'sessions', 'team'), { recursive: true })
    write(cache, 'claudeAgent', { ...READY, auth: { status: 'authenticated' } })
    writeFileSync(join(root, 'sessions', 'team', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'team@example.com', organizationUuid: 'org-team-uuid' } }))
    writeFileSync(
      join(root, '.t3', 'userdata', 'settings.json'),
      JSON.stringify({
        providerInstances: {
          claudeAgent: { config: { homePath: '~/sessions/team' } },
          codex: { config: { homePath: '' } },
          antigravity: { config: null },
          broken: 'not-an-object',
        },
      }),
    )
    expect(readInstanceWorkspaces({ settingsPath: join(root, '.t3', 'userdata', 'settings.json'), home: root })).toEqual({
      claudeAgent: 'org-team-uuid',
    })
    expect(readInstanceAccounts(cache, { home: root })).toEqual({
      'team@example.com': 'claudeAgent',
    })
  })
})
