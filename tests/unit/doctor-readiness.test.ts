// docketship#137: `docketship doctor` fails on a repo alias whose source or target is archived or missing, and on mirror rows for issue numbers the repo lacks;
// `--write` marks those rows deleted in the hub store.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../src/adapters/hub-store.js'
import { runDoctor, type DoctorIo } from '../../src/cli/commands/doctor-cli.js'
import { DOCKETSHIP_LABELS } from '../../src/core/docketship-labels.js'
import { setRepoAliases } from '../../src/core/repo-alias.js'
import { fakeGitHub, type GitHubScript } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'

afterEach(() => setRepoAliases([]))

const REPO = 'acme/app'

function configFor(registry: unknown[], aliases: Array<{ from: string; to: string }>): string[] {
  const dir = tmpDir('docketship-doctor-readiness-')
  const registryPath = join(dir, 'projects.json')
  writeFileSync(registryPath, JSON.stringify(registry))
  const configPath = join(dir, 'config.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      t3Url: 'http://127.0.0.1:3773',
      registryPath,
      stateDir: join(dir, 'state'),
      localConfigPath: join(dir, 'local.json'),
      repoAliases: aliases,
      default: { modelSelection: { instanceId: 'claudeAgent', model: 'm' }, runtimeMode: 'full-access', interactionMode: 'default' },
    }),
  )
  return ['--config', configPath]
}

/** `gh api repos/<slug>` answers `<full_name> <archived>`; a slug in `missing` answers 404; the newest issue or PR number of every repo is `highest`; the label read (docketship#136) lists every docketship label as held. */
function github(opts: { archived?: string[]; missing?: string[]; highest?: number }): NonNullable<GitHubScript['run']> {
  return async (args) => {
    const path = args.find((arg) => arg.startsWith('repos/')) ?? ''
    if (args.includes('--paginate')) return DOCKETSHIP_LABELS.map((label) => label.name).join('\n')
    if (path.includes('/issues?')) return `${opts.highest ?? 0}\n`
    const slug = path.replace(/^repos\//, '')
    if (opts.missing?.includes(slug)) throw new Error(`gh: Not Found (HTTP 404)`)
    return `${slug} ${opts.archived?.includes(slug) === true}\n`
  }
}

function harness(run: NonNullable<GitHubScript['run']>, hubRows: number[] = []) {
  const hub = openHubStore({ path: ':memory:' })
  for (const number of hubRows) hub.upsert('issues', [{ repo: REPO, number, data: { repo: REPO, number } }])
  const lines: string[] = []
  const io: DoctorIo = {
    out: (line) => void lines.push(line),
    err: (line) => void lines.push(line),
    gh: fakeGitHub({ run }),
    // doctor closes the store it opens; the test keeps reading this one afterwards.
    hub: { exists: () => true, open: () => ({ ...hub, close: () => undefined }) },
  }
  return { io, hub, lines, text: () => lines.join('\n') }
}

const registry = [{ name: 'app', dir: '/work/app', tracker: `github ${REPO}` }]

describe('docketship doctor: repo aliases (docketship#137)', () => {
  it('fails an alias whose source repo is archived and names the alias', async () => {
    const args = configFor(registry, [{ from: 'acme/private', to: REPO }])
    const h = harness(github({ archived: ['acme/private'] }))
    expect(await runDoctor(args, h.io)).toBe(1)
    expect(h.text()).toContain('alias acme/private -> acme/app: acme/private is archived')
  })

  it('fails an alias whose target repo is archived and names the alias', async () => {
    const args = configFor(registry, [{ from: 'acme/private', to: 'acme/public' }])
    const h = harness(github({ archived: ['acme/public'] }))
    expect(await runDoctor(args, h.io)).toBe(1)
    expect(h.text()).toContain('alias acme/private -> acme/public: acme/public is archived')
  })

  it('fails an alias whose source answers 404 and names the alias', async () => {
    const args = configFor(registry, [{ from: 'acme/private', to: REPO }])
    const h = harness(github({ missing: ['acme/private'] }))
    expect(await runDoctor(args, h.io)).toBe(1)
    expect(h.text()).toMatch(/alias acme\/private -> acme\/app: acme\/private does not resolve.*404/)
  })

  it('passes an alias whose two repos are live', async () => {
    const args = configFor(registry, [{ from: 'acme/private', to: REPO }])
    const h = harness(github({}))
    expect(await runDoctor(args, h.io)).toBe(0)
    expect(h.text()).not.toContain('alias ')
  })
})

describe('docketship doctor: a registered repo that is archived (docketship#137)', () => {
  it('fails and names the repo', async () => {
    const args = configFor(registry, [])
    const h = harness(github({ archived: [REPO] }))
    expect(await runDoctor(args, h.io)).toBe(1)
    expect(h.text()).toContain('archived acme/app')
  })
})

describe('docketship doctor: mirror rows above the repo’s highest number (docketship#137)', () => {
  it('fails a repo whose mirror holds numbers above the highest one and prints the count', async () => {
    const args = configFor(registry, [])
    const h = harness(github({ highest: 3 }), [1, 2, 3, 1001, 1002])
    h.hub.upsert('prs', [{ repo: REPO, number: 1003, data: { repo: REPO, number: 1003 } }])
    expect(await runDoctor(args, h.io)).toBe(1)
    expect(h.text()).toContain('mirror acme/app: 3 rows above #3')
  })

  it('passes a repo whose mirror holds no number above the highest one', async () => {
    const args = configFor(registry, [])
    const h = harness(github({ highest: 3 }), [1, 2, 3])
    expect(await runDoctor(args, h.io)).toBe(0)
    expect(h.text()).not.toContain('mirror ')
  })

  it('--write marks those rows deleted in the hub store and prints the count', async () => {
    const args = configFor(registry, [])
    const h = harness(github({ highest: 3 }), [1, 2, 3, 1001, 1002])
    h.hub.upsert('prs', [{ repo: REPO, number: 1003, data: { repo: REPO, number: 1003 } }])
    expect(await runDoctor([...args, '--write'], h.io)).toBe(0)
    expect(h.text()).toContain('marked 3 rows deleted in the hub store')
    expect(h.hub.listRepo('issues', REPO).map((row) => row.number)).toEqual([1, 2, 3])
    expect(h.hub.listRepo('prs', REPO)).toEqual([])
  })

  it('does not read the hub store when the hub store file is absent', async () => {
    const args = configFor(registry, [])
    const h = harness(github({ highest: 3 }), [1001])
    h.io.hub = { exists: () => false, open: () => { throw new Error('opened') } }
    expect(await runDoctor(args, h.io)).toBe(0)
  })
})
