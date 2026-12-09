// PR #4123: the Autostart repos card names a repo its open story PRs hold (src/core/pr-backlog.ts), so a held repo does not read as idle.
import { describe, expect, it } from 'vitest'
import { AutostartReposService, type CardDeps } from '../../packages/hub/src/settings-card-services.ts'
import { DEFAULT_REPO_POLICY } from '../../src/core/model.ts'

const deps = (storyPrs: CardDeps['storyPrs']): CardDeps => ({
  read: async () => ({ 'autostart:repos': JSON.stringify(['acme/app', 'acme/lib']) }),
  write: undefined,
  host: 'venus',
  configMaxThreads: undefined,
  rows: async () => [],
  autostartLaunches: undefined,
  now: () => new Date('2026-11-10T12:00:00Z'),
  catalog: () => [],
  configModelSelect: () => undefined,
  subscriptions: () => [],
  repos: () => ['acme/app', 'acme/lib'],
  policy: () => ({ repos: { 'acme/app': { ...DEFAULT_REPO_POLICY, autostart: { max: 3, labels: [], prBacklogMax: 60 } }, 'acme/lib': { ...DEFAULT_REPO_POLICY, autostart: { max: 1, labels: [] } } } }),
  projects: () => [],
  templates: undefined,
  views: undefined,
  ...(storyPrs === undefined ? {} : { storyPrs }),
})

describe('AutostartReposService backlog', () => {
  it('gives a held repo its open story PRs and cap, and an unheld repo null', async () => {
    const view = await new AutostartReposService(deps(async () => new Map([['acme/app', 71], ['acme/lib', 500]]))).find({})
    expect(view.repos.map((r) => [r.repo, r.backlog])).toEqual([['acme/app', { open: 71, max: 60 }], ['acme/lib', null]])
  })

  it('gives null at the cap and when no PR count is wired', async () => {
    expect((await new AutostartReposService(deps(async () => new Map([['acme/app', 60]]))).find({})).repos[0]?.backlog).toBeNull()
    expect((await new AutostartReposService(deps(undefined)).find({})).repos[0]?.backlog).toBeNull()
  })
})
