// docketship#4282: a `**/` segment in a hold path covers zero or more directories, wherever it sits in the pattern.
import { describe, expect, it } from 'vitest'
import { matchesHoldGlob } from '../../src/core/facts.js'

describe('matchesHoldGlob', () => {
  it.each([
    ['services/api/migrations/x.py', 'services/api/**/migrations/**'],
    ['services/api/app/db/migrations/x.py', 'services/api/**/migrations/**'],
    ['a.sql', '**/*.sql'],
    ['db/a.sql', '**/*.sql'],
    ['secrets/key', '**/secrets/**'],
    ['a/b/c.ts', 'a/**/b/**/c.ts'],
    ['a/x/b/c.ts', 'a/**/b/**/c.ts'],
    ['a/b/y/c.ts', 'a/**/b/**/c.ts'],
  ])('%s matches %s', (path, pattern) => {
    expect(matchesHoldGlob(path, pattern)).toBe(true)
  })

  it.each([
    ['services/apimigrations/x.py', 'services/api/**/migrations/**'],
    ['services/api/oldmigrations/x.py', 'services/api/**/migrations/**'],
    ['services/api/x.py', 'services/api/**/migrations/**'],
    ['foobar', 'foo**/bar'],
    ['xa.sql', '**/a.sql'],
  ])('%s does not match %s', (path, pattern) => {
    expect(matchesHoldGlob(path, pattern)).toBe(false)
  })
})
