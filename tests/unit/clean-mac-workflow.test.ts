// #3310: .github/workflows/clean-mac.yml runs outside Pipecraft on Blacksmith's blacksmith-6vcpu-macos-latest with a new temp HOME, and proves the package installs.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
// Comment lines explain the workflow and may name what it avoids; only the steps are checked.
const text = readFileSync(join(root, '.github', 'workflows', 'clean-mac.yml'), 'utf8')
  .split('\n')
  .filter((l) => !l.trimStart().startsWith('#'))
  .join('\n')

describe('clean-mac.yml (#3310)', () => {
  // The owner, 2026-11-18: docketship is not public yet, so the macOS run happens only by hand.
  it('runs only by hand: no PR, push or tag trigger', () => {
    const on = text.slice(text.indexOf('\non:'), text.indexOf('\nconcurrency:'))
    expect(on.trim()).toBe('on:\n  workflow_dispatch:')
  })

  it('runs on blacksmith-6vcpu-macos-latest, not on vars.CI_RUNNER', () => {
    expect(text).toMatch(/runs-on: blacksmith-6vcpu-macos-latest/)
    expect(text).not.toContain('CI_RUNNER')
  })

  it('sets HOME to a new temp dir before the first install step, and names no ~/.t3', () => {
    const home = text.indexOf('HOME=')
    expect(home).toBeGreaterThan(-1)
    expect(home).toBeLessThan(text.indexOf('pnpm install'))
    expect(text).not.toContain('.t3')
  })

  it('checks the home is empty before any npm or pnpm install writes ~/.npm into it', () => {
    const check = text.indexOf('test -z "$(ls -A "$HOME")"')
    expect(check).toBeGreaterThan(-1)
    expect(check).toBeLessThan(text.indexOf('npm install'))
    expect(check).toBeLessThan(text.indexOf('pnpm install'))
  })

  it('runs install, build, the uncached full suite, the pack and the offline doctor in that order', () => {
    const steps = ['pnpm install --frozen-lockfile', 'pnpm build', 'pnpm test:full --no-cache', 'npm pack', 'doctor --offline']
    const at = steps.map((s) => text.indexOf(s))
    expect(at.every((i) => i > -1), steps.filter((_, i) => at[i] === -1).join(', ')).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  })

  it('creates the --pack-destination directory before npm pack (npm pack exits ENOENT when it is missing)', () => {
    const mkdir = text.indexOf('mkdir -p "$RUNNER_TEMP/pack"')
    expect(mkdir).toBeGreaterThan(-1)
    expect(mkdir).toBeLessThan(text.indexOf('npm pack'))
  })

  it('reads no secret', () => {
    expect(text).not.toContain('secrets.')
  })
})
