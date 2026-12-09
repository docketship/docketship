import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runBodyTemplate } from '../../src/cli/commands/body-template-cli.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'

/** A fake `gh api repos/<repo>/contents/<path>`: `files` maps a path to its text, any other path is a 404. */
function run(argv: string[], files: Record<string, string>, fail?: string, personal: Record<string, string> = {}) {
  const personalDir = tmpDir('body-template-')
  mkdirSync(personalDir, { recursive: true })
  for (const [name, text] of Object.entries(personal)) writeFileSync(join(personalDir, name), text)
  const out: string[] = []
  const err: string[] = []
  const paths: string[] = []
  const gh = fakeGitHub({
    run: (args) => {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? ''
      const path = endpoint.replace(/^repos\/[^/]+\/[^/]+\/contents\//, '')
      paths.push(path)
      if (fail !== undefined) throw Object.assign(new Error('gh failed'), { stderr: fail })
      const text = files[path]
      if (text === undefined) throw Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' })
      return text
    },
  })
  const code = runBodyTemplate(argv, { gh, personalDir, out: (t) => out.push(t), err: (t) => err.push(t) })
  return { code, out: out.join(''), err: err.join(''), paths }
}

describe('docketship body-template', () => {
  it('prints the packaged story body for a repo with no ISSUE_TEMPLATE file', () => {
    const result = run(['o/r', 'story'], {})
    expect(result.code).toBe(0)
    expect(result.out).toContain('## Done when')
    expect(result.out).toContain("## Won't")
    expect(result.out).toContain('dependencies/blocked_by -X POST -F issue_id=')
    expect(result.out).not.toContain('after:')
    expect(result.paths).toEqual(['.github/ISSUE_TEMPLATE/story.md', '.github/ISSUE_TEMPLATE/story.yml', '.github/ISSUE_TEMPLATE/story.yaml'])
  })

  it('story #1207: the packaged story body has a ## Related section before blocked by:, whose placeholder names a story, the shared assumption, and agrees or conflicts:', () => {
    const out = run(['o/r', 'story'], {}).out
    const related = out.indexOf('## Related')
    expect(related).toBeGreaterThan(out.indexOf("## Won't"))
    expect(related).toBeLessThan(out.indexOf('blocked by:'))
    const section = out.slice(related, out.indexOf('blocked by:'))
    expect(section).toContain('- #<n>: <assumption both stories share>. agrees | conflicts: <how, and how it resolves>')
    expect(section).toContain('none found: <search run>')
  })

  it('prints the packaged epic body for a repo with no ISSUE_TEMPLATE file', () => {
    const result = run(['o/r', 'epic'], {})
    expect(result.code).toBe(0)
    expect(result.out).toContain('## Done when')
    expect(result.out).toContain("## Won't")
    expect(result.out).not.toBe(run(['o/r', 'story'], {}).out)
  })

  it('prints the repo story file in place of the packaged body', () => {
    const result = run(['o/r', 'story'], { '.github/ISSUE_TEMPLATE/story.md': 'REPO STORY\n' })
    expect(result.out).toBe('REPO STORY\n')
    expect(result.err).toBe('')
  })

  it('prints the repo epic file for epic and leaves story packaged', () => {
    const files = { '.github/ISSUE_TEMPLATE/epic.md': 'REPO EPIC\n' }
    expect(run(['o/r', 'epic'], files).out).toBe('REPO EPIC\n')
    expect(run(['o/r', 'story'], files).out).toContain('## Done when')
  })

  it('prints the packaged PR body, with a lede and Closes #N, when the repo has no pull_request_template.md', () => {
    const result = run(['o/r', 'pr'], {})
    expect(result.code).toBe(0)
    expect(result.out).toContain('Closes #')
    expect(result.paths).toEqual(['.github/pull_request_template.md'])
  })

  it('replaces the packaged PR body with the repo pull_request_template.md in that repo only', () => {
    const files = { '.github/pull_request_template.md': 'REPO PR TEMPLATE\n' }
    expect(run(['o/r', 'pr'], files).out).toBe('REPO PR TEMPLATE\n')
    // another repo's lookup misses the file and gets the packaged body
    expect(run(['o/other', 'pr'], {}).out).toContain('Closes #')
  })

  it('warns and prints the packaged body when the read fails for a reason other than 404', () => {
    const result = run(['o/r', 'pr'], {}, 'gh: Server Error (HTTP 500)')
    expect(result.code).toBe(0)
    expect(result.out).toContain('Closes #')
    expect(result.err).toContain('500')
  })

  it('exits 2 with usage for an unknown kind', () => {
    const result = run(['o/r', 'wiki'], {})
    expect(result.code).toBe(2)
    expect(result.err).toContain('usage: docketship body-template')
  })

  describe('repo .yml issue forms', () => {
    const FORM = [
      'name: Story',
      'description: A story',
      'body:',
      '  - type: markdown',
      '    attributes:',
      '      value: One plain sentence.',
      '  - type: textarea',
      '    attributes:',
      '      label: Done when',
      '      description: "Each item starts with test:, cmd: or James:."',
      '      value: "- `test:` "',
      '  - type: input',
      '    attributes:',
      '      label: Epic',
      '      placeholder: owner/repo#N',
      '  - type: dropdown',
      '    attributes:',
      '      label: Size',
      '      options: [Trivial, Standard, Complex]',
      '  - type: checkboxes',
      '    attributes:',
      '      label: Before merge',
      '      options:',
      '        - label: Tests written first',
      '        - label: Follow-ups filed',
      '',
    ].join('\n')

    it('prints a story.yml form as a markdown skeleton', () => {
      const result = run(['o/r', 'story'], { '.github/ISSUE_TEMPLATE/story.yml': FORM })
      expect(result.code).toBe(0)
      expect(result.err).toBe('')
      expect(result.out).toContain('One plain sentence.')
      expect(result.out).toContain('## Done when')
      expect(result.out).toContain('Each item starts with test:, cmd: or James:.')
      expect(result.out).toContain('- `test:`')
      expect(result.out).toContain('## Epic')
      expect(result.out).toContain('<owner/repo#N>')
      expect(result.out).toContain('## Size')
      expect(result.out).toContain('<one of: Trivial, Standard, Complex>')
      expect(result.out).toContain('- [ ] Tests written first')
      expect(result.out).toContain('- [ ] Follow-ups filed')
      expect(result.out).not.toContain('type:')
    })

    it('reads epic.yaml for an epic and prefers the .md file when both exist', () => {
      expect(run(['o/r', 'epic'], { '.github/ISSUE_TEMPLATE/epic.yaml': FORM }).out).toContain('## Done when')
      const both = run(['o/r', 'story'], { '.github/ISSUE_TEMPLATE/story.md': 'MD STORY\n', '.github/ISSUE_TEMPLATE/story.yml': FORM })
      expect(both.out).toBe('MD STORY\n')
    })

    it('warns and prints the packaged body for a .yml file that is not an issue form', () => {
      const result = run(['o/r', 'story'], { '.github/ISSUE_TEMPLATE/story.yml': 'body: [unclosed' })
      expect(result.code).toBe(0)
      expect(result.err).toContain('story.yml')
      expect(result.out).toContain("## Won't")
    })

    it('does not look for a form for the pr kind', () => {
      expect(run(['o/r', 'pr'], {}).paths).toEqual(['.github/pull_request_template.md'])
    })
  })

  describe('personal copy in the bridge config directory', () => {
    it('replaces the packaged body for every repo', () => {
      const personal = { 'body-story.md': 'MY STORY\n' }
      expect(run(['o/a', 'story'], {}, undefined, personal).out).toBe('MY STORY\n')
      expect(run(['o/b', 'story'], {}, undefined, personal).out).toBe('MY STORY\n')
    })

    it('covers each kind from its own file and leaves the other kinds packaged', () => {
      const personal = { 'body-epic.md': 'MY EPIC\n', 'body-pr.md': 'MY PR\n' }
      expect(run(['o/r', 'epic'], {}, undefined, personal).out).toBe('MY EPIC\n')
      expect(run(['o/r', 'pr'], {}, undefined, personal).out).toBe('MY PR\n')
      expect(run(['o/r', 'story'], {}, undefined, personal).out).toContain('## Done when')
    })

    it('wins over a repo file and reads no repo file at all', () => {
      const result = run(['o/r', 'story'], { '.github/ISSUE_TEMPLATE/story.md': 'REPO STORY\n' }, undefined, { 'body-story.md': 'MY STORY\n' })
      expect(result.out).toBe('MY STORY\n')
      expect(result.paths).toEqual([])
    })
  })
})
