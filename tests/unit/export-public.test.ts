// #3310: scripts/export-public.ts <tag> copies the paths `.public-paths` lists from a tag into a temp dir, drops the private
// workflows and release config, runs scripts/leak-scan.ts, and pushes one commit authored `Docketship Release` to the public repo.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../helpers/tmp.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCRIPT = join(root, 'scripts', 'export-public.ts')
// Git runs in temp dirs outside the repo, so tests/helpers/git-env.ts keeps the vitest GIT_* vars out of the child.
const GIT_ENV = { ...process.env, PATH: process.env.PATH ?? '', GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com' }
delete (GIT_ENV as Record<string, unknown>).GIT_DIR

function git(cwd: string, ...args: string[]): string {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV })
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`)
  return run.stdout.trim()
}

const PUBLIC_PATHS = ['.public-paths', 'src/', 'README.md', '.github/', '!src/private/'].join('\n')

function fixtureRepo(extra: Record<string, string> = {}): string {
  const dir = tmpDir('export-src-')
  const files: Record<string, string> = {
    '.public-paths': PUBLIC_PATHS,
    'src/a.ts': 'export const a = 1\n',
    'src/private/b.ts': 'export const b = 2\n',
    'README.md': '# fixture\n',
    '.github/workflows/pipeline.yml': 'name: Pipeline\n',
    '.release-it.cjs': 'module.exports = {}\n',
    'MISTAKES.md': '# private\n',
    'reqts/private.md': '# private\n',
    ...extra,
  }
  git(dir, 'init', '-q', '-b', 'main')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'one')
  git(dir, 'tag', 'v1.0.0')
  return dir
}

function bareRemote(): string {
  const dir = tmpDir('export-remote-')
  git(dir, 'init', '-q', '--bare', '-b', 'main')
  return dir
}

function run(args: string[]) {
  const out = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: GIT_ENV })
  return { code: out.status, stdout: out.stdout, stderr: out.stderr }
}

describe('scripts/export-public.ts (#3310)', () => {
  it('copies only the listed paths, drops the private workflows and release config, and prints the count and 0 findings on a dry run', () => {
    const repo = fixtureRepo()
    const outDir = tmpDir('export-out-')
    const out = run(['v1.0.0', '--repo', repo, '--dry-run', '--list', '--out', outDir])
    expect(out.stderr).toBe('')
    expect(out.code).toBe(0)
    const listed = out.stdout.split('\n').filter((l) => l.startsWith('file '))
    expect(listed).toEqual(['file .public-paths', 'file README.md', 'file src/a.ts'])
    expect(out.stdout).toContain('3 files')
    expect(out.stdout).toContain('0 findings')
  })

  it('exits 1 and pushes nothing when a copied file matches the denylist', () => {
    const repo = fixtureRepo({ 'src/a.ts': 'export const host = "Secret-Host.local"\n' })
    const remote = bareRemote()
    const denylist = join(tmpDir('export-deny-'), 'denylist.txt')
    writeFileSync(denylist, '# private names\nsecret-host\n')
    const out = run(['v1.0.0', '--repo', repo, '--remote', remote, '--denylist', denylist])
    expect(out.code).toBe(1)
    expect(out.stdout.split('\n')).toContain('src/a.ts:1 denylist')
    expect(out.stdout).not.toContain('Secret-Host')
    expect(git(remote, 'branch', '--list')).toBe('')
    expect(git(remote, 'tag', '--list')).toBe('')
  })

  it('does not fail a file that matches a denylist word only in a path it leaves out', () => {
    const repo = fixtureRepo({ 'reqts/private.md': 'secret-host\n' })
    const denylist = join(tmpDir('export-deny-'), 'denylist.txt')
    writeFileSync(denylist, 'secret-host\n')
    expect(run(['v1.0.0', '--repo', repo, '--dry-run', '--denylist', denylist]).code).toBe(0)
  })

  it('pushes one commit authored Docketship Release with the same tag, then one more commit per later tag', () => {
    const repo = fixtureRepo()
    const remote = bareRemote()
    const first = run(['v1.0.0', '--repo', repo, '--remote', remote])
    expect(first.code).toBe(0)
    expect(git(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(['.public-paths', 'README.md', 'src/a.ts'])
    expect(git(remote, 'log', '--format=%an|%s', 'main')).toBe('Docketship Release|release v1.0.0')
    expect(git(remote, 'rev-parse', 'v1.0.0^{commit}')).toBe(git(remote, 'rev-parse', 'main'))

    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 3\n')
    git(repo, 'commit', '-q', '-am', 'two')
    git(repo, 'tag', 'v1.1.0')
    expect(run(['v1.1.0', '--repo', repo, '--remote', remote]).code).toBe(0)
    expect(git(remote, 'log', '--format=%an|%s', 'main').split('\n')).toEqual(['Docketship Release|release v1.1.0', 'Docketship Release|release v1.0.0'])
    expect(git(remote, 'show', 'main:src/a.ts')).toContain('a = 3')
  })

  it('exits 2 naming a listed path the tag does not hold', () => {
    const repo = fixtureRepo({ '.public-paths': '.public-paths\nsrc/\nLICENSE\n' })
    const out = run(['v1.0.0', '--repo', repo, '--dry-run'])
    expect(out.code).toBe(2)
    expect(out.stderr).toContain('LICENSE')
  })
})

describe('.public-paths (#3310)', () => {
  const lines = readFileSync(join(root, '.public-paths'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))
  const includes = lines.filter((l) => !l.startsWith('!'))
  const covers = (path: string) => includes.some((p) => p === path || (p.endsWith('/') && path.startsWith(p)))
  // `dist` is not tracked: tsup and vite write it from these build inputs.
  const BUILD_INPUTS = ['src/', 'packages/', 'tsup.config.ts', 'vite.config.ts', 'tsconfig.json', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']

  it('covers every package.json files entry, and the inputs that build dist', () => {
    const files = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { files: string[] }).files
    for (const entry of files.filter((f) => !f.startsWith('!') && f !== 'dist')) {
      const target = entry.includes('*') ? `${entry.slice(0, entry.lastIndexOf('/'))}/` : entry
      expect(covers(target), `${entry} is in package.json files but not in .public-paths`).toBe(true)
    }
    for (const input of BUILD_INPUTS) expect(covers(input), `${input} builds dist but is not in .public-paths`).toBe(true)
  })

  it('excludes each path package.json files excludes', () => {
    const files = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { files: string[] }).files
    for (const entry of files.filter((f) => f.startsWith('!'))) expect(lines, entry).toContain(entry)
  })

  it('lists no private workflow, release config or log', () => {
    for (const forbidden of ['.github/workflows/', '.release-it.cjs', '.pipecraftrc', 'MISTAKES.md', '.claude/']) {
      expect(includes.filter((p) => forbidden.startsWith(p) || p.startsWith(forbidden)), forbidden).toEqual([])
    }
  })
})
