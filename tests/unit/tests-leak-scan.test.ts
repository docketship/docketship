import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { TEST_OWNER } from '../helpers/test-owner.js'

// #3297: tests/ names no private machine, tailnet, home path, login, email or repo. The generic shapes run everywhere; the owner's
// denylist lives outside the tree (~/.config/docketship/leak-denylist.txt, #3288), so its run happens only where the file exists.
// Each Mac holds its own copy; `scripts/leak-denylist-compare.ts` prints both copies' sha256 values and exits 1 when they differ (#4723).
// tests/.leak-allow lists the files that keep a neutral placeholder matching a shape (`/Users/owner/`, `*.ts.net`, `100.64.x.x`).
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const denylist = join(homedir(), '.config', 'docketship', 'leak-denylist.txt')

function scanTests(extra: string[]): { status: number | null; findings: string[]; last: string } {
  // PATH without gitleaks: the scan then runs its own rules only, and the result does not depend on the machine's installs.
  const run = spawnSync(process.execPath, [join(root, 'scripts', 'leak-scan.ts'), join(root, 'tests'), ...extra], {
    encoding: 'utf8',
    env: { ...process.env, PATH: '/nonexistent' },
  })
  const lines = run.stdout.split('\n').filter((l) => l !== '')
  return { status: run.status, findings: lines.filter((l) => !l.startsWith('info ') && !l.startsWith('count ') && !l.endsWith(' findings')), last: lines.at(-1) ?? '' }
}

describe('tests/ passes the leak scan', () => {
  it('prints 0 findings for the generic shapes', () => {
    const result = scanTests([])
    expect(result.findings).toEqual([])
    expect(result.last).toBe('0 findings')
    expect(result.status).toBe(0)
  })

  // #4683: a machine's denylist can hold the owner's first name as a bare line, and CI holds no denylist. This run puts that line in a
  // temp denylist (built from TEST_OWNER, so this file names no owner), so a test file that spells the name out fails on every machine.
  it('prints 0 findings when the denylist holds the owner first name as a bare line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'leak-owner-name-'))
    try {
      const file = join(dir, 'owner-name.txt')
      writeFileSync(file, `${TEST_OWNER.name}\n`)
      const result = scanTests(['--denylist', file])
      expect(result.findings).toEqual([])
      expect(result.last).toBe('0 findings')
      expect(result.status).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(!existsSync(denylist))('prints 0 findings against the owner denylist', () => {
    const result = scanTests(['--denylist', denylist])
    expect(result.findings).toEqual([])
    expect(result.last).toBe('0 findings')
    expect(result.status).toBe(0)
  })
})
