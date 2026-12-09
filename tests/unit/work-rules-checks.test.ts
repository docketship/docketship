// #4272: a work rule that cites an incident (`#<n>` or a date) names the test, lint or gate that enforces it in a `Check:` clause.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ruleChecksProblems } from '../helpers/work-rules-checks.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const rulesPath = join(repoRoot, 'src', 'templates', '_work-rules.md')
const everyPathExists = (): boolean => true
const noPathExists = (): boolean => false

describe('#4272: ruleChecksProblems', () => {
  it('flags a bullet that cites an issue number and has no Check clause', () => {
    const problems = ruleChecksProblems('- Latency: measure first (#1234).\n', everyPathExists)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('Latency')
    expect(problems[0]).toContain('no `Check:` clause')
  })

  it('flags a bullet that cites a date and has no Check clause', () => {
    expect(ruleChecksProblems('- Containers: remove them; 49 leaked on 2026-10-24.\n', everyPathExists)).toHaveLength(1)
  })

  it('passes a bullet that cites no incident and has no Check clause', () => {
    expect(ruleChecksProblems('- Rebasing: rebase without asking.\n', noPathExists)).toEqual([])
  })

  it('passes a cited bullet whose Check clause names an existing path', () => {
    const text = '- Test command: run it (#1741). Check: `tests/unit/brief-templates.test.ts`.\n'
    expect(ruleChecksProblems(text, (path) => path === 'tests/unit/brief-templates.test.ts')).toEqual([])
  })

  it('fails a Check clause whose path does not exist', () => {
    const problems = ruleChecksProblems('- Test command: run it (#1741). Check: `tests/unit/gone.test.ts`.\n', noPathExists)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('tests/unit/gone.test.ts')
    expect(problems[0]).toContain('does not exist')
  })

  it('passes `Check: none (<why>)` and fails `Check: none` with no reason', () => {
    expect(ruleChecksProblems('- Deletions: run rg (#449). Check: none (no gate reads the merged tree).\n', noPathExists)).toEqual([])
    expect(ruleChecksProblems('- Deletions: run rg (#449). Check: none.\n', noPathExists)).toHaveLength(1)
  })

  it('reads a Check clause on a continuation line and in a sub-bullet as part of its bullet', () => {
    const text = '- Never ask:\n  - a question already answered (#1).\n  - Check: none (prose only).\n- Rebasing: no incident.\n'
    expect(ruleChecksProblems(text, noPathExists)).toEqual([])
  })
})

describe('#4272: src/templates/_work-rules.md', () => {
  it('gives every bullet that cites an incident a Check clause naming an existing path or `none (<why>)`', () => {
    const exists = (path: string): boolean => {
      try {
        readFileSync(join(repoRoot, path))
        return true
      } catch {
        return false
      }
    }
    expect(ruleChecksProblems(readFileSync(rulesPath, 'utf8'), exists)).toEqual([])
  })
})
