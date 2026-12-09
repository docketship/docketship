// docketship#5439 (PR #5499): done-check trusts a `Bot` author only through `trusted_authors` in the repo's `.github/docketship.yml` (docketship#4243).
// Stories the docketship App files (the loop's stories) read `untrusted body` and ran no Done-when `cmd:` item until the App was listed here.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { policyFrom, REPO_FILE_PATH } from '../../src/policy/repo-file.js'

const text = readFileSync(join(import.meta.dirname, '..', '..', REPO_FILE_PATH), 'utf8')
const parsed = policyFrom('docketship/docketship', text)
const trusted: readonly string[] = ('policy' in parsed ? parsed.policy.trusted_authors : undefined) ?? []

describe('docketship/docketship .github/docketship.yml trusted_authors', () => {
  it('is valid policy', () => {
    expect('policy' in parsed).toBe(true)
  })

  it('lists the docketship App, whose body done-check reads as a Bot author', () => {
    expect(trusted).toContain('docketship')
  })

  it('keeps the CI runner app and at least one other login it already listed', () => {
    expect(trusted).toContain('blacksmith-sh')
    expect(trusted.length).toBeGreaterThanOrEqual(3)
  })
})
