// docketship#121: the self-hosting and repo-onboarding guides name commands and link to each other. This test reads both files and fails when a command or a link in them no longer resolves.
// A fenced command that starts with `docketship` must name a command in `COMMANDS` (src/cli/commands.ts), and every `--flag` on it must appear in that command's usage string.
// A fenced command that starts with another program must start with a program this test lists in EXTERNAL_PROGRAMS; the test runs none of them.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { COMMANDS } from '../../src/cli/commands.js'

const ROOT = path.resolve(import.meta.dirname, '../..')
const GUIDES = ['docs/self-hosting.md', 'docs/repo-onboarding.md']

/** Programs a guide's fenced block may start a command with. Each line is a step for the reader's shell; none runs here. */
const EXTERNAL_PROGRAMS = new Set(['brew', 'npm', 'launchctl', 'systemctl', 'journalctl', 'tailscale', 't3', 'claude', 'gh', 'git', 'pnpm', 'wrangler', 'mkdir', 'cp', 'tar', 'ls', 'cat', 'tail'])

const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8')

/** The lines of every fenced `bash`, `sh` or `shell` block, with `\` continuations joined and comments and blank lines dropped. */
function fencedCommands(markdown: string): string[] {
  const lines: string[] = []
  for (const block of markdown.matchAll(/^```(?:bash|sh|shell)\n([\s\S]*?)^```/gm)) {
    const joined = (block[1] ?? '').replace(/\\\n\s*/g, ' ')
    for (const line of joined.split('\n')) {
      const trimmed = line.trim()
      if (trimmed !== '' && !trimmed.startsWith('#')) lines.push(trimmed)
    }
  }
  return lines
}

/** Every inline code span that starts with `docketship <word>` or `npx docketship <word>`. */
function inlineDocketshipSpans(markdown: string): string[] {
  const withoutFences = markdown.replace(/^```[\s\S]*?^```/gm, '')
  return [...withoutFences.matchAll(/`((?:npx )?docketship [a-z][^`]*)`/g)].map((match) => match[1] ?? '')
}

interface Invocation {
  sub: string
  flags: string[]
}

/** `npx docketship health --json` gives `{ sub: 'health', flags: ['--json'] }`; a line that does not start with `docketship` gives undefined. */
function invocationOf(line: string): Invocation | undefined {
  const tokens = line.replace(/^npx /, '').split(/\s+/)
  if (tokens[0] !== 'docketship' || tokens[1] === undefined) return undefined
  return { sub: tokens[1], flags: tokens.filter((token) => /^--[a-z][a-z-]*/.test(token)).map((token) => token.replace(/^(--[a-z][a-z-]*).*$/, '$1')) }
}

/** The anchor GitHub gives a heading: lower case, punctuation dropped, spaces turned into hyphens. */
const slugOf = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replace(/`/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-')

const anchorsOf = (markdown: string): Set<string> => new Set([...markdown.replace(/^```[\s\S]*?^```/gm, '').matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => slugOf(match[1] ?? '')))

/** Relative link targets, `[text](target)`, with web and mail links left out. */
const relativeLinksOf = (markdown: string): string[] =>
  [...markdown.replace(/^```[\s\S]*?^```/gm, '').matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)].map((match) => match[1] ?? '').filter((target) => !/^[a-z][a-z0-9+.-]*:/i.test(target))

describe.each(GUIDES)('%s', (guide) => {
  it('exists', () => {
    expect(existsSync(path.join(ROOT, guide))).toBe(true)
  })

  it('names only docketship commands that the CLI registers, with flags the command lists', () => {
    const markdown = read(guide)
    const invocations = [...fencedCommands(markdown), ...inlineDocketshipSpans(markdown)].map(invocationOf).filter((invocation): invocation is Invocation => invocation !== undefined)
    const problems: string[] = []
    for (const { sub, flags } of invocations) {
      const command = COMMANDS.find((candidate) => candidate.name === sub)
      if (command === undefined) {
        problems.push(`docketship ${sub}: not a registered command`)
        continue
      }
      for (const flag of flags) if (!command.usage.includes(flag)) problems.push(`docketship ${sub} ${flag}: the usage string does not list ${flag}`)
    }
    expect(problems).toEqual([])
  })

  it('starts every other fenced command with a program the test lists', () => {
    const unlisted = fencedCommands(read(guide))
      .filter((line) => invocationOf(line) === undefined)
      .map((line) => line.split(/\s+/)[0] ?? '')
      .filter((program) => program !== 'npx' && !EXTERNAL_PROGRAMS.has(program))
    expect(unlisted).toEqual([])
  })

  it('links only to files and headings that exist', () => {
    const markdown = read(guide)
    const problems: string[] = []
    for (const target of relativeLinksOf(markdown)) {
      const [file = '', anchor] = target.split('#')
      const resolved = file === '' ? path.join(ROOT, guide) : path.resolve(ROOT, path.dirname(guide), file)
      if (!existsSync(resolved)) {
        problems.push(`${target}: ${path.relative(ROOT, resolved)} does not exist`)
      } else if (anchor !== undefined && resolved.endsWith('.md') && !anchorsOf(readFileSync(resolved, 'utf8')).has(anchor)) {
        problems.push(`${target}: ${path.relative(ROOT, resolved)} has no heading that gives #${anchor}`)
      }
    }
    expect(problems).toEqual([])
  })
})

describe('docs/self-hosting.md', () => {
  const headings = (): string[] => [...read('docs/self-hosting.md').replace(/^```[\s\S]*?^```/gm, '').matchAll(/^## (.+)$/gm)].map((match) => match[1] ?? '')

  it.each(['One machine', 'Two machines', 'T3 Code', 'Backup', 'Health checks'])('has a "## %s" section', (heading) => {
    expect(headings()).toContain(heading)
  })

  it('links docs/repo-onboarding.md and names `docketship health`', () => {
    const markdown = read('docs/self-hosting.md')
    expect(markdown).toContain('repo-onboarding.md')
    expect(markdown).toContain('docketship health')
  })
})
