// #3308: the README and docs/ explain docketship to a T3 Code user who has never heard of it.
// The README's first screen names T3 Code and what docketship adds, links every guide, and shows a picker screenshot.
// Each guide exists and opens with a title. `configuration.md` names every top-level config key and only `DOCKETSHIP_`
// variables that production code reads.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ConfigSchema } from '../../src/config/config.js'

const root = fileURLToPath(new URL('../../', import.meta.url))
const read = (path: string): string => readFileSync(join(root, path), 'utf8')

const GUIDES = [
  'getting-started',
  'tutorial',
  'concepts',
  'writing-stories',
  'architecture',
  'configuration',
  'security',
  't3-code',
  'relay',
  'repo-onboarding',
  'backup',
  'wall-frame',
  'faq',
] as const

/** Every file under `dir` (relative to the repo root) whose name ends in `.ts` or `.tsx`, skipping tests and node_modules. */
function sourceFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) found.push(...sourceFiles(path))
    else if (/\.tsx?$/.test(entry.name)) found.push(path)
  }
  return found
}

describe('README.md first screen (#3308)', () => {
  const readme = read('README.md')
  const firstScreen = readme.split('\n').slice(0, 25).join('\n')

  it('names T3 Code, and what docketship adds to it', () => {
    expect(firstScreen).toMatch(/T3 Code/)
    expect(firstScreen).toMatch(/docketship\b.*\b(automation|handles the threads|keeps)/i)
  })

  it('opens with the alpha notice', () => {
    expect(readme.split('\n').slice(0, 6).join('\n')).toMatch(/alpha/i)
  })

  it('shows a picker screenshot that exists and is not empty', () => {
    const image = /!\[[^\]]*\]\((docs\/images\/[^)\s]+\.png)\)/.exec(readme)?.[1]
    expect(image, 'README embeds a docs/images/*.png').toBeDefined()
    expect(statSync(join(root, image as string)).size).toBeGreaterThan(10_000)
  })

  it('links every guide', () => {
    const missing = GUIDES.filter((name) => !readme.includes(`docs/${name}.md`))
    expect(missing).toEqual([])
  })

  it('carries no maintainer runbook: no updater, contract-test or sandbox section', () => {
    expect(readme).not.toMatch(/^## (Contract test|Sandbox and drive|Checks before a push|Merging into develop)/m)
  })
})

describe('docs/ guides (#3308)', () => {
  for (const name of GUIDES) {
    it(`docs/${name}.md exists and opens with a title`, () => {
      expect(existsSync(join(root, `docs/${name}.md`)), `docs/${name}.md`).toBe(true)
      expect(read(`docs/${name}.md`).trimStart()).toMatch(/^# \S/)
    })
  }

  it('relative links in README.md and docs/*.md point at a file that exists', () => {
    const dead: string[] = []
    const files = ['README.md', ...GUIDES.map((name) => `docs/${name}.md`)]
    for (const file of files) {
      if (!existsSync(join(root, file))) continue
      const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/') + 1) : ''
      for (const [, target] of read(file).matchAll(/\]\(([^)\s#]+)(?:#[^)\s]*)?\)/g)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(target as string)) continue
        if (!existsSync(join(root, dir, target as string))) dead.push(`${file}: ${target as string}`)
      }
    }
    expect(dead).toEqual([])
  })

  it('the maintainer runbook the README gave up lives under docs/contributing/', () => {
    expect(existsSync(join(root, 'docs/contributing/maintainer-runbook.md'))).toBe(true)
  })
})

describe('docs/configuration.md (#3308)', () => {
  const text = existsSync(join(root, 'docs/configuration.md')) ? read('docs/configuration.md') : ''

  it('names every top-level key of config.json in backticks', () => {
    const missing = Object.keys(ConfigSchema.shape).filter((key) => !text.includes(`\`${key}\``))
    expect(missing).toEqual([])
  })

  it('names only DOCKETSHIP_ variables that production code reads', () => {
    const code = ['src', 'packages/hub/src', 'packages/agent/src', 'hooks', 'launchd']
      .filter((dir) => existsSync(join(root, dir)))
      .flatMap((dir) => (dir === 'src' || dir.startsWith('packages') ? sourceFiles(dir) : []))
      .map((path) => read(path))
      .join('\n')
    const named = [...new Set([...text.matchAll(/\bDOCKETSHIP_[A-Z0-9_]+\b/g)].map((m) => m[0]))]
    const unread = named.filter((name) => !code.includes(name))
    expect(unread).toEqual([])
  })

  it('says Sentry is off until a DSN is set', () => {
    expect(text).toMatch(/Sentry[^\n]*\boff\b/i)
  })
})
