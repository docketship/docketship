// docketship#3339: `repoRenameMain` over real files: a sqlite hub store, a sqlite state store, a registry file and a 0600 config file. A dry run opens both stores read-only and changes no file;
// an apply moves the keys, rewrites the registry, adds the alias with the config's permission bits kept, and a second apply changes nothing.
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openHubStore } from '../../src/adapters/hub-store.ts'
import { openStateStore } from '../../src/state/open-state-store.ts'
import { repoRenameMain } from '../../src/cli/commands/repo-rename-cli.ts'
import { tmpDir } from '../helpers/tmp.ts'

const OLD = 'docketship/docketship'
const NEW = 'docketship/docketship-dev'

async function setup() {
  const dir = tmpDir('repo-rename-')
  const hubPath = join(dir, 'hub.sqlite')
  const statePath = join(dir, 'state.sqlite')
  const registry = join(dir, 'projects.json')
  const config = join(dir, 'config.json')
  const hub = openHubStore({ path: hubPath })
  hub.upsert('issues', [{ repo: OLD, number: 4, data: { repo: OLD, number: 4 }, edges: [{ kind: 'refs', to: 'other/x#1' }] }])
  hub.upsert('rows', [{ key: `story:${OLD}#4`, deadlineAt: 1_900_000_000_000, data: { repo: OLD } }])
  hub.close()
  const state = openStateStore(`sqlite:${statePath}`, {})
  await state.putRecords(`gh:${OLD}:issues`, { '4': { repo: OLD, number: 4 } })
  await state.close()
  writeFileSync(registry, JSON.stringify([{ name: 'docketship', tracker: `github ${OLD}` }]))
  writeFileSync(config, JSON.stringify({ stateDir: dir, registryPath: registry, stateStore: { url: `sqlite:${statePath}` } }))
  chmodSync(config, 0o600)
  return { dir, hubPath, statePath, registry, config }
}

const run = async (config: string, ...rest: string[]) => {
  const out: string[] = []
  const err: string[] = []
  const code = await repoRenameMain([OLD, NEW, '--config', config, ...rest], { out: (t) => out.push(t), err: (t) => err.push(t) })
  return { code, out: out.join(''), err: err.join('') }
}

describe('repoRenameMain over real files', () => {
  it('a dry run counts each family and leaves every file as it was', async () => {
    const f = await setup()
    const before = [f.registry, f.config].map((path) => readFileSync(path, 'utf8'))
    const result = await run(f.config, '--dry-run')
    expect(result.err).toBe('')
    expect(result.code).toBe(0)
    expect(result.out).toContain('hub issues: 1')
    expect(result.out).toContain('hub rows: 1')
    expect(result.out).toContain('set gh:<repo>:issues: 1')
    expect([f.registry, f.config].map((path) => readFileSync(path, 'utf8'))).toEqual(before)
    const hub = openHubStore({ path: f.hubPath })
    expect(hub.repoItem('issues', OLD, 4)).toBeDefined()
    hub.close()
  })

  it('an apply moves the keys and the registry, adds the alias with the config mode kept, and a second apply changes nothing', async () => {
    const f = await setup()
    const first = await run(f.config)
    expect(first.err).toBe('')
    expect(first.code).toBe(0)
    const hub = openHubStore({ path: f.hubPath })
    expect(hub.repoItem('issues', NEW, 4)?.data).toEqual({ repo: NEW, number: 4 })
    expect(hub.edgesFrom(`${NEW}#4`)).toEqual([{ kind: 'refs', to: 'other/x#1' }])
    expect(hub.rowsDueBy(Number.MAX_SAFE_INTEGER).map((row) => row.key)).toEqual([`story:${NEW}#4`])
    hub.close()
    const state = openStateStore(`sqlite:${f.statePath}`, {})
    expect(await state.getAllRecords(`gh:${NEW}:issues`)).toEqual({ '4': { repo: NEW, number: 4 } })
    await state.close()
    expect(JSON.parse(readFileSync(f.registry, 'utf8'))).toEqual([{ name: 'docketship', tracker: `github ${NEW}` }])
    expect(JSON.parse(readFileSync(f.config, 'utf8')).repoAliases).toEqual([{ from: OLD, to: NEW }])
    expect(statSync(f.config).mode & 0o777).toBe(0o600)

    const second = await run(f.config)
    expect(second.code).toBe(0)
    expect(second.out).toContain('nothing to change')
  })
})
