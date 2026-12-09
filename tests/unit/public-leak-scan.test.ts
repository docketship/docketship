import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../helpers/tmp.js'

// #3296: the paths a public export carries (source, packages, relay, launchd, hooks, scripts, CLAUDE.md and the reqts
// files named in reqts/PUBLIC.txt) pass scripts/leak-scan.ts with 0 findings. The denylist is the owner's private file, so this
// test checks the generic and secret shapes only; the owner's denylist run is a `cmd:` item on the story.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SHIPPED_DIRS = ['src', 'packages', 'relay', 'launchd', 'hooks', 'scripts']
const SKIPPED = new Set(['node_modules', 'dist', '.git', '.worktrees'])

function publicReqts(): string[] {
  return readFileSync(join(root, 'reqts', 'PUBLIC.txt'), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'))
}

function stage(): string {
  const dir = tmpDir()
  const filter = (src: string) => !SKIPPED.has(src.split('/').at(-1)!)
  for (const d of SHIPPED_DIRS) cpSync(join(root, d), join(dir, d), { recursive: true, filter })
  for (const f of ['CLAUDE.md', '.leak-allow']) cpSync(join(root, f), join(dir, f))
  for (const f of publicReqts()) {
    mkdirSync(dirname(join(dir, f)), { recursive: true })
    cpSync(join(root, f), join(dir, f))
  }
  return dir
}

describe('the shipped paths pass the leak scan', () => {
  it('lists only reqts files that exist', () => {
    const files = publicReqts()
    expect(files.length).toBeGreaterThan(0)
    for (const f of files) {
      expect(f.startsWith('reqts/'), f).toBe(true)
      expect(existsSync(join(root, f)), f).toBe(true)
    }
  })

  it('prints 0 findings over the staged export', () => {
    // PATH without gitleaks: the scan then runs its own rules only, and the result does not depend on the machine's installs.
    const run = spawnSync(process.execPath, [join(root, 'scripts', 'leak-scan.ts'), stage()], {
      encoding: 'utf8',
      env: { ...process.env, PATH: '/nonexistent' },
    })
    const findings = run.stdout.split('\n').filter((l) => l !== '' && !l.startsWith('info ') && !l.startsWith('count '))
    expect(findings).toEqual(['0 findings'])
    expect(run.status).toBe(0)
  })

  it('has a CLAUDE.md that names no file the export leaves out', () => {
    const text = readFileSync(join(root, 'CLAUDE.md'), 'utf8')
    expect(text).not.toMatch(/MISTAKES|docs\/(analysis|plans|goals)/)
  })
})
