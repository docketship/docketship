import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { runRule } from '../../src/cli/commands/rule-cli.js'
import { BARE_PROFILE, FULL_PROFILE } from '../../src/core/provider-profile.js'
import { renderRule, ruleFiles } from '../../src/templates/templates.js'
import { firstMessage } from '../../src/templates/briefs.js'
import { ROWS } from '../fixtures/brief/rows.js'

// docketship#4271: the start brief names each trigger-only rule by its trigger and the path of the file that holds it.
const MODES = [
  { name: 'full', autostart: false, profile: FULL_PROFILE },
  { name: 'full autostart', autostart: true, profile: FULL_PROFILE },
  { name: 'bare', autostart: false, profile: BARE_PROFILE },
  { name: 'bare autostart', autostart: true, profile: BARE_PROFILE },
]
const POINTER = /^- (.+): (rules\/[a-z-]+\.md)$/gm
const pointersOf = (brief: string): Array<{ trigger: string; path: string }> => [...brief.matchAll(POINTER)].map((m) => ({ trigger: m[1] ?? '', path: m[2] ?? '' }))

describe('docketship#4271: the start brief points to every rules file', () => {
  for (const mode of MODES) {
    it(`${mode.name}: every pointer names a trigger and a file that exists, and every file under rules/ has a pointer`, () => {
      const brief = firstMessage(ROWS['start-issue'], [], [], { ...(mode.autostart ? { autostart: true as const } : {}), profile: mode.profile })
      const pointers = pointersOf(brief)
      expect(pointers.length).toBeGreaterThan(0)
      const onDisk = readdirSync(new URL('../../src/templates/rules/', import.meta.url)).sort()
      for (const pointer of pointers) {
        expect(pointer.trigger.length).toBeGreaterThan(3)
        expect(onDisk).toContain(pointer.path.replace(/^rules\//, ''))
      }
      expect(pointers.map((p) => p.path.replace(/^rules\//, '')).sort()).toEqual(onDisk)
      expect(new Set(pointers.map((p) => p.path)).size).toBe(pointers.length)
    })
  }
})

describe('docketship#4271: `docketship rule <file>` prints a rules file with the brief\'s commands filled in', () => {
  const run = (argv: string[]) => {
    let out = ''
    let err = ''
    const code = runRule(argv, { out: (t) => (out += t), err: (t) => (err += t) })
    return { code, out, err }
  }
  for (const mode of MODES) {
    it(`${mode.name}: every rules file renders with no unfilled {{variable}}`, () => {
      for (const file of ruleFiles()) {
        const text = renderRule(file, mode.autostart, mode.profile)
        expect(text, file).not.toMatch(/\{\{/)
        expect(text.length, file).toBeGreaterThan(50)
      }
    })
  }
  it('the command a brief names reads back the profile and launch mode it was rendered for', () => {
    for (const mode of MODES) {
      const brief = firstMessage(ROWS['start-issue'], [], [], { ...(mode.autostart ? { autostart: true as const } : {}), profile: mode.profile })
      const named = /`(docketship rule[^`]*) <file>`/.exec(brief)?.[1]
      expect(named, mode.name).toBeDefined()
      const argv = (named ?? '').split(' ').slice(2)
      const result = run([...argv, 'rules/follow-ups.md'])
      expect(result.code).toBe(0)
      expect(result.out).toBe(`${renderRule('follow-ups', mode.autostart, mode.profile)}\n`)
    }
  })
  it('a rule file that does not exist exits 2 and lists the rule names', () => {
    const result = run(['no-such-rule'])
    expect(result.code).toBe(2)
    expect(result.err).toContain('follow-ups')
  })
  it('a flag the command does not know exits 2', () => {
    expect(run(['follow-ups', '--wat']).code).toBe(2)
  })
  it('docketship#4677: the Done-when drafting rules ask a UI story whose surface has a feature-map file for a journey: item', () => {
    const result = run(['done-when-drafting'])
    expect(result.code).toBe(0)
    expect(result.out).toMatch(/A UI story whose surface has a file in the repo's feature map .* carries a `journey:` item/)
  })
  it('docketship#4779: the Done-when drafting rules say a journey: line holds only the ref, with notes indented below it', () => {
    const result = run(['done-when-drafting'])
    expect(result.code).toBe(0)
    expect(result.out).toContain('A `journey:` line holds only `<feature>/<name>`; notes go on an indented line below it.')
  })
  it('#166: the Done-when drafting rules tell a thread that drafts or rewrites a story to run story related and write one ## Overlap line per candidate', () => {
    const result = run(['done-when-drafting'])
    expect(result.code).toBe(0)
    expect(result.out).toContain('docketship story related')
    expect(result.out).toContain('## Overlap')
    expect(result.out).toContain('`supersedes #N`, `extends #N` or `distinct from #N: <reason>`')
    expect(result.out).toContain('--parent')
    expect(result.out).not.toContain('{{')
  })
  it('#166: the brief goldens for the stories a thread drafts show the Overlap instruction', () => {
    const golden = (name: string): string => readFileSync(new URL(`../fixtures/brief/golden/${name}.txt`, import.meta.url), 'utf8')
    expect(golden('define-issue')).toContain('## Overlap')
    expect(golden('full-start-issue')).toContain('a Done-when or `## Overlap` line: rules/done-when-drafting.md')
  })
  it('a rule that names the story-file command prints it, not its {{storyFile}} token', () => {
    const result = run(['follow-ups'])
    expect(result.out).toContain('docketship story file')
    expect(result.out).not.toContain('{{')
  })
})

// docketship#412: three eval sessions never opened rules/shipping.md and broke its rules, so the Start brief carries the three shipping rules itself.
describe('docketship#412: the Start brief carries the three shipping rules without a rules file', () => {
  for (const mode of MODES) {
    it(`${mode.name}: the brief itself names the chained check, the piped verdict and the stale pull request`, () => {
      const brief = firstMessage(ROWS['start-issue'], [], [], { ...(mode.autostart ? { autostart: true as const } : {}), profile: mode.profile })
      expect(brief).toContain('`git push` each run in their own command')
      expect(brief).toContain('`| tail`, `| head` and `| grep`')
      expect(brief).toMatch(/Right before a push to a branch with a PR, run `[^`]* <owner\/repo> pull <n>`/)
      expect(brief).toContain('refs/remotes/origin/develop')
      expect(brief).not.toContain('rules/shipping.md')
    })
  }
})
