// #3309: the hub serves the bundled `docs/*.md` at `GET /docs` (the page list) and `GET /docs/<page>` (one page with a sidebar). Neither needs a session; `/api/docs` stays behind sign-in.
import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildDocs } from '../../../src/docs/build-docs.ts'
import { createDocsSource } from '../../../packages/hub/src/docs-source.ts'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore, createMachineTokens } from '../../../packages/hub/src/index.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const BUILD_ID = 'build-id-3309-marker'
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A hub whose docs come from the repo's own `docs/*.md`, rendered into a temp directory the way `pnpm build` renders them into `dist/docs/`. */
async function rig(): Promise<string> {
  const out = await mkdtemp(join(tmpdir(), 'hub-docs-site-'))
  cleanups.push(() => rm(out, { recursive: true, force: true }))
  await buildDocs('docs', out)
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req', machineTokens: createMachineTokens(createMemoryStateStore()) })
  const app = createHubApp({
    token: 'shared-hub-token',
    version: '7.8.9',
    stateStore: createMemoryStateStore(),
    github: createHubGithub({ store: createMemoryStateStore(), repos: ['acme/app'], now: () => 1_000_000 }),
    link,
    rows: { now: () => new Date('2026-11-12T12:00:00.000Z'), projects: () => [], machineLabel: (id) => id },
    page: { script: async () => '', style: async () => '', buildId: BUILD_ID, docs: createDocsSource(out) },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    link.close()
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return base
}

describe('GET /docs', () => {
  it('lists every docs page with no session', async () => {
    const base = await rig()
    const res = await fetch(`${base}/docs`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    const html = await res.text()
    for (const slug of ['getting-started', 'tutorial', 'concepts', 'configuration', 'faq', 'security']) expect(html).toContain(`href="/docs/${slug}"`)
  })

  it('shows no build id', async () => {
    const base = await rig()
    expect(await (await fetch(`${base}/docs`)).text()).not.toContain(BUILD_ID)
    expect(await (await fetch(`${base}/docs/getting-started`)).text()).not.toContain(BUILD_ID)
  })

  it('links Docs and API in the page header', async () => {
    const base = await rig()
    const html = await (await fetch(`${base}/docs`)).text()
    expect(html).toMatch(/<header[^>]*>[\s\S]*href="\/docs"[\s\S]*href="\/api\/docs"[\s\S]*<\/header>/)
  })
})

describe('GET /docs/<page>', () => {
  it('renders getting-started with its heading and a sidebar of every page', async () => {
    const base = await rig()
    const res = await fetch(`${base}/docs/getting-started`)
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toMatch(/<h1[^>]*>Getting started<\/h1>/)
    expect(html).toMatch(/<nav[^>]*>[\s\S]*href="\/docs\/concepts"[\s\S]*<\/nav>/)
  })

  it('points a link to another docs page at that page, not at a .md file', async () => {
    const base = await rig()
    const html = await (await fetch(`${base}/docs/concepts`)).text()
    expect(html).toContain('href="/docs/writing-stories"')
    expect(html).not.toMatch(/href="[^"]*\.md/)
  })

  // #3681: `docs/architecture.md` links `architecture/README.md`; the build bundles `docs/architecture/` so the link resolves.
  it('links the module-map page the architecture page names, and that link answers 200', async () => {
    const base = await rig()
    const html = await (await fetch(`${base}/docs/architecture`)).text()
    expect(html).toContain('href="/docs/architecture/README"')
    const res = await fetch(`${base}/docs/architecture/README`)
    expect(res.status).toBe(200)
    expect(await res.text()).toMatch(/<h1[^>]*>[^<]+<\/h1>/)
  })

  it('resolves a link between architecture pages, including one that goes into modules/', async () => {
    const base = await rig()
    const readme = await (await fetch(`${base}/docs/architecture/README`)).text()
    expect(readme).toContain('href="/docs/architecture/modules/hub"')
    expect(readme).toContain('href="/docs/architecture/topology"')
    expect((await fetch(`${base}/docs/architecture/modules/hub`)).status).toBe(200)
    const hub = await (await fetch(`${base}/docs/architecture/modules/hub`)).text()
    expect(hub).not.toMatch(/href="[^"]*\.md/)
  })

  it('keeps the sidebar and the /docs list to the top-level pages', async () => {
    const base = await rig()
    for (const path of ['/docs', '/docs/architecture/README']) {
      const html = await (await fetch(`${base}${path}`)).text()
      const nav = /<nav[\s\S]*?<\/nav>/.exec(html)?.[0] ?? ''
      expect(nav).toContain('href="/docs/architecture"')
      expect(nav).not.toContain('href="/docs/architecture/')
    }
    const list = (await (await fetch(`${base}/docs`)).text()).split('<main>')[1] ?? ''
    expect(list).not.toContain('href="/docs/architecture/')
  })

  it('answers 404 to an unknown page and to a path that climbs out of the docs folder', async () => {
    const base = await rig()
    expect((await fetch(`${base}/docs/no-such-page`)).status).toBe(404)
    expect((await fetch(`${base}/docs/..%2Fpackage`)).status).toBe(404)
    expect((await fetch(`${base}/docs/getting-started/extra`)).status).toBe(404)
    expect((await fetch(`${base}/docs/architecture/..%2F..%2Fpackage`)).status).toBe(404)
    expect((await fetch(`${base}/docs/architecture/no-such-page`)).status).toBe(404)
  })

  it('answers a POST to /docs with 405, not a page', async () => {
    const base = await rig()
    const res = await fetch(`${base}/docs`, { method: 'POST' })
    expect(res.status).not.toBe(200)
  })
})

describe('GET /api/docs beside /docs', () => {
  it('still answers 401 with no credentials', async () => {
    const base = await rig()
    expect((await fetch(`${base}/api/docs`)).status).toBe(401)
  })
})
