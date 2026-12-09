import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

// #4723: each Mac keeps its own owner denylist, and an edit on one Mac left the other's copy unchanged with no check reporting it.
// scripts/leak-denylist-compare.ts takes two named lists and prints each one's sha256 over its normalised terms, never a term.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const script = join(root, 'scripts', 'leak-denylist-compare.ts')

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'leak-denylist-compare-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function list(name: string, text: string): string {
  const file = join(dir, name)
  writeFileSync(file, text)
  return file
}

// PATH holds only the temp dir: a test that wants `ssh` puts a fake there, and no other run reaches a real binary.
function compare(args: string[]): { status: number | null; out: string } {
  const run = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { PATH: dir, HOME: dir } })
  return { status: run.status, out: `${run.stdout}${run.stderr}` }
}

const TERMS_A = ['alpha-term', 'bravo-term', 'charlie-term']

describe('leak-denylist-compare', () => {
  it('exits 1 on two lists that differ by one term, names both sha256 values and prints no term', () => {
    const a = list('a.txt', `${TERMS_A.join('\n')}\n`)
    const b = list('b.txt', `${[...TERMS_A, 'delta-term'].join('\n')}\n`)
    const result = compare([`mac-a=${a}`, `mac-b=${b}`])
    expect(result.status).toBe(1)
    const shaA = /^mac-a sha256 ([0-9a-f]{64}) terms 3$/m.exec(result.out)
    const shaB = /^mac-b sha256 ([0-9a-f]{64}) terms 4$/m.exec(result.out)
    expect(shaA, result.out).not.toBeNull()
    expect(shaB, result.out).not.toBeNull()
    expect(shaA![1]).not.toBe(shaB![1])
    expect(result.out).toMatch(/^split /m)
    for (const term of [...TERMS_A, 'delta-term']) expect(result.out.toLowerCase()).not.toContain(term)
  })

  it('exits 0 on two lists with equal terms in a different order and case', () => {
    const a = list('a.txt', `# owner denylist\n${TERMS_A.join('\n')}\n`)
    const b = list('b.txt', `  CHARLIE-TERM\nAlpha-Term\n\nbravo-term  \nalpha-term\n`)
    const result = compare([`mac-a=${a}`, `mac-b=${b}`])
    expect(result.out).toMatch(/^match /m)
    const shas = [...result.out.matchAll(/ sha256 ([0-9a-f]{64}) /g)].map((m) => m[1])
    expect(shas).toHaveLength(2)
    expect(shas[0]).toBe(shas[1])
    expect(result.status).toBe(0)
  })

  it('reads a peer list through `ssh <host> cat` and prints no term from it', () => {
    const local = list('local.txt', `${TERMS_A.join('\n')}\n`)
    const peer = list('peer.txt', `${[...TERMS_A, 'echo-term'].join('\n')}\n`)
    // The fake ssh prints the peer file only when called as `ssh <host> cat <path>`, so a wrong call fails the run.
    const fake = join(dir, 'ssh')
    writeFileSync(fake, `#!/bin/sh\nif [ "$1" = "-o" ] && [ "$3" = "peer-mac" ] && [ "$4" = "cat" ]; then exec /bin/cat '${peer}'; fi\necho "bad call: $*" >&2\nexit 9\n`)
    chmodSync(fake, 0o755)
    const result = compare([`mac-a=${local}`, 'mac-b=ssh:peer-mac'])
    expect(result.out).toMatch(/^mac-b sha256 [0-9a-f]{64} terms 4$/m)
    expect(result.out).not.toContain('echo-term')
    expect(result.status).toBe(1)
  })

  it('exits 2 and names the list when a file cannot be read', () => {
    const a = list('a.txt', 'alpha-term\n')
    const result = compare([`mac-a=${a}`, `mac-b=${join(dir, 'missing.txt')}`])
    expect(result.status).toBe(2)
    expect(result.out).toContain('mac-b')
  })

  it('exits 2 on a usage error', () => {
    expect(compare(['only-one']).status).toBe(2)
  })
})
