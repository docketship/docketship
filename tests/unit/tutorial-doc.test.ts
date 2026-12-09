// docketship#2350: `docs/tutorial.md` takes a new user from install to one finished story. It has a section for each step, names only commands `docketship` has, links only files that exist,
// and matches the sample story the first-run walkthrough files (`reqts/first-run-walkthrough.md`).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { COMMANDS } from '../../src/cli/commands.js'
import { SAMPLE_EPIC_TITLE, sampleStoryBody } from '../../packages/hub/src/walkthrough-service.ts'

const root = fileURLToPath(new URL('../../', import.meta.url))
const tutorial = readFileSync(join(root, 'docs/tutorial.md'), 'utf8')

/** The `## ` headings of the tutorial, lowercased. */
const sections = [...tutorial.matchAll(/^## (.+)$/gm)].map((match) => (match[1] as string).toLowerCase())

describe('docs/tutorial.md', () => {
  it('opens with a title and one plain sentence on what the reader ends with', () => {
    const [title, , first] = tutorial.split('\n')
    expect(title).toBe('# Tutorial')
    expect(first).toMatch(/one story/i)
  })

  it.each([
    ['install', /install/],
    ['add another machine', /add another machine|second mac/],
    ['limits', /limits/],
    ['pick a repo', /repo/],
    ['write a first story', /first story|write a story/],
    ['watch it run', /watch/],
    ['review the pr', /review/],
  ])('has a section for %s', (_name, pattern) => {
    expect(sections.some((heading) => pattern.test(heading)), `a "## " heading matching ${pattern}`).toBe(true)
  })

  it('puts the steps in the order install, machine, limits, repo, story, run, review', () => {
    const at = (pattern: RegExp): number => sections.findIndex((heading) => pattern.test(heading))
    const order = [/install/, /add another machine|second mac/, /limits/, /repo/, /first story|write a story/, /watch/, /review/].map(at)
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it('names the two commands the install and the second machine run', () => {
    expect(tutorial).toContain('npx docketship setup')
    expect(tutorial).toMatch(/npx docketship join <code>/)
  })

  // docketship#5156: a hub with no App starts and polls through the gh login, so one setup run reaches the setup page and the App is optional.
  it('lists one setup run, then github-app register as optional with the hub restart', () => {
    const install = tutorial.slice(tutorial.indexOf('## 1.'), tutorial.indexOf('## 2.'))
    const first = install.indexOf('npx docketship setup')
    const register = install.indexOf('npx docketship github-app register')
    const restart = install.indexOf('launchctl kickstart -k gui/$(id -u)/com.docketship.docketship-hub')
    expect(first).toBeGreaterThanOrEqual(0)
    expect(install.indexOf('npx docketship setup', first + 1)).toBe(-1)
    expect([first, register, restart].sort((a, b) => a - b)).toEqual([first, register, restart])
    expect(install).toMatch(/GitHub App is optional/)
    expect(install).toContain('`gh` login')
  })

  it('docs/getting-started.md names the App step optional and the gh login as the hub\'s reader without it', () => {
    const guide = readFileSync(join(root, 'docs/getting-started.md'), 'utf8')
    const register = guide.indexOf('## Register your GitHub App')
    const signIn = guide.indexOf('## Sign in and walk the setup page')
    expect(register).toBeGreaterThan(guide.indexOf('npx docketship setup'))
    expect(signIn).toBeGreaterThan(register)
    const between = guide.slice(register, signIn)
    expect(between).toContain('This step is optional')
    expect(between).toContain('`gh` login')
    expect(between).toContain('launchctl kickstart -k gui/$(id -u)/com.docketship.docketship-hub')
    expect(guide).not.toMatch(/exits at start|second `setup`|a second time/)
  })

  it('names only docketship commands that exist', () => {
    const known = new Set(COMMANDS.map((command) => command.name))
    // Only code spans and fenced blocks name commands; the prose says "docketship files" and "docketship opens".
    const code = [...tutorial.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)].map((match) => match[0]).join('\n')
    const named = [...code.matchAll(/docketship ([a-z][a-z-]*)/g)].map((match) => match[1] as string)
    expect(named.length).toBeGreaterThan(3)
    const unknown = [...new Set(named)].filter((name) => !known.has(name))
    expect(unknown).toEqual([])
  })

  it('links only files that exist', () => {
    const missing = [...tutorial.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)]
      .map((match) => match[1] as string)
      .filter((target) => !/^[a-z]+:/i.test(target) && !target.startsWith('/'))
      .filter((target) => !existsSync(join(root, 'docs', target)))
    expect(missing).toEqual([])
  })

  it('shows the sample story the walkthrough files, so the two paths agree', () => {
    expect(tutorial).toContain(SAMPLE_EPIC_TITLE)
    expect(tutorial).toContain(sampleStoryBody('<owner>/<repo>#<epic number>'))
  })
})
