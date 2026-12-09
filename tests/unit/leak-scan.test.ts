import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../helpers/tmp.js'

// #3288: scripts/leak-scan.ts reads every text file under a directory and fails when one names a private host, person, path or credential.
// Fixture strings are joined from parts, so this file is itself clean when a later scan runs over tests/.
const script = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'leak-scan.ts')

const SHAPES: Record<string, string> = {
  'sentry-dsn': 'https://' + 'abcdef0123456789abcdef0123456789' + '@o123456.ingest.sentry.io/1234567',
  'github-token': 'gh' + 'p_' + 'a'.repeat(36),
  'github-pat': 'github' + '_pat_' + 'A1b2C3d4E5f6G7h8I9j0K1',
  'anthropic-key': 'sk' + '-ant-' + 'api03-' + 'x'.repeat(30),
  'openrouter-key': 'sk' + '-or-' + 'v1-' + 'y'.repeat(30),
  'aws-key': 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP',
  'slack-token': 'xo' + 'xb-' + '1234567890-abcdefghij',
  'private-key': '-----BEGIN ' + 'RSA PRIVATE KEY-----',
  'redis-credentials': 'redis' + '://' + 'default:hunter2' + '@cache.example.com:6379',
  'tailnet-host': 'box.tail' + 'a1b2c3.ts' + '.net',
  'tailnet-ip': '100.' + '100.20.30',
  'private-ip': '192.' + '168.1.20',
  'user-path': '/Us' + 'ers/someone/Sites/app',
  'email': 'someone' + '@' + 'corp.test',
}

function writeTree(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
}

function scan(args: string[], env: Record<string, string> = {}) {
  const run = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, ...env } })
  return { code: run.status, out: run.stdout, err: run.stderr, lines: run.stdout.split('\n').filter(Boolean) }
}

/** A PATH with no gitleaks on it, so the test does not depend on the machine's install. */
const noGitleaks = { PATH: dirname(process.execPath) }

describe('leak-scan generic and secret shapes', () => {
  it('reports one finding per rule with its path and line, and exits 1', () => {
    const dir = tmpDir()
    const files: Record<string, string> = {}
    for (const [id, text] of Object.entries(SHAPES)) files[`src/${id}.txt`] = `line one\n${text}\n`
    writeTree(dir, files)
    const run = scan([dir], noGitleaks)
    expect(run.code).toBe(1)
    for (const id of Object.keys(SHAPES)) {
      const rule = id === 'github-pat' ? 'github-token' : id
      expect(run.lines, id).toContain(`src/${id}.txt:2 ${rule}`)
    }
    expect(run.lines.at(-1)).toBe(`${Object.keys(SHAPES).length} findings`)
  })

  it('exits 0 and prints "0 findings" for a clean tree, and skips example.com, example.org and the GitHub noreply address', () => {
    const dir = tmpDir()
    writeTree(dir, {
      'a.md': 'mail me at dev@example.com or dev@example.org or 123+dev@users.noreply.github.com\n',
      'b.ts': 'const ip = "8.8.8.8" // a public address\n',
    })
    const run = scan([dir], noGitleaks)
    expect(run.code).toBe(0)
    expect(run.lines.at(-1)).toBe('0 findings')
  })

  it('does not read binary files or the .git and node_modules directories', () => {
    const dir = tmpDir()
    writeTree(dir, {
      '.git/config': SHAPES['email']!,
      'node_modules/pkg/index.js': SHAPES['email']!,
      'icon.png': 'PNG\0' + SHAPES['email'],
    })
    expect(scan([dir], noGitleaks).lines.at(-1)).toBe('0 findings')
  })

  it('prints a count per rule before the total', () => {
    const dir = tmpDir()
    writeTree(dir, { 'a.txt': `${SHAPES['email']}\n${SHAPES['email']}\n`, 'b.txt': `${SHAPES['tailnet-ip']}\n` })
    const run = scan([dir], noGitleaks)
    expect(run.lines).toContain('count email 2')
    expect(run.lines).toContain('count tailnet-ip 1')
    expect(run.lines.at(-1)).toBe('3 findings')
  })
})

describe('leak-scan denylist', () => {
  it('prints `denylist` for a hit and no line number or pattern text anywhere in the output', () => {
    const dir = tmpDir()
    const lists = tmpDir()
    const secret = 'Beta-Studio-Mac'
    writeFileSync(join(lists, 'deny.txt'), `# private names\n\nother-name\n${secret}\n`)
    writeTree(dir, { 'notes.md': `ssh into ${secret.toLowerCase()} first\n` })
    const run = scan([dir, '--denylist', join(lists, 'deny.txt')], noGitleaks)
    expect(run.code).toBe(1)
    expect(run.lines).toContain('notes.md:1 denylist')
    expect(run.out).not.toMatch(/denylist:/)
    expect((run.out + run.err).toLowerCase()).not.toContain(secret.toLowerCase())
    expect((run.out + run.err).toLowerCase()).not.toContain('other-name')
  })

  it('exits 2 with a message when the denylist file is missing', () => {
    const dir = tmpDir()
    const run = scan([dir, '--denylist', join(dir, 'absent.txt')], noGitleaks)
    expect(run.code).toBe(2)
    expect(run.err).toContain('denylist')
  })
})

describe('leak-scan .leak-allow', () => {
  it('removes exactly the finding its path and rule id name', () => {
    const dir = tmpDir()
    writeTree(dir, {
      'a.txt': `${SHAPES['email']}\n${SHAPES['tailnet-ip']}\n`,
      'b.txt': `${SHAPES['email']}\n`,
      '.leak-allow': '# accepted matches\na.txt email the fixture needs one address\n',
    })
    const run = scan([dir], noGitleaks)
    expect(run.lines).not.toContain('a.txt:1 email')
    expect(run.lines).toContain('a.txt:2 tailnet-ip')
    expect(run.lines).toContain('b.txt:1 email')
    expect(run.lines.at(-1)).toBe('2 findings')
  })

  it('accepts a denylist hit by its `denylist` id', () => {
    const dir = tmpDir()
    const lists = tmpDir()
    writeFileSync(join(lists, 'deny.txt'), 'private-box\n')
    writeTree(dir, { 'a.txt': 'private-box\n', '.leak-allow': 'a.txt denylist the docs name the box on purpose\n' })
    const run = scan([dir, '--denylist', join(lists, 'deny.txt')], noGitleaks)
    expect(run.code).toBe(0)
    expect(run.lines.at(-1)).toBe('0 findings')
  })

  it('reports the same findings when the owner name sits on denylist line 1 or on line 3 (#3544)', () => {
    const lists = tmpDir()
    writeFileSync(join(lists, 'first.txt'), 'owner-name\nother-a\nother-b\n')
    writeFileSync(join(lists, 'third.txt'), 'other-a\nother-b\nowner-name\n')
    const tree = { 'a.txt': 'owner-name\n', 'b.txt': 'owner-name and other-a\n', '.leak-allow': 'a.txt denylist the docs name the owner on purpose\n' }
    const reports = ['first.txt', 'third.txt'].map((name) => {
      const dir = tmpDir()
      writeTree(dir, tree)
      return scan([dir, '--denylist', join(lists, name)], noGitleaks)
    })
    expect(reports[0]!.lines).toEqual(reports[1]!.lines)
    expect(reports[0]!.lines).toContain('b.txt:1 denylist')
    expect(reports[0]!.lines).not.toContain('a.txt:1 denylist')
    expect(reports[0]!.lines.filter((l) => l.startsWith('b.txt:1 '))).toHaveLength(1)
  })

  it('no longer accepts a legacy `denylist:<line>` allow entry', () => {
    const dir = tmpDir()
    const lists = tmpDir()
    writeFileSync(join(lists, 'deny.txt'), 'private-box\n')
    writeTree(dir, { 'a.txt': 'private-box\n', '.leak-allow': 'a.txt denylist:1 the old key\n' })
    const run = scan([dir, '--denylist', join(lists, 'deny.txt')], noGitleaks)
    expect(run.code).toBe(1)
  })

  it('reads a .leak-allow in a subdirectory with paths relative to that directory, and scans no .leak-allow file (#3310)', () => {
    const dir = tmpDir()
    writeTree(dir, {
      'sub/a.txt': `${SHAPES['email']}\n`,
      'sub/b.txt': `${SHAPES['email']}\n`,
      'other/a.txt': `${SHAPES['email']}\n`,
      'sub/.leak-allow': `a.txt email lists ${SHAPES['email']} on purpose\n`,
    })
    const run = scan([dir], noGitleaks)
    expect(run.lines).not.toContain('sub/a.txt:1 email')
    expect(run.lines).toContain('sub/b.txt:1 email')
    expect(run.lines).toContain('other/a.txt:1 email')
    expect(run.lines.at(-1)).toBe('2 findings')
  })

  it('exits 2 on an entry with no reason', () => {
    const dir = tmpDir()
    writeTree(dir, { 'a.txt': 'x\n', '.leak-allow': 'a.txt email\n' })
    expect(scan([dir], noGitleaks).code).toBe(2)
  })
})

describe('leak-scan issue references', () => {
  it('counts #1234 and docketship#1234 as info and reports no finding', () => {
    const dir = tmpDir()
    writeTree(dir, { 'a.ts': '// #1234: why this exists\n// see docketship#5678 and #9\nconst x = 1\n' })
    const run = scan([dir], noGitleaks)
    expect(run.code).toBe(0)
    expect(run.lines).toContain('info issue-references 3')
    expect(run.lines.at(-1)).toBe('0 findings')
  })
})

describe('leak-scan gitleaks', () => {
  it('adds the findings of a gitleaks on PATH as gitleaks:<RuleID>', () => {
    const dir = tmpDir()
    const bin = tmpDir()
    writeTree(dir, { 'cfg/app.env': 'KEY=value\n' })
    // A stand-in that writes a gitleaks JSON report to the --report-path it is given.
    const report = JSON.stringify([{ RuleID: 'generic-api-key', File: join(dir, 'cfg/app.env'), StartLine: 1, Secret: 'do-not-print-me' }])
    writeFileSync(join(bin, 'gitleaks'), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "--report-path" ] && out="$2"; shift; done\nprintf '%s' '${report}' > "$out"\nexit 0\n`)
    chmodSync(join(bin, 'gitleaks'), 0o755)
    const run = scan([dir], { PATH: `${bin}:${dirname(process.execPath)}` })
    expect(run.code).toBe(1)
    expect(run.lines).toContain('cfg/app.env:1 gitleaks:generic-api-key')
    expect(run.out).not.toContain('do-not-print-me')
  })
})
