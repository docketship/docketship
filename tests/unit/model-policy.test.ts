import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Config, ProviderInstance } from '../../src/config/config.js'
import { createModelPolicy } from '../../src/config/model-policy.js'
import { tmpDir } from '../helpers/tmp.js'

const ROOT = '/Users/owner/Sites/system/docketship'
const providers: ProviderInstance[] = [
  {
    instanceId: 'claudeAgent',
    label: 'Claude',
    models: [
      'claude-fable-5',
      'claude-fable-5-1',
      'claude-sonnet-5',
      'claude-sonnet-5-5',
      'claude-opus-4-8',
      'claude-opus-5-5',
      'claude-haiku-5-5',
    ].map((model) => ({ model, label: model })),
  },
  { instanceId: 'codex', label: 'Codex', models: [{ model: 'claude-sonnet-9', label: 'x' }] },
]

function registry(entries: unknown): string {
  const path = join(tmpDir('model-policy-'), 'projects.json')
  writeFileSync(path, JSON.stringify(entries))
  return path
}

// #145: the policy resolves its slug in the instance `settingsFor(config, root)` names.
function configFor(instanceId: string, projects: Config['projects'] = {}): Pick<Config, 'default' | 'projects'> {
  return { default: { modelSelection: { instanceId, model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'plan' }, projects }
}

function policyFor(entries: unknown, list: ProviderInstance[] = providers, config = configFor('claudeAgent')) {
  return createModelPolicy({ registryPath: registry(entries), providers: () => list, config })
}

describe('createModelPolicy', () => {
  it('prefers roles.parent.model over parent', async () => {
    const result = await policyFor([{ dir: ROOT, parent: 'sonnet', roles: { parent: { model: 'fable' } } }])(ROOT)
    expect(result).toEqual({ modelSelection: { instanceId: 'claudeAgent', model: 'claude-fable-5-1' }, policyModel: 'fable' })
  })

  it('falls back to entry.parent', async () => {
    const result = await policyFor([{ dir: ROOT, parent: 'sonnet' }])(ROOT)
    expect(result).toEqual({ modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' }, policyModel: 'sonnet' })
  })

  it('falls back to fable when the entry names no model', async () => {
    const result = await policyFor([{ dir: ROOT }])(ROOT)
    expect(result).toMatchObject({ policyModel: 'fable' })
  })

  it('compares version segments as numbers, so 5-5 beats 4-8 and 5-1 beats 5', async () => {
    const opus = await policyFor([{ dir: ROOT, parent: 'opus' }])(ROOT)
    expect(opus).toMatchObject({ modelSelection: { model: 'claude-opus-5-5' } })
    const fable = await policyFor([{ dir: ROOT, parent: 'fable' }])(ROOT)
    expect(fable).toMatchObject({ modelSelection: { model: 'claude-fable-5-1' } })
  })

  it('expands ~/ in dir', async () => {
    const result = await policyFor([{ dir: '~/Sites/system/docketship', parent: 'haiku' }])(`${process.env.HOME}/Sites/system/docketship`)
    expect(result).toMatchObject({ policyModel: 'haiku' })
  })

  it('returns a reason when no registry entry matches', async () => {
    expect(await policyFor([{ dir: '/elsewhere' }])(ROOT)).toEqual({ reason: expect.stringContaining('no registry entry') })
  })

  it('returns a reason when the registry is unreadable', async () => {
    const policy = createModelPolicy({ registryPath: '/nonexistent/projects.json', providers: () => providers, config: configFor('claudeAgent') })
    expect(await policy(ROOT)).toEqual({ reason: expect.stringContaining('registry unreadable') })
  })

  it('returns a reason for a provider other than anthropic', async () => {
    expect(await policyFor([{ dir: ROOT, provider: 'openai' }])(ROOT)).toEqual({ reason: expect.stringContaining('provider') })
  })

  it('returns a reason when roles.parent names a provider other than anthropic', async () => {
    const entry = { dir: ROOT, roles: { parent: { provider: 'openai', model: 'sonnet' } } }
    expect(await policyFor([entry])(ROOT)).toEqual({ reason: expect.stringContaining('openai') })
  })

  it('returns a reason when claudeAgent lists no matching slug', async () => {
    expect(await policyFor([{ dir: ROOT, parent: 'sonnet' }], [providers[1]!])(ROOT)).toEqual({ reason: expect.stringContaining('claudeAgent') })
    expect(await policyFor([{ dir: ROOT, parent: 'mystery' }])(ROOT)).toEqual({ reason: expect.stringContaining('mystery') })
  })

  it('resolves the slug in the instance the config default names (#145)', async () => {
    const list: ProviderInstance[] = [
      providers[0]!,
      { instanceId: 'claudeAgent_work', label: 'Claude work', models: [{ model: 'claude-sonnet-5-6', label: 'x' }] },
    ]
    const result = await policyFor([{ dir: ROOT, parent: 'sonnet' }], list, configFor('claudeAgent_work'))(ROOT)
    expect(result).toEqual({ modelSelection: { instanceId: 'claudeAgent_work', model: 'claude-sonnet-5-6' }, policyModel: 'sonnet' })
  })

  it('uses the per-project instance over the config default (#145)', async () => {
    const list: ProviderInstance[] = [
      providers[0]!,
      { instanceId: 'claudeAgent_work', label: 'Claude work', models: [{ model: 'claude-sonnet-5-6', label: 'x' }] },
    ]
    const perProject = configFor('claudeAgent', { [ROOT]: configFor('claudeAgent_work').default })
    const result = await policyFor([{ dir: ROOT, parent: 'sonnet' }], list, perProject)(ROOT)
    expect(result).toMatchObject({ modelSelection: { instanceId: 'claudeAgent_work' } })
  })

  it('names the configured instance in the miss reason (#145)', async () => {
    expect(await policyFor([{ dir: ROOT, parent: 'sonnet' }], providers, configFor('claudeAgent_work'))(ROOT)).toEqual({
      reason: expect.stringContaining('claudeAgent_work'),
    })
  })
})
