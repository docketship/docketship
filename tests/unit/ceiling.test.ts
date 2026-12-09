import { describe, expect, it } from 'vitest'
import { createPolicySource } from '../../packages/hub/src/github-read/policy-source.js'
import { applyCeiling } from '../../src/policy/ceiling.js'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EMPTY_DEFAULT_CONFIG, loadDefaultConfig, saveDefaultViews, type DefaultConfig } from '../../src/policy/default-config.js'
import type { PolicyValues } from '../../src/policy/keys.js'
import { resolvePolicy, withRepoFile } from '../../src/policy/resolver.js'
import { resolveShowFields } from '../../src/cli/commands/policy-cli.js'
import { tmpDir } from '../helpers/tmp.js'

// reqts/policy-guards.md, "The workspace ceiling caps auto_merge and risk for every repo" (#4088): a key in the default
// config that no registry entry or repo file can exceed. One cap function runs in `resolvePolicy` and in the hub's policy source.

const withCeiling = (ceiling: DefaultConfig['ceiling'], policy: PolicyValues = {}): DefaultConfig => ({ ...EMPTY_DEFAULT_CONFIG, policy, ceiling })

describe('applyCeiling', () => {
  it('caps auto_merge to false', () => {
    expect(applyCeiling({ auto_merge: true }, { auto_merge: false })).toEqual({ auto_merge: false })
  })

  it('lets auto_merge through when the ceiling allows it or names no auto_merge', () => {
    expect(applyCeiling({ auto_merge: true }, { auto_merge: true })).toEqual({ auto_merge: true })
    expect(applyCeiling({ auto_merge: true }, { risk: 'some' })).toEqual({ auto_merge: true })
    expect(applyCeiling({ auto_merge: true }, undefined)).toEqual({ auto_merge: true })
  })

  it('takes the more cautious of risk and the ceiling, in the order low, some, high', () => {
    expect(applyCeiling({ risk: 'low' }, { risk: 'some' })).toEqual({ risk: 'some' })
    expect(applyCeiling({ risk: 'some' }, { risk: 'some' })).toEqual({ risk: 'some' })
    expect(applyCeiling({ risk: 'high' }, { risk: 'some' })).toEqual({ risk: 'high' })
    expect(applyCeiling({ risk: 'low' }, { risk: 'low' })).toEqual({ risk: 'low' })
  })

  it('caps scope_risk.story the same way and leaves other scopes and an unset story alone', () => {
    expect(applyCeiling({ scope_risk: { story: 'low' } }, { risk: 'some' })).toEqual({ scope_risk: { story: 'some' } })
    expect(applyCeiling({ scope_risk: {} }, { risk: 'some' })).toEqual({ scope_risk: {} })
  })
})

describe('resolvePolicy with a ceiling', () => {
  it('caps a repo file auto_merge: true to false, keeps layer repo-file and records capped', () => {
    const keys = resolvePolicy(withCeiling({ auto_merge: false }), {}, { auto_merge: true })
    expect(keys.auto_merge).toEqual({ value: false, layer: 'repo-file', capped: { by: 'ceiling', from: true } })
  })

  it('caps the registry layer too', () => {
    const keys = resolvePolicy(withCeiling({ auto_merge: false }), { auto_merge: true })
    expect(keys.auto_merge).toEqual({ value: false, layer: 'repo-override', capped: { by: 'ceiling', from: true } })
  })

  it('caps risk and scope_risk.story to some, and leaves risk: high at high', () => {
    const ceiling = withCeiling({ risk: 'some' })
    expect(resolvePolicy(ceiling, {}, { risk: 'low' }).risk).toEqual({ value: 'some', layer: 'repo-file', capped: { by: 'ceiling', from: 'low' } })
    expect(resolvePolicy(ceiling, {}, { scope_risk: { story: 'low' } }).scope_risk).toEqual({ value: { story: 'some' }, layer: 'repo-file', capped: { by: 'ceiling', from: { story: 'low' } } })
    expect(resolvePolicy(ceiling, {}, { risk: 'high' }).risk).toEqual({ value: 'high', layer: 'repo-file' })
  })

  it('golden: a default config with no ceiling resolves every key as before, with no capped field', () => {
    const file: PolicyValues = { risk: 'low', auto_merge: true, scope_risk: { story: 'low' } }
    const keys = resolvePolicy({ ...EMPTY_DEFAULT_CONFIG, policy: { stale_after: '5d' } }, { risk: 'some' }, file)
    expect(keys.risk).toEqual({ value: 'low', layer: 'repo-file' })
    expect(keys.auto_merge).toEqual({ value: true, layer: 'repo-file' })
    expect(keys.scope_risk).toEqual({ value: { story: 'low' }, layer: 'repo-file' })
    expect(keys.stale_after).toEqual({ value: '5d', layer: 'default-config' })
    expect(Object.values(keys).filter((key) => 'capped' in key)).toEqual([])
  })
})

describe('resolvePolicy and createPolicySource agree', () => {
  const ceilings: DefaultConfig['ceiling'][] = [undefined, { auto_merge: false }, { risk: 'some' }, { risk: 'high' }, { auto_merge: false, risk: 'some' }]
  const registries: PolicyValues[] = [{}, { risk: 'low', auto_merge: true }, { risk: 'some', scope_risk: { story: 'low' } }, { risk: 'high', auto_merge: true }]
  const files: (PolicyValues | null)[] = [null, { risk: 'low' }, { auto_merge: true }, { scope_risk: { story: 'low' } }, { risk: 'high', auto_merge: true }]

  for (const ceiling of ceilings) {
    for (const registry of registries) {
      for (const file of files) {
        it(`ceiling ${JSON.stringify(ceiling)}, registry ${JSON.stringify(registry)}, file ${JSON.stringify(file)}`, () => {
          const keys = resolvePolicy(withCeiling(ceiling), registry, file)
          const shown = resolveShowFields(keys, 'story')
          const hub = createPolicySource({ projects: () => [{ tracker: 'github o/r', ...registry }], repoFile: () => file, ceiling: () => ceiling }).snapshot().repos['o/r']!
          expect(hub.autoMerge).toBe(keys.auto_merge.value === true)
          expect(hub.risk).toBe(shown.risk)
        })
      }
    }
  }

  it('hub snapshot: a repo file auto_merge: true reads false under ceiling.auto_merge: false, and a project with the file laid over it is unchanged by withRepoFile alone', () => {
    const file: PolicyValues = { auto_merge: true }
    expect(withRepoFile({ tracker: 'github o/r' }, file)).toEqual({ tracker: 'github o/r', auto_merge: true })
    const repos = createPolicySource({ projects: () => [{ tracker: 'github o/r' }], repoFile: () => file, ceiling: () => ({ auto_merge: false }) }).snapshot().repos
    expect(repos['o/r']?.autoMerge).toBe(false)
  })

  it('hub snapshot: with no ceiling dependency the repo file still wins, as before', () => {
    const repos = createPolicySource({ projects: () => [{ tracker: 'github o/r' }], repoFile: () => ({ auto_merge: true, risk: 'low' }) }).snapshot().repos
    expect(repos['o/r']).toMatchObject({ autoMerge: true, risk: 'low' })
  })

  it('hub snapshot: story_default reads the capped story risk', () => {
    const repos = createPolicySource({ projects: () => [{ tracker: 'github o/r', risk: 'low' }], ceiling: () => ({ risk: 'some' }) }).snapshot().repos
    expect(repos['o/r']).toMatchObject({ risk: 'some', storyDefault: 'proposed' })
  })
})

describe('the default config file', () => {
  it('parses a ceiling, rejects an unknown ceiling key, and keeps the ceiling when the views are saved', () => {
    const dir = tmpDir('ceiling-config-')
    const path = join(dir, 'default-config.json')
    writeFileSync(path, JSON.stringify({ ceiling: { auto_merge: false, risk: 'some' } }))
    expect(loadDefaultConfig(path).ceiling).toEqual({ auto_merge: false, risk: 'some' })
    saveDefaultViews(path, [])
    expect(loadDefaultConfig(path).ceiling).toEqual({ auto_merge: false, risk: 'some' })
    writeFileSync(path, JSON.stringify({ ceiling: { auto_mrge: false } }))
    expect(() => loadDefaultConfig(path)).toThrow(/auto_mrge/)
    writeFileSync(path, JSON.stringify({ ceiling: { risk: 'medium' } }))
    expect(() => loadDefaultConfig(path)).toThrow(/risk/)
  })
})
