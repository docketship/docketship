// docketship#2257 (reqts/hub-automation.md, story 5): the live sources of the hub's GitHub class inputs. The registry-backed inputs read the hub machine's registry projects; the post-merge trigger reads
// the merge commit through the injected gh and writes the `post-merge-intent` record through the injected writer. No test reaches gh, git or T3.
import { describe, expect, it } from 'vitest'
import { createPostMergeTrigger, githubInputsOf } from '../../../packages/hub/src/github-inputs-live.ts'
import { createAutomationWriter, readSharedLedger, writableAutomationStore } from '../../../packages/hub/src/index.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { RegistryProject } from '../../../src/config/registry.ts'

const project = (over: Partial<RegistryProject>): RegistryProject => ({ name: 'app', dir: '/Users/owner/Sites/app', tracker: 'github acme/app', ...over }) as RegistryProject

describe('githubInputsOf (docketship#2257)', () => {
  const projects = [project({ write_epic_ids: true }), project({ name: 'site', dir: '/Users/owner/Sites/site', tracker: 'github acme/site' }), project({ name: 'local', dir: '/Users/owner/Sites/local', tracker: 'local' })]
  const epics = new Map([[3, 'E3']])
  const inputs = githubInputsOf({ projects: () => projects, knownEpics: (repo) => (repo === 'acme/app' ? epics : undefined) })

  it('writableEpicIds is true only for a repo whose registry entry sets write_epic_ids, whatever the repo name case', () => {
    expect(inputs.writableEpicIds('acme/app')).toBe(true)
    expect(inputs.writableEpicIds('ACME/App')).toBe(true)
    expect(inputs.writableEpicIds('acme/site')).toBe(false)
    expect(inputs.writableEpicIds('acme/unknown')).toBe(false)
  })

  it('repoDirOf names the registry checkout that tracks the repo, and nothing for a repo no entry tracks', () => {
    expect(inputs.repoDirOf('acme/site')).toBe('/Users/owner/Sites/site')
    expect(inputs.repoDirOf('acme/unknown')).toBeUndefined()
  })

  it('knownEpics is the epic-prefix reader it was given (undefined for a repo with none)', () => {
    expect(inputs.knownEpics('acme/app')).toBe(epics)
    expect(inputs.knownEpics('acme/site')).toBeUndefined()
  })

  it('re-reads the registry on each call, so a changed registry shows without a restart', () => {
    let list: RegistryProject[] = []
    const live = githubInputsOf({ projects: () => list, knownEpics: () => undefined })
    expect(live.writableEpicIds('acme/app')).toBe(false)
    list = [project({ write_epic_ids: true })]
    expect(live.writableEpicIds('acme/app')).toBe(true)
  })
})

describe('createPostMergeTrigger (docketship#2257)', () => {
  const action = { rule: 'auto-merge' as const, subject: 'pr:acme/app#7', pr: { repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/pull/7' }, headSha: 'a'.repeat(40) }
  const setup = (view: unknown, repoDir: string | null = '/Users/owner/Sites/app') => {
    const state = createMemoryStateStore()
    const calls: string[][] = []
    const trigger = createPostMergeTrigger({
      gh: { run: async (args) => (calls.push([...args]), { stdout: JSON.stringify(view), stderr: '' }) },
      automation: createAutomationWriter(writableAutomationStore(state)),
      repoDirOf: () => repoDir ?? undefined,
      now: () => new Date('2026-11-07T10:00:00.000Z'),
      newId: () => 'intent-1',
    })
    return { trigger, calls, records: async () => (await readSharedLedger(state, () => undefined)).automation.map(([, record]) => record) }
  }

  it('reads the merge commit and writes one post-merge-intent record naming the merge sha and the repo checkout', async () => {
    const r = setup({ mergeCommit: { oid: 'f'.repeat(40) } })
    await r.trigger(action as never)
    expect(r.calls).toEqual([['pr', 'view', '7', '--repo', 'acme/app', '--json', 'mergeCommit']])
    expect(await r.records()).toEqual([expect.objectContaining({ threadId: 'pr:acme/app#7', rule: 'post-merge-intent', key: 'f'.repeat(40), value: JSON.stringify({ repo: 'acme/app', pr: 7, repoDir: '/Users/owner/Sites/app' }), at: '2026-11-07T10:00:00.000Z' })])
  })

  it('throws, and writes nothing, while the PR reports no merge commit', async () => {
    const r = setup({ mergeCommit: null })
    await expect(r.trigger(action as never)).rejects.toThrow('reports no merge commit yet')
    expect(await r.records()).toEqual([])
  })

  it('throws, and writes nothing, for a repo with no registry checkout', async () => {
    const r = setup({ mergeCommit: { oid: 'f'.repeat(40) } }, null)
    await expect(r.trigger(action as never)).rejects.toThrow('no project directory for acme/app')
    expect(await r.records()).toEqual([])
  })
})
