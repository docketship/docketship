import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { doneCheckMain } from '../../src/done-check/done-check.js'
import { tmpDir } from '../helpers/tmp.js'

// #1841: `docketship done-check --lint <body-file>` reads a story body from disk, runs no command, and exits 1 on a finding.

let dir: string
let out: string[]
beforeEach(() => {
  dir = tmpDir('done-check-lint-cli-')
  out = []
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => (out.push(String(chunk)), true))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function bodyFile(...bullets: string[]): string {
  const file = path.join(dir, 'body.md')
  fs.writeFileSync(file, `## Done when\n\n${bullets.map((b) => `- ${b}`).join('\n')}\n`)
  return file
}

/** #4503: a repo that declares `typescript` (bin `tsc`) and pins Node through `devEngines`; `installed` writes the dependency's manifest under node_modules. */
function pnpmRepo({ installed }: { installed: boolean }): void {
  const write = (file: string, json: unknown): void => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), JSON.stringify(json))
  }
  write('package.json', { devDependencies: { typescript: '7.0.2' }, devEngines: { runtime: { name: 'node', version: '24.x' } } })
  if (installed) write('node_modules/typescript/package.json', { name: 'typescript', bin: { tsc: './bin/tsc' } })
  const from = process.cwd()
  process.chdir(dir)
  onTestFinished(() => process.chdir(from))
}

describe('docketship done-check --lint: tailnet (#4814)', () => {
  it('names tailscale down and exits 1', async () => {
    expect(await doneCheckMain(['--lint', bodyFile('`cmd:` `tailscale down`')])).toBe(1)
    const text = out.join('')
    expect(text).toContain('tailnet-cut')
    expect(text).toContain('takes the machine off the tailnet (tailscale down)')
  })
})

describe('docketship done-check --lint: pnpm exec (#4503)', () => {
  it('names the program of a `pnpm exec` that no declared dependency ships as a bin, and exits 1', async () => {
    pnpmRepo({ installed: true })
    expect(await doneCheckMain(['--lint', bodyFile('`cmd:` `pnpm exec tsx src/cli.ts policy o/r`')])).toBe(1)
    const text = out.join('')
    expect(text).toContain('undeclared-program')
    expect(text).toContain('`tsx`')
    expect(text).toContain('1 finding')
  })

  it('passes a declared bin and the runtime devEngines names', async () => {
    pnpmRepo({ installed: true })
    expect(await doneCheckMain(['--lint', bodyFile('`cmd:` `pnpm exec tsc --noEmit`', '`cmd:` `pnpm exec node -v`')])).toBe(0)
  })

  it('reports no finding and says the names went unchecked when the dependencies are not installed', async () => {
    pnpmRepo({ installed: false })
    const err: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => (err.push(String(chunk)), true))
    expect(await doneCheckMain(['--lint', bodyFile('`cmd:` `pnpm exec tsx src/cli.ts`')])).toBe(0)
    expect(err.join('')).toContain('pnpm install')
  })
})

/** #4738: a repo whose script reaches `zod` two files down, the shape of the #4633 item on PR #4730: a dynamic `.js` import of a `.ts` file. */
function scriptRepo(): void {
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  write('scripts/diff.ts', "import { execFileSync } from 'node:child_process'\nimport fs from 'fs'\n\nexport async function main() {\n  const { items } = await import('../src/items.js')\n  return [execFileSync, fs, items]\n}\n")
  write('src/items.ts', "import type { Item } from 'type-only-package'\nimport {\n  owner,\n} from './owner.js'\nexport const items = (): Item[] => [owner]\n")
  write('src/owner.ts', "/**\n * Usage:\nimport { x } from 'comment-package'\n */\nimport { z } from 'zod'\nimport './items.js'\nexport const owner = z.string()\n")
  write('scripts/plain.mjs', "import { readFileSync } from 'node:fs'\nimport { helper } from './helper.mjs'\n// await import('comment-package')\nconsole.log(readFileSync, helper)\n")
  write('scripts/helper.mjs', "export const helper = 1\n")
  const from = process.cwd()
  process.chdir(dir)
  onTestFinished(() => process.chdir(from))
}

describe('docketship done-check --lint: a repo script with no pnpm install (#4738)', () => {
  const run = 'node --experimental-strip-types --no-warnings scripts/diff.ts o/r'

  it('names pnpm install, the script and the package, and exits 1', async () => {
    scriptRepo()
    expect(await doneCheckMain(['--lint', bodyFile(`\`cmd:\` \`${run}\` prints \`changed: 1\``)])).toBe(1)
    const text = out.join('')
    expect(text).toContain('uninstalled-import')
    expect(text).toContain('pnpm install')
    expect(text).toContain('`scripts/diff.ts`')
    expect(text).toContain('`zod`')
    expect(text).toContain('src/owner.ts')
    expect(text).toContain('1 finding\n')
  })

  it('passes the same item with pnpm install --frozen-lockfile ahead of the script, in the command or an earlier joined one', async () => {
    scriptRepo()
    const code = await doneCheckMain(['--lint', bodyFile(`\`cmd:\` \`pnpm install --frozen-lockfile && ${run}\``, `\`cmd:\` \`pnpm install --frozen-lockfile --ignore-scripts\` and \`${run}\``)])
    expect(out.join('')).toBe('0 findings\n')
    expect(code).toBe(0)
  })

  it('flags an install that comes after the script', async () => {
    scriptRepo()
    expect(await doneCheckMain(['--lint', bodyFile(`\`cmd:\` \`${run} && pnpm install --frozen-lockfile\``)])).toBe(1)
    expect(out.join('')).toContain('uninstalled-import')
  })

  it('passes a script that reaches only node builtins and repo files, an inline -e program, and a script this checkout lacks', async () => {
    scriptRepo()
    const code = await doneCheckMain(['--lint', bodyFile('`cmd:` `node scripts/plain.mjs`', '`cmd:` `node -e "process.exit(0)" scripts/diff.ts`', '`cmd:` `node scripts/added-by-the-pr.ts`')])
    expect(out.join('')).toBe('0 findings\n')
    expect(code).toBe(0)
  })
})

describe('docketship done-check --lint', () => {
  it('prints the item and the rule for each finding and exits 1', async () => {
    const code = await doneCheckMain(['--lint', bodyFile('`cmd:` no command here', '`cmd:` `node dist/cli.js --help`')])
    expect(code).toBe(1)
    const text = out.join('')
    expect(text).toContain('no-command')
    expect(text).toContain('unbuilt-dist')
    expect(text).toContain('node dist/cli.js --help')
  })

  it('names a prose span run as the command and exits 1 (#2037)', async () => {
    const code = await doneCheckMain(['--lint', bodyFile('`cmd:` the `Run the schema migration` step\'s median over 10 dev deploys is under 30 seconds')])
    expect(code).toBe(1)
    const text = out.join('')
    expect(text).toContain('unknown-command')
    expect(text).toContain('Run the schema migration')
    expect(text).toContain('1 finding')
  })

  it('exits 0 for a first-word path the body names as a file the PR adds, and 1 when no other line names it (#2118)', async () => {
    expect(await doneCheckMain(['--lint', bodyFile('`cmd:` `./scripts/not-in-checkout-yet.sh`', '`test:` `scripts/not-in-checkout-yet.sh` prints its usage')])).toBe(0)
    out.length = 0
    expect(await doneCheckMain(['--lint', bodyFile('`cmd:` `./scripts/not-in-checkout-yet.sh`')])).toBe(1)
    expect(out.join('')).toContain('unknown-command')
  })

  it('names a command word that is not a command and exits 1 (#4004)', async () => {
    // A macOS volume ignores case, so `GO` finds `go` on PATH there and not on a Linux runner; a stub `GO` on a temp PATH makes both agree.
    const bin = path.join(dir, 'bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'GO'), '#!/bin/sh\n', { mode: 0o755 })
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`)
    const code = await doneCheckMain(['--lint', bodyFile('`cmd:` `GO` ends it')])
    expect(code).toBe(1)
    expect(out.join('')).toContain('not-a-command')
  })

  it('quotes a plain cmd: bullet that done-check does not read, and exits 1 (#4265)', async () => {
    const code = await doneCheckMain(['--lint', bodyFile('cmd: production serves `/ko/`.')])
    expect(code).toBe(1)
    const text = out.join('')
    expect(text).toContain('unread-line')
    expect(text).toContain('- cmd: production serves `/ko/`.')
    expect(text).toContain('1 finding\n')
  })

  it('names a later program span that done-check will not run, and exits 1 (#4181)', async () => {
    const code = await doneCheckMain(['--lint', bodyFile('`cmd:` `pnpm exec vitest run --maxWorkers=2 tests/unit/a.test.ts` passes; on dev, `aws logs filter-log-events --log-group-name g` shows the line')])
    expect(code).toBe(1)
    const text = out.join('')
    expect(text).toContain('later-span-not-run')
    expect(text).toContain('aws logs filter-log-events --log-group-name g')
    expect(text).toContain('1 finding\n')
  })

  it('names each skipped span of an item, and not a span done-check runs or quotes output (#4181)', async () => {
    const code = await doneCheckMain(['--lint', bodyFile('`cmd:` `git status`, `git log -1` and `git diff --stat`; today `gh run list --limit 1` read `0 failed`, after `pulumi up` run `node dist/x.js`')])
    expect(code).toBe(1)
    const text = out.join('')
    expect(text).toContain('gh run list --limit 1')
    expect(text).toContain('the later span `pulumi up`')
    expect(text).toContain('the later span `node dist/x.js`')
    expect(text).not.toContain('the later span `git')
    expect(text).not.toContain('the later span `0 failed`')
    expect(text).toContain('3 findings')
  })

  it('quotes a cmd: line whose inner backtick leaves the command\'s quote open, and exits 1 (#4348)', async () => {
    const line = "`cmd:` `grep -c '^- \\*\\*O15\\*\\* `src/done-check/done-check.ts:43`' reqts/portable-loop.md` prints `1`, and that row ends in a proposal."
    const code = await doneCheckMain(['--lint', bodyFile(line)])
    expect(code).toBe(1)
    const text = out.join('')
    expect(text).toContain('open-quote')
    expect(text).toContain("the command's quote is left open")
    expect(text).toContain("grep -c '^- \\*\\*O15\\*\\* `src/done-check/done-check.ts:43`' reqts/portable-loop.md` prints `1`, and that row ends in a proposal.")
    expect(text).toContain('1 finding\n')
  })

  it('exits 0 for a command whose quotes close, one that spells a single quote with the close-escape-reopen idiom, and a joined command that closes its quote (#4348)', async () => {
    const code = await doneCheckMain(['--lint', bodyFile("`cmd:` `grep -c 'it'\\''s' reqts/a.md` and `grep -c \"a 'b' \\\"c\\\"\" reqts/a.md`", "`cmd:` `grep -c \"x\" reqts/a.md`")])
    expect(code).toBe(0)
  })

  it('names a joined command whose quote is left open (#4348)', async () => {
    const code = await doneCheckMain(['--lint', bodyFile("`cmd:` `grep -c x reqts/a.md` and `grep -c 'y reqts/a.md`")])
    expect(code).toBe(1)
    expect(out.join('')).toContain('open-quote')
  })

  // docketship#4774: the line one story wrote. rg exits 1 on no match and done-check expects 0, so the item always fails.
  const SEARCH = `rg -n "_get_l2l_validation|l2l_validation" services packages scripts -g '*.py'`

  it('names `exits 1` when the line says its rg prints no match and the span declares no exit code (#4774)', async () => {
    expect(await doneCheckMain(['--lint', bodyFile(`cmd: \`${SEARCH}\` prints no match.`)])).toBe(1)
    const text = out.join('')
    expect(text).toContain('no-match-exit')
    expect(text).toContain('finds no match, and a search')
    expect(text).toContain('end the span with `exits 1`')
    expect(text).toContain('1 finding\n')
  })

  it('passes the same line with `exits 1` inside the span (#4774)', async () => {
    expect(await doneCheckMain(['--lint', bodyFile(`cmd: \`${SEARCH} exits 1\` prints no match.`)])).toBe(0)
    expect(out.join('')).toContain('0 findings')
  })

  it('passes an rg or grep item that says nothing about an empty result (#4774)', async () => {
    expect(await doneCheckMain(['--lint', bodyFile('`cmd:` `rg -n "no-match-exit" src/done-check/done-check-lint.ts`', '`cmd:` `grep -c foo reqts/a.md` prints `2`.', '`cmd:` `git grep -n foo -- src` exits 0 and names the two callers.')])).toBe(0)
  })

  it.each([
    '`grep -rn foo src` prints nothing.',
    '`/usr/bin/grep -rn foo src` returns no lines on the PR head.',
    '`git grep -n foo -- src` finds no match (the helper has no caller).',
    '`rg foo src` at `<merge sha>` matches nothing, and the page still loads.',
    '`rg -n foo src` in `src/page` printed nothing (exit 1).',
    '`rg -n foo src` exits 1 and prints nothing.',
    '`rg foo src 2>/dev/null` should print nothing; known-bad: `rg foo README.md`',
    '`cd relay && rg foo src` has no hits.',
    '`ls src | grep foo` outputs nothing.',
    '`wc -l README.md` and `rg foo src` finds no matches.',
    '`rtk proxy rg -n foo src` prints nothing.',
    '`/usr/bin/grep -rn foo src` exits 1 with no output.',
    '`grep -rn foo .` over the tree (excluding node_modules) prints nothing, exit 1.',
    '`rg -c foo README.md` prints 0 matches.',
    '`rg -l foo src` prints no file.',
    '`grep -c foo README.md` prints `0`.',
    '`/usr/bin/grep -c foo README.md` prints 0 and exits 1.',
    '`cat README.md | grep -ci foo` on the PR head prints `0`, so no line names it.',
  ])('flags a search the line says comes back empty: %s (#4774)', async (item) => {
    expect(await doneCheckMain(['--lint', bodyFile(`\`cmd:\` ${item}`)])).toBe(1)
    expect(out.join('')).toContain('no-match-exit')
  })

  it.each([
    // The exit code is not the search's: negated, or another command ends the line.
    '`! rg foo src` prints nothing.',
    '`cd relay && ! grep -rn foo src` prints nothing.',
    '`rg foo src | wc -l` prints nothing.',
    '`rg foo src || true` prints nothing.',
    '`test -z "$(rg foo src)"` prints nothing.',
    "`bash -c 'rg foo src; true'` prints nothing.",
    // The line allows some output, so the search can exit 0.
    '`rg foo src` prints nothing outside the guard and its test.',
    '`grep -rn "timeout=60" tests` prints no line that wraps `test.sh`.',
    '`rg foo src` returns no matches except `src/a.ts`.',
    '`git grep -n foo -- src` returns nothing, or only the two callers.',
    '`rg -n foo src` prints no line for `Bar` (the other matches are casts).',
    '`grep loop-delay run.log` shows no line above 1000 ms.',
    '`rg -n -e foo src/templates` prints nothing about a `bar` template.',
    // `0` is no claim of an empty result without a count, and `10` or `0.5` is no zero.
    '`grep -n exitCode src/cli.ts` prints `0`.',
    '`grep -c foo README.md` prints `10`.',
    '`grep -c foo README.md` prints 0.5 or more.',
    '`grep -c foo README.md | tail -1` prints `0`.',
    // The empty result belongs to something else in the line.
    '`rg -c foo src/a.ts` prints `3`; the old name prints nothing.',
    '`! rg -n foo src && grep -n bar src/a.ts` exits 0 and prints the `a.ts:3` line (the first search finds nothing).',
    '`rg -n foo src` lists `src/a.ts` only; known-bad: `rg zzz src` prints nothing.',
    // -L lists the files without a match; grep builds differ on its exit code.
    '`grep -L foo reqts/a.md` prints nothing.',
  ])('does not flag: %s (#4774)', async (item) => {
    await doneCheckMain(['--lint', bodyFile(`\`cmd:\` ${item}`)])
    expect(out.join('')).not.toContain('no-match-exit')
  })

  it('exits 0 and says so when every item can run', async () => {
    const code = await doneCheckMain(['--lint', bodyFile('`cmd:` `pnpm exec vitest run --maxWorkers=2 tests/unit/a.test.ts`')])
    expect(code).toBe(0)
    expect(out.join('')).toContain('0 findings')
  })

  it('exits 2 with usage when the file is missing', async () => {
    const err: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => (err.push(String(chunk)), true))
    expect(await doneCheckMain(['--lint', path.join(dir, 'missing.md')])).toBe(2)
    expect(err.join('')).toContain('usage: docketship done-check --lint')
  })
})
