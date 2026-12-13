import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (p: string): string => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8')

describe('AGENTS.md', () => {
  it('holds the repo rules and CLAUDE.md imports it', () => {
    expect(read('AGENTS.md')).toContain('# Docketship')
    expect(read('CLAUDE.md').trim()).toBe('@AGENTS.md')
  })
  it('the brief contract names AGENTS.md', () => {
    expect(read('src/templates/_contract.md')).toContain('AGENTS.md')
    expect(read('tests/fixtures/brief/golden/partial-contract.txt')).toContain('AGENTS.md')
  })
})
