// docketship#5206: `docketship hooks install` run from npm's npx cache links the hooks into the newest fixed copy that `setup` made under `~/.local/share/docketship/<version>`
// (#5178), and says `setup` must run first when there is none. Runs `hooksMain` against a temp home with the real file adapters.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { realHooksDeps } from '../../src/adapters/hooks-install-live.js'
import { hooksMain } from '../../src/hooks/install.js'
import { tmpDir } from '../helpers/tmp.js'

const SHIMS = ['goal-stop-cap', 'gh-app-write', 'ask-gate']

const put = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

/** A docketship package folder holding the hook shims. */
function packageAt(root: string): string {
  put(path.join(root, 'package.json'), '{"name":"docketship"}')
  put(path.join(root, 'dist', 'cli.js'), '// cli\n')
  for (const name of SHIMS) put(path.join(root, 'hooks', `${name}.sh`), '#!/bin/sh\n')
  return root
}

interface Fixture {
  home: string
  npx: string
  fixed: (name: string) => string
  hooksDir: string
}

function fixture(): Fixture {
  const home = path.join(tmpDir('hooks-fixed-'), 'home with space')
  fs.mkdirSync(home, { recursive: true })
  const fixed = (name: string): string => path.join(home, '.local', 'share', 'docketship', name, 'node_modules', 'docketship')
  return { home, npx: packageAt(path.join(home, '.npm', '_npx', 'abc123', 'node_modules', 'docketship')), fixed, hooksDir: path.join(home, '.claude', 'hooks') }
}

async function run(f: Fixture, packageRoot: string, argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const deps = realHooksDeps({ home: f.home, packageRoot, out: (line) => out.push(line), err: (line) => err.push(line), now: () => new Date('2026-12-03T10:00:00.000Z'), interactive: false })
  const code = await hooksMain(argv, deps)
  return { code, out: out.join('\n'), err: err.join('\n') }
}

const linkTarget = (f: Fixture, name: string): string => fs.readlinkSync(path.join(f.hooksDir, `${name}.sh`))

describe('hooks install from the npx cache (#5206)', () => {
  it('links the hooks into the newest fixed copy, comparing versions as numbers and skipping a partial copy', async () => {
    const f = fixture()
    packageAt(f.fixed('1.9.0'))
    packageAt(f.fixed('1.10.0'))
    // A killed setup copy leaves a `<version>.partial-<pid>` folder; its name sorts after every real version.
    packageAt(f.fixed('9.0.0.partial-4242'))
    const r = await run(f, f.npx, ['install', '--yes'])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    for (const name of ['goal-stop-cap', 'gh-app-write']) {
      expect(linkTarget(f, name)).toBe(path.join(f.fixed('1.10.0'), 'hooks', `${name}.sh`))
      expect(linkTarget(f, name)).not.toContain('/_npx/')
    }
    expect(r.out).not.toContain("npm's npx cache")
    const manifest = JSON.parse(fs.readFileSync(path.join(f.home, '.local', 'state', 'docketship', 'hooks-install.json'), 'utf8')) as { links: Array<{ path: string; target: string }> }
    expect(manifest.links.map((link) => link.target).sort()).toEqual(['gh-app-write', 'goal-stop-cap'].map((name) => path.join(f.fixed('1.10.0'), 'hooks', `${name}.sh`)))
  })

  it('exits 1 naming setup, and changes nothing, when no fixed copy exists', async () => {
    const f = fixture()
    const r = await run(f, f.npx, ['install', '--yes'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('docketship setup')
    expect(r.err).toContain(path.join(f.home, '.local', 'share', 'docketship'))
    expect(fs.existsSync(path.join(f.home, '.claude'))).toBe(false)
    expect(fs.existsSync(path.join(f.home, '.local', 'state'))).toBe(false)
  })

  it('treats a folder that holds only a partial copy as no fixed copy', async () => {
    const f = fixture()
    packageAt(f.fixed('1.0.0.partial-77'))
    const r = await run(f, f.npx, ['install', '--yes'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('docketship setup')
    expect(fs.existsSync(f.hooksDir)).toBe(false)
  })

  it('a --dry-run from the npx cache prints the fixed copy it would link and writes nothing', async () => {
    const f = fixture()
    packageAt(f.fixed('1.2.0'))
    const r = await run(f, f.npx, ['install', '--dry-run'])
    expect(r.code).toBe(0)
    expect(r.out).toContain(`-> ${path.join(f.fixed('1.2.0'), 'hooks', 'goal-stop-cap.sh')}`)
    expect(fs.existsSync(f.hooksDir)).toBe(false)
  })

  it('a package outside the npx cache links into its own hooks folder and ignores the fixed copies', async () => {
    const f = fixture()
    packageAt(f.fixed('1.2.0'))
    const global = packageAt(path.join(f.home, 'prefix', 'lib', 'node_modules', 'docketship'))
    const r = await run(f, global, ['install', '--yes'])
    expect(r.code).toBe(0)
    expect(linkTarget(f, 'goal-stop-cap')).toBe(path.join(global, 'hooks', 'goal-stop-cap.sh'))
  })
})
