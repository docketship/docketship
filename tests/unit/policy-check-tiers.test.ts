// docketship#4081 (reqts/merge-batch.md, "Two check tiers"): `checks.ready` and `checks.batch` in `.github/docketship.yml` are validated by the strict schema and reach the repo's RepoPolicy.
import { describe, expect, it } from 'vitest'
import { createPolicySource } from '../../packages/hub/src/github-read/policy-source.js'
import { readRepoFile } from '../../src/policy/repo-file.js'

const fileGh = (yaml: string) => ({ run: async () => ({ stdout: `HTTP/2 200\r\netag: "e1"\r\n\r\n${yaml}`, stderr: '' }) })
const read = (yaml: string) => readRepoFile('acme/app', null, fileGh(yaml) as never, 0)

const TIERS = `checks:
  ready: [typecheck, lint, unit]
  batch: [integration, e2e]
`

describe('checks policy key (docketship#4081)', () => {
  it('reads both tiers from the repo file', async () => {
    const held = await read(TIERS)
    expect(held.invalid).toBeUndefined()
    expect(held.policy?.checks).toEqual({ ready: ['typecheck', 'lint', 'unit'], batch: ['integration', 'e2e'] })
  })

  it('reads an unknown key under checks as invalid and gives no policy', async () => {
    const held = await read('checks:\n  ready: [unit]\n  later: [e2e]\n')
    expect(held.policy).toBeNull()
    expect(held.invalid).toContain('acme/app .github/docketship.yml is not valid policy')
    expect(held.invalid).toContain('checks')
  })

  it('reads an empty name and a non-list tier as invalid', async () => {
    expect((await read("checks:\n  ready: ['']\n")).invalid).toContain('checks')
    expect((await read('checks:\n  batch: e2e\n')).invalid).toContain('checks')
  })

  it('keeps the lower layers when the file is invalid', async () => {
    const invalid = await read('checks:\n  later: [e2e]\n')
    const snapshot = createPolicySource({ projects: () => [{ name: 'app', tracker: 'github acme/app', risk: 'low', auto_merge: true }], repoFile: () => invalid.policy }).snapshot()
    expect(snapshot.repos['acme/app']?.risk).toBe('low')
    expect(snapshot.repos['acme/app']?.autoMerge).toBe(true)
    expect(snapshot.repos['acme/app']).not.toHaveProperty('checks')
  })

  it('reaches the repo policy as checks, and a repo with no checks key has none', async () => {
    const policy = (await read(TIERS)).policy
    const snapshot = createPolicySource({ projects: () => [{ name: 'app', tracker: 'github acme/app' }, { name: 'other', tracker: 'github acme/other' }], repoFile: (repo) => (repo === 'acme/app' ? policy : null) }).snapshot()
    expect(snapshot.repos['acme/app']?.checks).toEqual({ ready: ['typecheck', 'lint', 'unit'], batch: ['integration', 'e2e'] })
    expect(snapshot.repos['acme/other']).not.toHaveProperty('checks')
  })
})
