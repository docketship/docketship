import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { registryCheckouts } from '../../../packages/agent/src/registry-checkout.js'
import { ConfigSchema, MINIMAL_CONFIG } from '../../../src/config/config.js'
import { ownRepo } from '../../../src/core/own-repo.js'
import { setRepoAliases } from '../../../src/core/repo-alias.js'
import { tmpDir } from '../../helpers/tmp.js'

afterEach(() => {
  setRepoAliases([])
})

describe('registryCheckouts with repoAliases (#3339)', () => {
  it('resolves ownRepo() and aliased slugs against a renamed registry entry', () => {
    const dir = tmpDir('registry-checkout-')
    const registryPath = join(dir, 'projects.json')
    writeFileSync(
      registryPath,
      JSON.stringify([{ id: 'docketship', name: 'docketship', dir: '/tmp/docketship-dev', tracker: 'github docketship/docketship-dev' }]),
    )
    const config = ConfigSchema.parse({ ...MINIMAL_CONFIG, registryPath })
    setRepoAliases([{ from: 'docketship/docketship', to: 'docketship/docketship-dev' }])

    const { checkoutFor } = registryCheckouts(config)
    expect(ownRepo()).toBe('docketship/docketship-dev')
    expect(checkoutFor(ownRepo())).toBe('/tmp/docketship-dev')
    expect(checkoutFor('docketship/docketship')).toBe('/tmp/docketship-dev')
  })

  it('local-wiring.ts (the journey-run wiring both agents share) looks up ownRepo() rather than hardcoding docketship/docketship', () => {
    const src = readFileSync(join(import.meta.dirname, '../../../packages/agent/src/local-wiring.ts'), 'utf8')
    expect(src).toContain('ownRepo()')
    expect(src).not.toContain("checkoutFor('docketship/docketship')")
  })
})
