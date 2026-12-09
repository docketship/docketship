// docketship#4084: `merge_batch` in `.github/docketship.yml` is validated by the strict schema and reaches the repo's RepoPolicy with its defaults filled in.
import { describe, expect, it } from 'vitest'
import { createPolicySource } from '../../packages/hub/src/github-read/policy-source.js'
import { readRepoFile } from '../../src/policy/repo-file.js'

const fileGh = (yaml: string) => ({ run: async () => ({ stdout: `HTTP/2 200\r\netag: "e1"\r\n\r\n${yaml}`, stderr: '' }) })
const read = (yaml: string) => readRepoFile('acme/app', null, fileGh(yaml) as never, 0)
const policyOf = async (yaml: string) => {
  const policy = (await read(yaml)).policy
  return createPolicySource({ projects: () => [{ name: 'app', tracker: 'github acme/app' }], repoFile: () => policy ?? null }).snapshot().repos['acme/app']
}

describe('merge_batch policy key (docketship#4084)', () => {
  it('reads max, form_window and test_timeout from the repo file', async () => {
    expect((await policyOf('merge_batch: { max: 6, form_window: 3m, test_timeout: 20m }\n'))?.mergeBatch).toEqual({ max: 6, formWindowMs: 3 * 60_000, testTimeoutMs: 20 * 60_000 })
  })

  it('fills in max 4, a 10 minute form window and a 45 minute test timeout', async () => {
    expect((await policyOf('merge_batch: {}\n'))?.mergeBatch).toEqual({ max: 4, formWindowMs: 10 * 60_000, testTimeoutMs: 45 * 60_000 })
  })

  it('reads a max outside 2 to 8, an hour duration and an unknown key as invalid', async () => {
    for (const bad of ['merge_batch: { max: 1 }\n', 'merge_batch: { max: 9 }\n', 'merge_batch: { form_window: 1h }\n', 'merge_batch: { size: 4 }\n']) {
      expect((await read(bad)).invalid, bad).toContain('merge_batch')
    }
  })

  it('gives a repo with no merge_batch key no mergeBatch field', async () => {
    expect(await policyOf('merge_window: 0\n')).not.toHaveProperty('mergeBatch')
  })
})
