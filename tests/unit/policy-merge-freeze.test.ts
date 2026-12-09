// docketship#4082: `merge_freeze` in `.github/docketship.yml` is validated by the strict schema and reaches the repo's RepoPolicy.
import { describe, expect, it } from 'vitest'
import { createPolicySource } from '../../packages/hub/src/github-read/policy-source.js'
import { readRepoFile } from '../../src/policy/repo-file.js'

const fileGh = (yaml: string) => ({ run: async () => ({ stdout: `HTTP/2 200\r\netag: "e1"\r\n\r\n${yaml}`, stderr: '' }) })
const read = (yaml: string) => readRepoFile('acme/app', null, fileGh(yaml) as never, 0)

const WINDOW = `merge_freeze:
  - { from: '2026-12-24T00:00:00Z', to: '2026-12-27T00:00:00Z', reason: holiday }
`

describe('merge_freeze policy key (docketship#4082)', () => {
  it('reads a window from the repo file', async () => {
    const held = await read(WINDOW)
    expect(held.invalid).toBeUndefined()
    expect(held.policy?.merge_freeze).toEqual([{ from: '2026-12-24T00:00:00Z', to: '2026-12-27T00:00:00Z', reason: 'holiday' }])
  })

  it('reads an unknown key in a window, a window that ends before it starts, and a date with no offset as invalid', async () => {
    expect((await read("merge_freeze:\n  - { from: '2026-12-24T00:00:00Z', to: '2026-12-27T00:00:00Z', reason: x, why: y }\n")).invalid).toContain('merge_freeze')
    expect((await read("merge_freeze:\n  - { from: '2026-12-27T00:00:00Z', to: '2026-12-24T00:00:00Z', reason: x }\n")).invalid).toContain('from must be before to')
    expect((await read("merge_freeze:\n  - { from: '2026-12-24', to: '2026-12-27', reason: x }\n")).invalid).toContain('merge_freeze')
  })

  it('reaches the repo policy as mergeFreeze, and a repo with no windows has none', async () => {
    const policy = (await read(WINDOW)).policy
    const snapshot = createPolicySource({ projects: () => [{ name: 'app', tracker: 'github acme/app' }, { name: 'other', tracker: 'github acme/other' }], repoFile: (repo) => (repo === 'acme/app' ? policy : null) }).snapshot()
    expect(snapshot.repos['acme/app']?.mergeFreeze).toEqual([{ from: '2026-12-24T00:00:00Z', to: '2026-12-27T00:00:00Z', reason: 'holiday' }])
    expect(snapshot.repos['acme/other']).not.toHaveProperty('mergeFreeze')
  })
})
