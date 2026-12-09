// docketship#4092 (reqts/policy-guards.md, "The picker shows the ceiling card"): `GET /api/policy-ceiling` answers, per repo, the `auto_merge` and `risk` the repo declares, the values in force under
// the workspace ceiling, and whether the ceiling changed either. The snapshot comes from the live hub's own `createPolicySource`.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp, createHubGithub } from '../../../packages/hub/src/index.ts'
import { createPolicySource } from '../../../packages/hub/src/github-read/policy-source.ts'
import type { Ceiling } from '../../../src/policy/ceiling.js'
import type { PolicyValues } from '../../../src/policy/keys.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const PROJECTS = [
  { dir: '/work/app', repo: 'Acme/App', tracker: 'github Acme/App' },
  { dir: '/work/lib', repo: 'acme/lib', tracker: 'github acme/lib', auto_merge: false, risk: 'some' as const },
  { dir: '/work/docs', repo: 'acme/docs', tracker: 'github acme/docs', auto_merge: true, scope_risk: { story: 'low' as const } },
]
/** The committed override file of Acme/App. */
const REPO_FILE: PolicyValues = { auto_merge: true, risk: 'low' }

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

interface View {
  ceiling: { auto_merge?: boolean; risk?: string }
  repos: Array<{ repo: string; declared: { auto_merge: boolean; risk: string }; effective: { auto_merge: boolean; risk: string }; capped: boolean }>
}

async function view(ceiling: Ceiling | undefined): Promise<View> {
  const source = createPolicySource({ projects: () => PROJECTS, repoFile: (repo) => (repo.toLowerCase() === 'acme/app' ? REPO_FILE : null), ceiling: () => ceiling, warn: () => undefined })
  const app = createHubApp({
    token: TOKEN, version: '1', github: createHubGithub({ store: createMemoryStateStore(), repos: PROJECTS.map((p) => p.repo.toLowerCase()) }),
    rows: { projects: () => PROJECTS, policy: () => source.snapshot() },
  })
  const { server, base } = await listenHub(app)
  servers.push(server)
  const res = await fetch(`${base}/api/policy-ceiling`, { headers: auth })
  expect(res.status).toBe(200)
  return (await res.json()) as View
}

describe('GET /api/policy-ceiling', () => {
  it('answers each repo\'s declared and effective auto_merge and risk, with capped set where the ceiling changed one', async () => {
    const body = await view({ auto_merge: true, risk: 'some' })
    expect(body.ceiling).toEqual({ auto_merge: true, risk: 'some' })
    expect(body.repos).toEqual([
      { repo: 'Acme/App', declared: { auto_merge: true, risk: 'low' }, effective: { auto_merge: true, risk: 'some' }, capped: true },
      { repo: 'acme/lib', declared: { auto_merge: false, risk: 'some' }, effective: { auto_merge: false, risk: 'some' }, capped: false },
      { repo: 'acme/docs', declared: { auto_merge: true, risk: 'low' }, effective: { auto_merge: true, risk: 'some' }, capped: true },
    ])
  })

  it('caps auto_merge when the ceiling sets it false', async () => {
    const body = await view({ auto_merge: false })
    expect(body.ceiling).toEqual({ auto_merge: false })
    expect(body.repos.find((r) => r.repo === 'Acme/App')).toEqual({ repo: 'Acme/App', declared: { auto_merge: true, risk: 'low' }, effective: { auto_merge: false, risk: 'low' }, capped: true })
    expect(body.repos.find((r) => r.repo === 'acme/lib')?.capped).toBe(false)
  })

  it('answers an empty ceiling and declared equal to effective when the default config sets no ceiling', async () => {
    const body = await view(undefined)
    expect(body.ceiling).toEqual({})
    for (const row of body.repos) expect(row).toMatchObject({ capped: false, declared: row.effective })
    expect(body.repos).toHaveLength(3)
  })
})
