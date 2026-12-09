import { describe, expect, it, vi } from 'vitest'
import { withStartEnvironment } from '../../src/page/launch-environment.js'

const ENVS = [{ id: 'auto', label: 'Auto' }, { id: 'local', label: 'This machine' }, { id: 'remote-b', label: 'Remote B' }]
const storageWith = (entries: Record<string, string>) => ({ getItem: (k: string) => entries[k] ?? null, setItem: vi.fn(), removeItem: vi.fn() })

describe('withStartEnvironment', () => {
  it('a Start on the home sends the environment Rows saved for that repo', async () => {
    const act = vi.fn(async () => ({ ok: true }))
    const wrapped = withStartEnvironment(act, { loadProviders: async () => ({ environments: ENVS }), storage: storageWith({ 'startEnvironment:o/r': 'remote-b' }) })
    await wrapped('story:o/r#7', 'start')
    expect(act).toHaveBeenCalledWith('story:o/r#7', 'start', { environmentId: 'remote-b' })
  })

  it('a Needs answer keeps its text and adds Auto when the repo has no saved choice', async () => {
    const act = vi.fn(async () => ({ ok: true }))
    const wrapped = withStartEnvironment(act, { loadProviders: async () => ({ environments: ENVS }), storage: storageWith({}) })
    await wrapped('story:o/r#7', 'answer', { text: 'yes' })
    expect(act).toHaveBeenCalledWith('story:o/r#7', 'answer', { text: 'yes', environmentId: 'auto' })
  })

  it('an op that launches no thread goes through unchanged and reads no providers', async () => {
    const act = vi.fn(async () => ({ ok: true }))
    const loadProviders = vi.fn(async () => ({ environments: ENVS }))
    await withStartEnvironment(act, { loadProviders, storage: storageWith({}) })('story:o/r#7', 'fix')
    expect(act).toHaveBeenCalledWith('story:o/r#7', 'fix', undefined)
    expect(loadProviders).not.toHaveBeenCalled()
  })

  it('one environment, or a providers read that fails, sends no environment (the bridge runs it locally)', async () => {
    const act = vi.fn(async () => ({ ok: true }))
    await withStartEnvironment(act, { loadProviders: async () => ({ environments: [ENVS[1]!] }), storage: storageWith({}) })('story:o/r#7', 'start')
    await withStartEnvironment(act, { loadProviders: async () => { throw new Error('down') }, storage: storageWith({}) })('story:o/r#8', 'review')
    expect(act).toHaveBeenNthCalledWith(1, 'story:o/r#7', 'start', undefined)
    expect(act).toHaveBeenNthCalledWith(2, 'story:o/r#8', 'review', undefined)
  })

  it('reads the providers once per repo', async () => {
    const act = vi.fn(async () => ({ ok: true }))
    const loadProviders = vi.fn(async () => ({ environments: ENVS }))
    const wrapped = withStartEnvironment(act, { loadProviders, storage: storageWith({}) })
    await wrapped('story:o/r#7', 'start')
    await wrapped('story:o/r#9', 'start')
    expect(loadProviders).toHaveBeenCalledTimes(1)
  })

  it('a press that already names an environment keeps it', async () => {
    const act = vi.fn(async () => ({ ok: true }))
    await withStartEnvironment(act, { loadProviders: async () => ({ environments: ENVS }), storage: storageWith({ 'startEnvironment:o/r': 'remote-b' }) })('story:o/r#7', 'start', { environmentId: 'local' })
    expect(act).toHaveBeenCalledWith('story:o/r#7', 'start', { environmentId: 'local' })
  })
})
