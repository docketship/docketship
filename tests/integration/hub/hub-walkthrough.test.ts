// docketship#2350 (reqts/first-run-walkthrough.md): the hub's `walkthrough` service offers the first-run walkthrough once setup finished, files one sample epic and story on a watched repo through `gh`, and
// records the story. Each test reads a write back from the same memory store. No test touches Redis, a real `gh` or T3: `gh` is a recorder.
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import { readSharedPrefs } from '../../../packages/hub/src/settings-services.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { labelNamed } from '../../../src/core/docketship-labels.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const NOW = new Date('2026-11-18T12:00:00.000Z')
const CODEX = { instanceId: 'codex', label: 'Codex', models: [{ model: 'gpt-x', label: 'GPT X', reasoning: { optionId: 'effort', levels: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }] } }] }
const SETTINGS = { modelSelection: { instanceId: 'codex', model: 'gpt-x' }, runtimeMode: 'auto' as const, interactionMode: 'default' as const }
const PROJECTS = [{ dir: '/work/app', repo: 'Acme/App' }, { dir: '/work/lib', repo: 'acme/lib' }]

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  shared: StateStore
  /** Each `gh` argument list the hub ran, in call order. */
  ghCalls: string[][]
}

interface RigOptions {
  allowCommands?: boolean
  /** Absent: the hub has no gh to file with. */
  gh?: boolean
  /** Throws on the call whose arguments start with these. */
  ghFails?: string[]
  /** Labels the repo lacks (docketship#136): a read of one answers 404 until a create adds it. */
  absentLabels?: string[]
}

async function rig(options: RigOptions = {}): Promise<Rig> {
  const shared = createMemoryStateStore()
  const state = createMemoryStateStore()
  const ghCalls: string[][] = []
  const github = createHubGithub({ store: state, repos: ['acme/app', 'acme/lib'] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const writes = options.allowCommands === false ? undefined : createRowWrites({ store: shared, now: () => NOW, warn: () => undefined, host: 'hub-test' })
  let issue = 100
  const absent = new Set(options.absentLabels ?? [])
  const gh = {
    run: async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => {
      ghCalls.push([...args])
      if (options.ghFails !== undefined && options.ghFails.every((word, i) => args[i] === word)) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed`)
      const labelRead = /^repos\/[^/]+\/[^/]+\/labels\/(.+)$/.exec(args.length === 2 ? (args[1] ?? '') : '')
      if (args[0] === 'api' && labelRead !== null && absent.has(decodeURIComponent(labelRead[1] ?? ''))) throw new Error('gh: Not Found (HTTP 404)')
      if (args[0] === 'api' && args.includes('POST') && /\/labels$/.test(args[1] ?? '')) absent.delete((args.find((a) => a.startsWith('name=')) ?? '').slice(5))
      if (args[0] === 'issue' && args[1] === 'create') {
        issue += 1
        const repo = args[args.indexOf('--repo') + 1] ?? ''
        return { stdout: `https://github.com/${repo}/issues/${issue}\n`, stderr: '' }
      }
      // The filing reads the epic's sub-issue count and the new story's database id.
      const read = /^repos\/[^ ]+\/issues\/(\d+)$/.exec(args.length === 2 ? (args[1] ?? '') : '')
      return { stdout: read === null ? '' : JSON.stringify({ id: 5000000 + Number(read[1]) }), stderr: '' }
    },
  }
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github,
    link,
    allowCommands: options.allowCommands !== false,
    rows: { now: () => NOW, projects: () => PROJECTS, ...(writes === undefined ? {} : { writes }) },
    settings: { readPrefs: () => readSharedPrefs(shared), host: 'alpha', ...(options.gh === false ? {} : { walkthroughGh: gh }) },
    launch: { defaultMachine: 'alpha', config: { default: SETTINGS, projects: {}, providers: [CODEX] } },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return { base, shared, ghCalls }
}

const get = (r: Rig, path: string): Promise<Response> => fetch(`${r.base}${path}`, { headers: auth })
const post = (r: Rig, path: string, body: unknown = {}): Promise<Response> => fetch(`${r.base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const prefs = async (r: Rig): Promise<Record<string, string>> => Object.fromEntries(Object.entries(await r.shared.getAllRecords('prefs')).map(([key, record]) => [key, (record as { value: string }).value]))
/** Runs setup's Go on the repos, so `setup:completed-at` and `autostart:repos` are written the way the setup page writes them. */
const finishSetup = async (r: Rig, repos: string[] = ['Acme/App']): Promise<void> => {
  const res = await post(r, '/api/setup-page:go', { repos })
  expect(res.status).toBe(200)
}

interface View { offer: boolean; repos: string[]; sample: { epicTitle: string; storyTitle: string }; story: Record<string, unknown> | null; stage: string | null; label: string | null; prUrl: string | null }
const view = async (r: Rig): Promise<View> => (await (await get(r, '/api/walkthrough')).json()) as View

describe('GET /api/walkthrough', () => {
  it('offers nothing before setup finished', async () => {
    const r = await rig()
    const body = await view(r)
    expect(body.offer).toBe(false)
    expect(body.story).toBeNull()
    expect(body.stage).toBeNull()
  })

  it('offers the walkthrough once Go ran, with the repos Go watches and the names of what it files', async () => {
    const r = await rig()
    await finishSetup(r, ['Acme/App', 'acme/lib'])
    const body = await view(r)
    expect(body.offer).toBe(true)
    expect(body.repos).toEqual(['acme/app', 'acme/lib'])
    expect(body.sample.epicTitle).toBe('EPIC: Hello docketship: the repo holds a greeting file')
    expect(body.sample.storyTitle).toMatch(/greeting file/)
    expect(body.story).toBeNull()
  })

  it('stops offering after dismiss, and records when', async () => {
    const r = await rig()
    await finishSetup(r)
    const res = await post(r, '/api/walkthrough:dismiss')
    expect(res.status).toBe(200)
    expect((await view(r)).offer).toBe(false)
    expect((await prefs(r))['walkthrough:dismissed-at']).toBe(NOW.toISOString())
  })

  it('needs a bearer token', async () => {
    const r = await rig()
    expect((await fetch(`${r.base}/api/walkthrough`)).status).toBe(401)
  })
})

describe('POST /api/walkthrough:file', () => {
  it('files one epic, then one story under it, on the chosen repo', async () => {
    const r = await rig()
    await finishSetup(r)
    const res = await post(r, '/api/walkthrough:file', { repo: 'acme/app' })
    expect(res.status).toBe(200)
    const creates = r.ghCalls.filter((args) => args[0] === 'issue' && args[1] === 'create')
    expect(creates).toHaveLength(2)
    const [epic, story] = creates as [string[], string[]]
    expect(epic).toContain('--label')
    expect(epic[epic.indexOf('--label') + 1]).toBe('epic')
    expect(epic[epic.indexOf('--title') + 1]).toBe('EPIC: Hello docketship: the repo holds a greeting file')
    expect(story[story.indexOf('--label') + 1]).toBe('story')
    expect(r.ghCalls).toContainEqual(['api', 'repos/Acme/App/issues/101/sub_issues', '-X', 'POST', '-F', 'sub_issue_id=5000102'])
    const body = story[story.indexOf('--body') + 1] as string
    expect(body).toContain('## Done when')
    expect(body).toContain('`cmd:` `grep -c "Hello from docketship" docketship-hello.md` prints `1`.')
    expect(body).toContain('## Won\'t')
    expect(body).toMatch(/\n## Related\n/)
    expect(body).toContain('- none found: a sample story filed by the first-run walkthrough.')
    expect(body).toContain('Epic: Acme/App#101')
    expect(story[story.indexOf('--repo') + 1]).toBe('Acme/App')
  })

  it('creates the epic and story labels first, so a repo without them still files', async () => {
    const r = await rig({ absentLabels: ['epic', 'story'] })
    await finishSetup(r)
    await post(r, '/api/walkthrough:file', { repo: 'Acme/App' })
    const created = r.ghCalls.filter((args) => args[0] === 'api' && args.includes('POST') && args[1] === 'repos/Acme/App/labels').map((args) => args.find((a) => a.startsWith('name=')))
    expect(created).toEqual(['name=epic', 'name=story'])
    // Both labels exist before the first issue is created, with the list's colour (docketship#136).
    const firstCreate = r.ghCalls.findIndex((args) => args[0] === 'issue')
    expect(r.ghCalls.slice(0, firstCreate).filter((args) => args.includes('POST')).length).toBe(2)
    expect(r.ghCalls.slice(0, firstCreate)).toContainEqual(['api', 'repos/Acme/App/labels', '-X', 'POST', '-f', 'name=epic', '-f', `color=${labelNamed('epic')!.color}`, '-f', `description=${labelNamed('epic')!.description}`])
  })

  it('answers the story url and records the story under walkthrough:story', async () => {
    const r = await rig()
    await finishSetup(r)
    const body = (await (await post(r, '/api/walkthrough:file', { repo: 'acme/app' })).json()) as { story: Record<string, unknown> }
    expect(body.story).toEqual({ repo: 'Acme/App', number: 102, url: 'https://github.com/Acme/App/issues/102', epicNumber: 101, epicUrl: 'https://github.com/Acme/App/issues/101', filedAt: NOW.toISOString() })
    expect(JSON.parse((await prefs(r))['walkthrough:story'] as string)).toEqual(body.story)
    const after = await view(r)
    expect(after.story).toEqual(body.story)
    expect(after.stage).toBe('filed')
    expect(after.prUrl).toBeNull()
  })

  it('files nothing the second time and answers the recorded story', async () => {
    const r = await rig()
    await finishSetup(r)
    const first = (await (await post(r, '/api/walkthrough:file', { repo: 'acme/app' })).json()) as { story: unknown }
    const calls = r.ghCalls.length
    const second = await post(r, '/api/walkthrough:file', { repo: 'acme/lib' })
    expect(second.status).toBe(200)
    expect(((await second.json()) as { story: unknown }).story).toEqual(first.story)
    expect(r.ghCalls).toHaveLength(calls)
  })

  it('answers 400 and files nothing for a repo setup does not watch', async () => {
    const r = await rig()
    await finishSetup(r, ['Acme/App'])
    const res = await post(r, '/api/walkthrough:file', { repo: 'acme/lib' })
    expect(res.status).toBe(400)
    expect(r.ghCalls).toEqual([])
    expect((await prefs(r))['walkthrough:story']).toBeUndefined()
  })

  it('answers 400 for a body with no repo', async () => {
    const r = await rig()
    await finishSetup(r)
    expect((await post(r, '/api/walkthrough:file', {})).status).toBe(400)
  })

  it('answers 400 before setup finished, since no repo is watched', async () => {
    const r = await rig()
    expect((await post(r, '/api/walkthrough:file', { repo: 'acme/app' })).status).toBe(400)
    expect(r.ghCalls).toEqual([])
  })

  it('answers 503 and records nothing when gh fails to file the epic', async () => {
    const r = await rig({ ghFails: ['issue', 'create'] })
    await finishSetup(r)
    const res = await post(r, '/api/walkthrough:file', { repo: 'acme/app' })
    expect(res.status).toBe(503)
    expect(((await res.json()) as { message: string }).message).toContain('gh issue create failed')
    expect((await prefs(r))['walkthrough:story']).toBeUndefined()
  })

  it('answers 501 when the hub has no gh to file with', async () => {
    const r = await rig({ gh: false })
    await finishSetup(r)
    expect((await post(r, '/api/walkthrough:file', { repo: 'acme/app' })).status).toBe(501)
  })

  it('answers 403 on a read-only hub', async () => {
    const r = await rig({ allowCommands: false })
    expect((await post(r, '/api/walkthrough:file', { repo: 'acme/app' })).status).toBe(403)
    expect((await post(r, '/api/walkthrough:dismiss')).status).toBe(403)
  })
})
