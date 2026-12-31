// #427: a brief tells a thread to edit a PR or issue body through `docketship body-edit`, which re-reads the body right before it writes.
// A brief line that tells a thread to write a whole body with `gh api ... -X PATCH -F body=` drops every edit made after the thread read the body.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runBodyEdit } from '../../src/cli/commands/body-edit-cli.js'
import { BARE_PROFILE } from '../../src/core/provider-profile.js'
import { answerMessage, approveMessage, cleanupMessage, defineMessage, firstMessage } from '../../src/templates/briefs.js'
import { bodyEditCommand, DEFAULT_TEMPLATE_DIR, renderRule, ruleVars } from '../../src/templates/templates.js'
import { ROWS } from '../fixtures/brief/rows.js'

/** A whole-body write to an issue or PR: `gh api repos/<r>/(issues|pulls)/<n> -X PATCH -F body=`. A comment write (`issues/comments/<id>`) is another path. */
const WHOLE_BODY_WRITE = /gh api repos\/[^\s`)]*\/(?:issues|pulls)\/(?!comments\/)[^\s`)]*\s+-X PATCH\s+-[fF] body=/

/** Every template source file under src/templates/, markdown and TypeScript, rules included. */
function templateSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return templateSources(path)
    return /\.(md|ts)$/.test(name) ? [path] : []
  })
}

describe('#427: no brief line writes a whole body', () => {
  for (const file of templateSources(DEFAULT_TEMPLATE_DIR)) {
    it(`${file.slice(DEFAULT_TEMPLATE_DIR.length + 1)} holds no \`gh api ... -X PATCH -F body=\` write to an issue or PR`, () => {
      const hits = readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => WHOLE_BODY_WRITE.test(line))
      expect(hits).toEqual([])
    })
  }

  it('the pattern matches the line the story briefs used to carry and skips a comment write', () => {
    expect(WHOLE_BODY_WRITE.test('(gh api repos/o/r/issues/5 -X PATCH -F body=@file)')).toBe(true)
    expect(WHOLE_BODY_WRITE.test('`gh api repos/o/r/pulls/5 -X PATCH -f body=x`')).toBe(true)
    expect(WHOLE_BODY_WRITE.test('gh api repos/o/r/issues/comments/9 -X PATCH -F body=@<file>')).toBe(false)
  })
})

describe('#427: the briefs name the body-edit command', () => {
  const command = bodyEditCommand()
  const MESSAGES = {
    start: firstMessage(ROWS['start-issue']),
    'start (autostart)': firstMessage(ROWS['start-issue'], [], [], { autostart: true }),
    'start (no ask tool)': firstMessage(ROWS['start-issue'], [], [], { profile: BARE_PROFILE }),
    'start-goal': firstMessage(ROWS['start-goal-issue']),
    answer: answerMessage(ROWS['answer-issue']),
    define: defineMessage(ROWS['start-issue']),
    approve: approveMessage(ROWS['start-issue']),
    cleanup: cleanupMessage('o/r', []),
    'work rules': ruleVars().workRules,
  }

  it('the command is this node binary and the bundle cli.js running `body-edit`', () => {
    expect(bodyEditCommand({}, pathToFileURL('/opt/picker-live/dist/cli.js'))).toBe(`${process.execPath} /opt/picker-live/dist/cli.js body-edit`)
  })

  for (const [name, text] of Object.entries(MESSAGES)) {
    it(`the ${name} message holds no whole-body PATCH`, () => {
      expect(text.split('\n').filter((line) => WHOLE_BODY_WRITE.test(line))).toEqual([])
    })
    it(`the ${name} message names body-edit`, () => {
      expect(text).toContain('body-edit')
    })
  }

  it('the work rules point to the rules file that holds the command', () => {
    expect(MESSAGES['work rules']).toContain(': rules/body-edits.md')
  })

  it('the rules file prints the full command and both change forms', () => {
    const rule = renderRule('body-edits')
    expect(rule).toContain(`${command} <owner/repo> <n>`)
    expect(rule).toContain('--append-file <file>')
    expect(rule).toContain("--replace '<exact old text>' --with '<new text>'")
    expect(rule).not.toMatch(/\{\{/)
  })

  it('every command line in the defining, approving and cleanup briefs passes a change form body-edit accepts', () => {
    const lines = [MESSAGES.define, MESSAGES.approve, MESSAGES.cleanup].flatMap((text) => text.split('\n')).filter((line) => line.includes(`${command} `))
    expect(lines.length).toBeGreaterThanOrEqual(3)
    for (const line of lines) expect(line, line).toMatch(/--append-file <file>|--replace '[^']*' --with '[^']*'/)
  })

  it('the command exits 2 with a usage line when given no arguments', async () => {
    let err = ''
    const code = await runBodyEdit([], { gh: { run: () => Promise.reject(new Error('no gh')) }, readFile: () => '', out: () => {}, err: (t) => void (err += t) })
    expect(code).toBe(2)
    expect(err).toContain('usage: docketship body-edit')
  })
})
