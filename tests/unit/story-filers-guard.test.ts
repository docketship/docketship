// #4312: every story reaches the tracker through `fileStory`, which files it under its epic and writes its `## Related` section. A new `gh issue create` call
// outside the allowed files is a filer that skips both steps, so this guard names it.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..', '..')
/** Files that call `gh issue create` on purpose: `fileStory` and `ensureEpic` themselves, and the walkthrough's sample epic (an epic has no parent and no Related section). */
const ALLOWED = new Set(['src/github-writes/story-file.ts', 'packages/hub/src/walkthrough-service.ts'])

const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? filesUnder(path) : /\.(ts|tsx)$/.test(name) ? [path] : []
  })

describe('story filers', () => {
  it('no source file outside story-file.ts and the walkthrough epic calls gh issue create', () => {
    const offenders = [...filesUnder(join(ROOT, 'src')), ...filesUnder(join(ROOT, 'packages'))]
      .map((path) => relative(ROOT, path))
      .filter((path) => !ALLOWED.has(path))
      .filter((path) => /\[\s*'issue'\s*,\s*'create'/.test(readFileSync(join(ROOT, path), 'utf8')))
    expect(offenders).toEqual([])
  })

  it('the work rules name the story file command on the Follow-ups and Related stories lines, and no brief tells a thread to run gh issue create --parent', () => {
    // docketship#4271: the Follow-ups and Related stories lines moved to rules/follow-ups.md.
    const rules = readFileSync(join(ROOT, 'src/templates/rules/follow-ups.md'), 'utf8').split('\n')
    const followUps = rules.find((line) => line.startsWith('- Follow-ups:')) ?? ''
    const related = rules.find((line) => line.startsWith('- Related stories:')) ?? ''
    expect(followUps).toContain('{{storyFile}} <owner/repo> --parent')
    expect(followUps).not.toContain('gh issue create --parent')
    expect(related).toContain('{{storyFile}}')
    const templates = join(ROOT, 'src/templates')
    const bare = readdirSync(templates).filter((name) => name.endsWith('.md') && readFileSync(join(templates, name), 'utf8').includes('gh issue create --parent'))
    expect(bare).toEqual([])
  })
})
