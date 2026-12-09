import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../helpers/tmp.js'

// docketship#3295: the shipped skill lives in `skills/docketship` and carries none of the owner's personal rules. Wave 7A: it replaces the issue-loop and conductor skills.
// Needles are joined from parts so this file stays clean when a later scan runs over tests/.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SKILLS = ['docketship']
const RETIRED_SKILLS = ['docketship-issue-loop', 'docketship-conductor']
const OVERRIDE_SENTENCE = 'This message overrides any installed docketship skill for this thread. Where a skill or a section of AGENTS.md or CLAUDE.md says otherwise, follow this message.'
const PERSONAL = [
  'cs' + 'wap',
  'rt' + 'k',
  'chez' + 'moi',
  'fa' + 'ble',
  'opus' + '-5',
  'ja' + 'mes',
  'villa' + 'rrubia',
  'jup' + 'iter',
  'mer' + 'cury',
  'phas' + 'ic',
  'fl' + 'ux',
  'pre' + 'diction',
  'claude-' + 'conductor',
  '~/.claude',
]

describe('docketship#3295: the shipped skills', () => {
  it.each(SKILLS)('skills/%s/SKILL.md exists and its frontmatter name is the directory name', (name) => {
    const file = join(root, 'skills', name, 'SKILL.md')
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf8')).toMatch(new RegExp(`^---\\nname: ${name}\\n`))
  })

  it('the leak scan over skills/ with the personal-rule denylist prints 0 findings', () => {
    const denylist = join(tmpDir('public-skills-'), 'denylist.txt')
    writeFileSync(denylist, PERSONAL.join('\n') + '\n')
    const run = spawnSync(process.execPath, [join(root, 'scripts', 'leak-scan.ts'), join(root, 'skills'), '--denylist', denylist], {
      encoding: 'utf8',
      env: { ...process.env, PATH: dirname(process.execPath) },
    })
    expect(run.stdout.trim().split('\n').at(-1)).toBe('0 findings')
    expect(run.stdout).not.toMatch(/ denylist:/)
    expect(run.status).toBe(0)
  })

  it.each(['tools/issue-loop', 'tools/conductor/skill'])('%s no longer holds a skill', (dir) => {
    expect(existsSync(join(root, dir, 'SKILL.md'))).toBe(false)
    expect(existsSync(join(root, dir, 'skill'))).toBe(false)
  })

  it.each(SKILLS)('.claude/skills/%s links to skills/%s for threads in this repo', (name) => {
    const link = join(root, '.claude', 'skills', name)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readlinkSync(link)).toBe(`../../skills/${name}`)
  })

  it('.claude/skills holds no link under the old skill names', () => {
    for (const old of ['issue-loop', 'conductor']) expect(existsSync(join(root, '.claude', 'skills', old))).toBe(false)
  })

  it.each(RETIRED_SKILLS)('skills/%s is gone, with no link in .claude/skills', (name) => {
    expect(existsSync(join(root, 'skills', name))).toBe(false)
    expect(lstatSync(join(root, '.claude', 'skills', name), { throwIfNoEntry: false })).toBeUndefined()
  })

  it('the shipped skill names the commands the instruction block names', () => {
    const text = readFileSync(join(root, 'skills', 'docketship', 'SKILL.md'), 'utf8')
    for (const needle of ['docketship story file', '--parent', 'docketship done-check --lint', 'docketship policy', 'docketship skills instructions', '## Done when', '## Won\'t', 'approvals:', 'journeys:']) expect(text).toContain(needle)
  })

  it('every brief golden that holds the contract preamble carries the override sentence and names no retired skill', () => {
    const dir = join(root, 'tests', 'fixtures', 'brief', 'golden')
    const texts = readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8'))
    const named = texts.filter((text) => text.includes('This message overrides'))
    expect(named.length).toBeGreaterThan(0)
    for (const text of named) expect(text).toContain(OVERRIDE_SENTENCE)
    for (const text of texts) for (const old of RETIRED_SKILLS) expect(text).not.toContain(old)
  })
})
