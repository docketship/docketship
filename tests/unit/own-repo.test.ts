// docketship#3339: the repo docketship files its own issues in (the Flag button, a heal escalation, an error-fix thread, a journal review) follows a configured rename, so the day the private repo
// becomes `docketship/docketship-dev` no code change is needed and no issue lands in the public repo that takes the old name.
import { afterEach, describe, expect, it } from 'vitest'
import { ownRepo } from '../../src/core/own-repo.ts'
import { setRepoAliases } from '../../src/core/repo-alias.ts'

afterEach(() => setRepoAliases([]))

describe('ownRepo', () => {
  it('is docketship/docketship with no alias', () => {
    expect(ownRepo()).toBe('docketship/docketship')
  })

  it('is the renamed slug once the config lists the rename', () => {
    setRepoAliases([{ from: 'docketship/docketship', to: 'docketship/docketship-dev' }])
    expect(ownRepo()).toBe('docketship/docketship-dev')
  })
})
