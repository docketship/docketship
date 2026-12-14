// docketship#4794: the hub reads each repo's own feature map through the App token, and the rows it serves give a story whose
// `journey:` item names a feature outside that map an `unknown-journey` finding. No test spawns `gh` or reaches the network.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createHubApp } from '../../../packages/hub/src/app.ts'
import { createHubGithub, type HubGithub } from '../../../packages/hub/src/github.ts'
import { createPolicySource } from '../../../packages/hub/src/github-read/policy-source.ts'
import { readRegistry } from '../../../src/config/registry.ts'
import { EMPTY_DEFAULT_CONFIG, type DefaultConfig } from '../../../src/policy/default-config.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { GitHubPort } from '../../../src/ports/types.js'
import type { FetchResult } from '../../../src/producer/issue-graph/fetch.js'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { FLUX_JOURNEY_REPOS } from '../../../src/verify/feature-entry.js'
import type { RepoPolicy } from '../../../src/core/model.ts'
import { listenHub } from '../../helpers/hub-listen.js'
import { tmpDir } from '../../helpers/tmp.js'

const TOKEN = 'test-hub-token'
const APP = 'acme/app'
const FLUX = 'acme/flux-app'
// `FLUX_JOURNEY_REPOS` is empty by default (reqts/portable-loop.md O15), so this file names its flux repo and removes it afterwards (`isolate: false` shares modules between files).
beforeAll(() => void FLUX_JOURNEY_REPOS.add(FLUX))
afterAll(() => void FLUX_JOURNEY_REPOS.delete(FLUX))
const auth = { Authorization: `Bearer ${TOKEN}` }
const APP_MAP = 'verify/features'
const FLUX_MAP = '.ai/skills/verify-flux/features'

const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 4_000_000_000_000, cached: false }) }

/** What GitHub answers for one directory: its entries (a name ending `/` is a subdirectory), or a failing status. */
type Listing = string[] | 404 | 500

const etagOf = (listing: string[]): string => `"${listing.join(',')}"`

/** A GitHub port whose contents API serves `listings` (key `<repo>:<dir>`; a directory it does not name is a 404). A matching `If-None-Match` answers 304. */
const fakeGh = (listings: Map<string, Listing>, repoFiles: Map<string, string> = new Map()) => {
  const asked: Array<{ path: string; ifNoneMatch: string | null }> = []
  const refuse = (status: number, text: string): never => {
    throw Object.assign(new Error(`gh: ${text} (HTTP ${status})`), { stdout: `HTTP/2.0 ${status} ${text}\r\n\r\n` })
  }
  const gh: Pick<GitHubPort, 'run'> = {
    async run(args) {
      const last = args.at(-1) ?? ''
      if (last.includes('/issues?since=')) return { stdout: 'HTTP/2.0 200 OK\r\n\r\n[]', stderr: '' }
      const found = /^repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(last)
      if (found === null) return { stdout: '{}', stderr: '' }
      const [, repo = '', path = ''] = found
      if (path === '.github/docketship.yml') {
        const yaml = repoFiles.get(repo)
        if (yaml === undefined) return refuse(404, 'Not Found')
        return { stdout: `HTTP/2.0 200 OK\r\nEtag: "file-${yaml.length}"\r\n\r\n${yaml}`, stderr: '' }
      }
      const header = args.find((arg) => arg.startsWith('If-None-Match: '))
      const ifNoneMatch = header === undefined ? null : header.slice('If-None-Match: '.length)
      asked.push({ path: `${repo}:${path}`, ifNoneMatch })
      const listing = listings.get(`${repo}:${path}`) ?? 404
      if (listing === 404) return refuse(404, 'Not Found')
      if (listing === 500) return refuse(500, 'Internal Server Error')
      if (ifNoneMatch === etagOf(listing)) return refuse(304, 'Not Modified')
      const entries = listing.map((name) => ({ name: name.replace(/\/$/, ''), type: name.endsWith('/') ? 'dir' : 'file' }))
      return { stdout: `HTTP/2.0 200 OK\r\nEtag: ${etagOf(listing)}\r\n\r\n${JSON.stringify(entries)}`, stderr: '' }
    },
  }
  return { gh, asked }
}

const issue = (repo: string, number: number, extra: Partial<GraphIssue>): GraphIssue => ({
  number,
  title: `Issue ${number}`,
  state: 'OPEN',
  stateReason: null,
  body: '## Done when\n- [ ] `test:` it works',
  url: `https://github.com/${repo}/issues/${number}`,
  updatedAt: '2026-11-04T12:00:00Z',
  createdAt: '2026-11-01T00:00:00Z',
  labels: ['story'],
  labelColors: {},
  parent: { number: 1, state: 'OPEN', labels: ['epic'] },
  blockedBy: { total: 0, nodes: [] },
  comments: [],
  prs: [],
  ...extra,
})

/** An epic (#1) with one story per ref: story #2 names `refs[0]`, #3 names `refs[1]`, and so on. */
const issuesNaming = (repo: string, refs: string[]): GraphIssue[] => [
  issue(repo, 1, { labels: ['epic'], parent: null, body: 'Outcome: One outcome.\n\n## Goal\nOne goal.' }),
  ...refs.map((ref, i) => issue(repo, i + 2, { body: `## Done when\n- \`journey:\` \`${ref}\`\n\n## Won't\n- nothing\n\n## Related\n- #1: the epic` })),
]

const readers = (stories: Record<string, string[]>) => ({
  readGraph: async (repo: string): Promise<FetchResult> => ({ graph: { repo, defaultBranch: 'develop', issues: issuesNaming(repo, stories[repo] ?? []) }, cost: { total: 0, requests: 0, remaining: 5000 } }),
  readWork: async (repo: string): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
})

const outside = (ref: string): string => `journey: names ${ref}, a feature that is not in the feature map`

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const serve = async (github: HubGithub): Promise<string> => {
  const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '1', github }))
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return base
}

/** The served row of each story, as text, by `<repo>#<number>`. */
const rowTexts = async (base: string): Promise<Map<string, string>> => {
  const res = await fetch(`${base}/api/rows?$limit=100`, { headers: auth })
  expect(res.status).toBe(200)
  const page = (await res.json()) as { data: Array<{ key: string }> }
  return new Map(page.data.map((row) => [row.key.replace(/^story:/, ''), JSON.stringify(row)]))
}

const COOLDOWN_MS = 60_000

const hubOver = (listings: Map<string, Listing>, stories: Record<string, string[]>, store = createMemoryStateStore(), repoFiles: Map<string, string> = new Map(), journeys?: (repo: string) => RepoPolicy['journeys']) => {
  const { gh, asked } = fakeGh(listings, repoFiles)
  const clock = { at: 1_000_000 }
  const logs: string[] = []
  const github = createHubGithub({ store, gh, broker, repos: Object.keys(stories), now: () => clock.at, cooldownMs: COOLDOWN_MS, log: (line) => logs.push(line), ...(journeys === undefined ? {} : { journeys }), ...readers(stories) })
  const backfill = async (): Promise<void> => {
    clock.at += COOLDOWN_MS + 1
    for (const repo of Object.keys(stories)) await github.refreshRepo(repo)
  }
  return { github, store, asked, logs, backfill }
}

describe('the served epic row carries its goal (docketship#185)', () => {
  it('/api/rows gives the epic row the goal from its Outcome: line, not the first sentence of its summary', async () => {
    const hub = hubOver(new Map(), { [APP]: [] })
    await hub.backfill()
    const base = await serve(hub.github)
    const res = await fetch(`${base}/api/rows?$limit=100`, { headers: auth })
    const page = (await res.json()) as { data: Array<{ key: string; goal: string | null }> }
    expect(page.data.find((row) => row.key === `epic:${APP}#1`)?.goal).toBe('One outcome.')
  })
})

describe('the served rows check journey: items against the feature map of their own repo (#4794)', () => {
  it('a story that names a feature outside its repo map gets the finding; a mapped feature does not', async () => {
    const listings = new Map<string, Listing>([[`${APP}:${APP_MAP}`, ['README.md', 'work-graph.md', 'unmapped.json', 'journeys/']]])
    const hub = hubOver(listings, { [APP]: ['no-such-feature/rows', 'work-graph/rows', 'README/rows', 'journeys/rows'] })
    await hub.backfill()
    const rows = await rowTexts(await serve(hub.github))
    expect(rows.get(`${APP}#2`)).toContain(outside('no-such-feature/rows'))
    expect(rows.get(`${APP}#3`)).not.toContain('not in the feature map')
    // A subdirectory is no feature file.
    expect(rows.get(`${APP}#5`)).toContain(outside('journeys/rows'))
  })

  it('reads each repo its own map: flux keeps its map under .ai/skills/verify-flux/features/', async () => {
    const listings = new Map<string, Listing>([
      [`${APP}:${APP_MAP}`, ['work-graph.md']],
      [`${FLUX}:${FLUX_MAP}`, ['README.md', 'viewer.md']],
    ])
    const hub = hubOver(listings, { [APP]: ['work-graph/rows', 'viewer/opens'], [FLUX]: ['work-graph/rows', 'viewer/opens'] })
    await hub.backfill()
    const rows = await rowTexts(await serve(hub.github))
    expect(rows.get(`${APP}#2`)).not.toContain('not in the feature map')
    expect(rows.get(`${APP}#3`)).toContain(outside('viewer/opens'))
    expect(rows.get(`${FLUX}#2`)).toContain(outside('work-graph/rows'))
    expect(rows.get(`${FLUX}#3`)).not.toContain('not in the feature map')
    expect(hub.asked.map((call) => call.path).sort()).toEqual([`${FLUX}:${FLUX_MAP}`, `${APP}:${APP_MAP}`].sort())
  })

  it('gives no finding for a repo with no feature map, or whose map read failed', async () => {
    const listings = new Map<string, Listing>([[`${FLUX}:${FLUX_MAP}`, 500]])
    const hub = hubOver(listings, { [APP]: ['no-such-feature/rows'], [FLUX]: ['no-such-feature/rows'] })
    await hub.backfill()
    const rows = await rowTexts(await serve(hub.github))
    expect(rows.get(`${APP}#2`)).toBeDefined()
    expect(rows.get(`${APP}#2`)).not.toContain('not in the feature map')
    expect(rows.get(`${FLUX}#2`)).not.toContain('not in the feature map')
    expect(hub.logs.filter((line) => line.includes(FLUX_MAP))).toHaveLength(1)
  })

  it('follows the map across backfills: a 304 and a failed read keep it, a new feature file clears the finding, a removed map ends the check', async () => {
    const listings = new Map<string, Listing>([[`${APP}:${APP_MAP}`, ['work-graph.md']]])
    const hub = hubOver(listings, { [APP]: ['new-feature/rows'] })
    await hub.backfill()
    const base = await serve(hub.github)
    const row = async (): Promise<string | undefined> => (await rowTexts(base)).get(`${APP}#2`)
    expect(await row()).toContain(outside('new-feature/rows'))

    await hub.backfill()
    expect(hub.asked.at(-1)?.ifNoneMatch).toBe(etagOf(['work-graph.md']))
    expect(await row()).toContain(outside('new-feature/rows'))

    listings.set(`${APP}:${APP_MAP}`, 500)
    await hub.backfill()
    expect(await row()).toContain(outside('new-feature/rows'))

    listings.set(`${APP}:${APP_MAP}`, ['new-feature.md', 'work-graph.md'])
    await hub.backfill()
    expect(await row()).not.toContain('not in the feature map')

    listings.set(`${APP}:${APP_MAP}`, ['work-graph.md'])
    await hub.backfill()
    expect(await row()).toContain(outside('new-feature/rows'))

    listings.set(`${APP}:${APP_MAP}`, 404)
    await hub.backfill()
    expect(await row()).not.toContain('not in the feature map')
  })

  it('a restarted hub checks against the stored map before any GitHub read', async () => {
    const listings = new Map<string, Listing>([[`${APP}:${APP_MAP}`, ['work-graph.md']]])
    const first = hubOver(listings, { [APP]: ['no-such-feature/rows'] })
    await first.backfill()
    const second = hubOver(new Map(), { [APP]: ['no-such-feature/rows'] }, first.store)
    await second.github.loadRepoFiles()
    const rows = await rowTexts(await serve(second.github))
    expect(second.asked).toEqual([])
    expect(rows.get(`${APP}#2`)).toContain(outside('no-such-feature/rows'))
  })

  it('the incremental derive moves its stored rows when only the feature map moved', async () => {
    const listings = new Map<string, Listing>([[`${APP}:${APP_MAP}`, ['work-graph.md', 'new-feature.md']]])
    const { gh } = fakeGh(listings)
    const clock = { at: Date.parse('2026-11-05T12:00:00Z') }
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), broker, gh, repos: () => [APP], allowCommands: true, log: () => undefined, now: () => clock.at, ledgerPollMs: 20, hubStore: openHubStore({ path: ':memory:' }), incrementalDerive: true, ...readers({ [APP]: ['new-feature/rows'] }) })
    cleanups.push(() => hub.stop())
    const until = async (done: (row: string) => boolean): Promise<string> => {
      let row = ''
      for (let attempt = 0; attempt < 250; attempt += 1) {
        row = (await rowTexts(hub.url)).get(`${APP}#2`) ?? ''
        if (row !== '' && done(row)) break
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      return row
    }
    expect(await until(() => true)).not.toContain('not in the feature map')

    listings.set(`${APP}:${APP_MAP}`, ['work-graph.md'])
    clock.at += 10 * 60_000
    const refresh = await fetch(`${hub.url}/api/system:refresh`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })
    expect(refresh.ok).toBe(true)
    expect(await until((row) => row.includes('not in the feature map'))).toContain(outside('new-feature/rows'))
  })

  // reqts/approvals-policy.md: a repo's `journeys.features_dir` in `.github/docketship.yml` names its map directory, with no repo name built in.
  it('reads the map from the features_dir a repo declares in its override file', async () => {
    const DIR = 'docs/journeys'
    const listings = new Map<string, Listing>([
      [`${APP}:${DIR}`, ['work-graph.md']],
      [`${APP}:${APP_MAP}`, ['viewer.md']],
    ])
    const hub = hubOver(listings, { [APP]: ['no-such-feature/rows', 'work-graph/rows', 'viewer/opens'] }, createMemoryStateStore(), new Map([[APP, `journeys:\n  features_dir: ${DIR}\n`]]))
    await hub.backfill()
    const rows = await rowTexts(await serve(hub.github))
    expect(rows.get(`${APP}#2`)).toContain(outside('no-such-feature/rows'))
    expect(rows.get(`${APP}#3`)).not.toContain('not in the feature map')
    // The default directory is never read, so its `viewer` feature does not count.
    expect(rows.get(`${APP}#4`)).toContain(outside('viewer/opens'))
    expect(hub.asked.map((call) => call.path)).toEqual([`${APP}:${DIR}`])
  })

  it('probes the new directory when a repo moves its features_dir, and not the old one', async () => {
    const listings = new Map<string, Listing>([[`${APP}:docs/old`, ['work-graph.md']], [`${APP}:docs/journeys`, ['viewer.md']]])
    const repoFiles = new Map<string, string>([[APP, 'journeys:\n  features_dir: docs/old\n']])
    const hub = hubOver(listings, { [APP]: ['viewer/opens'] }, createMemoryStateStore(), repoFiles)
    await hub.backfill()
    const row = async (): Promise<string | undefined> => (await rowTexts(await serve(hub.github))).get(`${APP}#2`)
    expect(await row()).toContain(outside('viewer/opens'))

    repoFiles.set(APP, 'journeys:\n  features_dir: docs/journeys\n')
    await hub.backfill()
    expect(hub.asked.at(-1)).toEqual({ path: `${APP}:docs/journeys`, ifNoneMatch: null })
    expect(await row()).not.toContain('not in the feature map')
  })
  // reqts/approvals-policy.md: a repo with no `.github/docketship.yml` inherits `journeys` from the workspace default config or its `projects.json` entry; the hub's policy snapshot resolves both.
  describe('a repo with no override file inherits journeys.features_dir', () => {
    const DIR = 'docs/journeys'
    /** The hub's policy snapshot over a real `projects.json` read through `readRegistry`, so the default config layers in as it does on the hub. */
    const inheriting = (entry: Record<string, unknown>, defaults: DefaultConfig) => {
      const registryPath = join(tmpDir('feature-map-registry-'), 'projects.json')
      writeFileSync(registryPath, JSON.stringify([{ name: 'app', dir: '/work/app', tracker: `github ${APP}`, ...entry }]))
      const source = createPolicySource({ projects: () => readRegistry(registryPath, defaults) })
      return (repo: string) => source.snapshot().repos[repo.toLowerCase()]?.journeys
    }
    const listings = () => new Map<string, Listing>([[`${APP}:${DIR}`, ['work-graph.md']], [`${APP}:${APP_MAP}`, ['viewer.md']]])
    const stories = { [APP]: ['no-such-feature/rows', 'work-graph/rows', 'viewer/opens'] }

    for (const [source, entry, defaults] of [
      ['the workspace default config', {}, { ...EMPTY_DEFAULT_CONFIG, policy: { journeys: { features_dir: DIR } } }],
      ['the projects.json entry', { journeys: { features_dir: DIR } }, EMPTY_DEFAULT_CONFIG],
    ] as const) {
      it(`reads the map from the features_dir that ${source} sets`, async () => {
        const hub = hubOver(listings(), stories, createMemoryStateStore(), new Map(), inheriting(entry, defaults))
        await hub.backfill()
        const rows = await rowTexts(await serve(hub.github))
        expect(rows.get(`${APP}#2`)).toContain(outside('no-such-feature/rows'))
        expect(rows.get(`${APP}#3`)).not.toContain('not in the feature map')
        // The default directory is never read, so its `viewer` feature does not count.
        expect(rows.get(`${APP}#4`)).toContain(outside('viewer/opens'))
        expect(hub.asked.map((call) => call.path)).toEqual([`${APP}:${DIR}`])
      })
    }

    it('lets the repo override file replace the inherited features_dir', async () => {
      const repoFiles = new Map([[APP, 'journeys:\n  features_dir: docs/own\n']])
      const hub = hubOver(new Map([[`${APP}:docs/own`, ['viewer.md']]]), stories, createMemoryStateStore(), repoFiles, inheriting({ journeys: { features_dir: DIR } }, EMPTY_DEFAULT_CONFIG))
      await hub.backfill()
      expect(hub.asked.map((call) => call.path)).toEqual([`${APP}:docs/own`])
    })
  })
})
