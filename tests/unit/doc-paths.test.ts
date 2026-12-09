// docketship#1427, #2886: README.md, reqts/*.md and docs/architecture/**/*.md name repo files in backticks. A path that no longer exists sends an agent searching for a file that is gone,
// so each one must pass `test -e`, and each reqts file must say in a `Status:` line whether the code it describes is live.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../../', import.meta.url))
const rootDirs = ['src', 'tests', 'docs', 'reqts', 'scripts', 'hooks', 'relay', 'tools', 'verify', 'commands', 'launchd']
const tokenFor = (dirs: string[]) => new RegExp(`^(?:${dirs.join('|')})/[A-Za-z0-9_./@-]+$`)
const pathToken = tokenFor(rootDirs)
// reqts/*.md cite packages/ files of T3 Code, so only docs/architecture is checked against packages/.
const architecturePathToken = tokenFor([...rootDirs, 'packages'])
const statusLine = /^Status: (live|draft|superseded|retired)\b/m

const reqtsDocs = readdirSync(join(root, 'reqts')).filter((name) => name.endsWith('.md')).map((name) => `reqts/${name}`)
const architectureDocs = readdirSync(join(root, 'docs/architecture'), { recursive: true })
  .map(String)
  .filter((name) => name.endsWith('.md'))
  .map((name) => `docs/architecture/${name}`)
const docs = ['README.md', 'docs/contributing/maintainer-runbook.md', ...reqtsDocs, ...architectureDocs]

/**
 * Every backtick token in `text` that names a repo-rooted path, with a trailing `:42` or `:42-50` line reference removed.
 * A line that says "(deleted in" names a path on purpose (a pointer to the commit that holds it), so that line is skipped.
 */
function backtickPaths(text: string, token: RegExp = pathToken): string[] {
  const found = new Set<string>()
  for (const line of text.split('\n')) {
    if (line.includes('(deleted in')) continue
    for (const [, candidate] of line.matchAll(/`([^`\s]+)`/g)) {
      const path = candidate!.replace(/:\d+(?:-\d+)?$/, '')
      if (token.test(path)) found.add(path)
    }
  }
  return [...found]
}

describe('backticked repo paths in README.md, reqts/*.md and docs/architecture/**/*.md (#1427, #2886)', () => {
  it('each one exists', () => {
    const publicOnly = !existsSync(join(root, 'docs/analysis'))
    const isPrivateHistoryPath = (p: string): boolean => publicOnly && (/^(?:docs\/(?:analysis|plans|goals)\/|reqts\/)/.test(p) || p === 'docs/architecture/openapi/hub.yaml')
    const missing = docs.flatMap((doc) =>
      backtickPaths(readFileSync(join(root, doc), 'utf8'), doc.startsWith('docs/architecture/') ? architecturePathToken : pathToken)
        .filter((path) => !isPrivateHistoryPath(path) && !existsSync(join(root, path.replace(/\/$/, ''))))
        .map((path) => `${doc}: ${path}`),
    )
    expect(missing).toEqual([])
  })

  it('finds a path with a line suffix and skips a URL route', () => {
    expect(backtickPaths('`src/a.ts:42` and `/api/rows` and `src/b.ts:1-9` and `<owner>/x`')).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('skips a line that names a path with "(deleted in"', () => {
    expect(backtickPaths('`src/gone.ts` (deleted in #2368)\n`src/kept.ts`')).toEqual(['src/kept.ts'])
  })

  it('checks packages/ paths in docs/architecture only', () => {
    expect(backtickPaths('`packages/hub/src/app.ts`', architecturePathToken)).toEqual(['packages/hub/src/app.ts'])
    expect(backtickPaths('`packages/hub/src/app.ts`')).toEqual([])
  })

  it('reads docs/architecture, including its modules folder', () => {
    expect(architectureDocs).toContain('docs/architecture/README.md')
    expect(architectureDocs).toContain('docs/architecture/modules/hub.md')
  })
})

/**
 * Every backtick token in `text` of the form `path:42`, `path:42-50` or `path:5,12` whose largest line number is past the last line of the file it names.
 * `lineCount` returns undefined for a path that is not a file, which other tests report.
 */
function citationsPastEnd(text: string, lineCount: (path: string) => number | undefined, token: RegExp = architecturePathToken): string[] {
  const found = new Set<string>()
  for (const line of text.split('\n')) {
    if (line.includes('(deleted in')) continue
    for (const [, path, lines] of line.matchAll(/`([^`\s:]+):(\d+(?:[-,]\d+)*)`/g)) {
      if (!token.test(path!)) continue
      const count = lineCount(path!)
      const last = Math.max(...lines!.split(/[-,]/).map(Number))
      if (count !== undefined && last > count) found.add(`${path}:${lines} (file has ${count} lines)`)
    }
  }
  return [...found]
}

const fileLineCount = (path: string): number | undefined => {
  try {
    const text = readFileSync(join(root, path), 'utf8')
    return text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length
  } catch {
    return undefined
  }
}

describe('path:line citations in docs/architecture/**/*.md (#2930)', () => {
  it('none points past the end of the cited file', () => {
    const past = architectureDocs.flatMap((doc) => citationsPastEnd(readFileSync(join(root, doc), 'utf8'), fileLineCount).map((cite) => `${doc}: ${cite}`))
    expect(past).toEqual([])
  })

  it('flags a single line, a range and a list that run past the end, and keeps one that fits', () => {
    const count = (path: string) => (path === 'src/a.ts' ? 10 : undefined)
    expect(citationsPastEnd('`src/a.ts:10` `src/a.ts:3-10` `src/a.ts:2,10`', count)).toEqual([])
    expect(citationsPastEnd('`src/a.ts:11`', count)).toEqual(['src/a.ts:11 (file has 10 lines)'])
    expect(citationsPastEnd('`src/a.ts:8-12`', count)).toEqual(['src/a.ts:8-12 (file has 10 lines)'])
    expect(citationsPastEnd('`src/a.ts:2,12`', count)).toEqual(['src/a.ts:2,12 (file has 10 lines)'])
  })

  it('skips a missing file and a line that says "(deleted in"', () => {
    expect(citationsPastEnd('`src/gone.ts:5`', () => undefined)).toEqual([])
    expect(citationsPastEnd('`src/a.ts:99` (deleted in #1)', () => 10)).toEqual([])
  })

  it('counts a file with a trailing newline by its last line', () => {
    expect(fileLineCount('tests/unit/doc-paths.test.ts')).toBe(readFileSync(join(root, 'tests/unit/doc-paths.test.ts'), 'utf8').trimEnd().split('\n').length)
  })
})

const SYMBOL_WINDOW = 3
const SYMBOL_GAP = 12
const fileExtensions = new Set(['ts', 'tsx', 'js', 'mjs', 'json', 'md', 'yaml', 'yml', 'sh'])
const jsLiterals = new Set(['null', 'undefined', 'true', 'false', 'typeof'])

/**
 * Every `symbol` in backticks that sits at most 12 characters (no table pipe) from a `path:42` or `path:42-50` citation, on either side,
 * where the symbol does not appear on lines 42 - 3 to 50 + 3 of the file that citation names. A symbol between two citations passes when either holds it.
 * A dotted name is checked by its last part and a trailing `()` is dropped. A period or semicolon between the symbol and the citation ends the sentence or clause, so the two are not paired.
 * A bare `:N` or `:N-M` span counts as a citation of the file the nearest `path:line` span before it on the same line names (#3004).
 * `readLines` returns undefined for a path that is not a file, which other tests report.
 */
function citationsOffSymbol(text: string, readLines: (path: string) => string[] | undefined, token: RegExp = architecturePathToken): string[] {
  const found = new Set<string>()
  for (const line of text.split('\n')) {
    if (line.includes('(deleted in')) continue
    const spans = [...line.matchAll(/`([^`]+)`/g)].map((match) => ({ body: match[1]!, start: match.index!, end: match.index! + match[0].length }))
    const adjacent = (before: (typeof spans)[number], after: (typeof spans)[number]) => after.start - before.end <= SYMBOL_GAP && !/[|.;]/.test(line.slice(before.end, after.start))
    // A bare `:N` or `:N-M` span names a line of the file the nearest `path:line`, `path:N-M` or `path:N,M` span before it on this line cites (#3004).
    let lastPath: string | undefined
    const cited = spans.map((span) => {
      const full = /^([^\s:]+):(\d+)(?:-(\d+))?$/.exec(span.body)
      lastPath = /^([^\s:]+):\d+(?:[-,]\d+)*$/.exec(span.body)?.[1] ?? lastPath
      const bare = /^:(\d+)(?:-(\d+))?$/.exec(span.body)
      const match = full ?? bare
      const path = full ? full[1] : lastPath
      return match && path ? { path, first: Number(match[full ? 2 : 1]), last: Number(match[full ? 3 : 2] ?? match[full ? 2 : 1]), range: full ? match[0] : `${match[0]} in ${path}` } : undefined
    })
    spans.forEach((span, index) => {
      const dotted = /^([A-Za-z_$][\w$]*(?:\.[\w$]+)*)(?:\(\))?$/.exec(span.body)?.[1]
      const symbol = dotted?.split('.').pop()
      if (symbol === undefined || fileExtensions.has(symbol) || jsLiterals.has(symbol)) return
      const before = spans[index - 1]
      const after = spans[index + 1]
      const cites = [before !== undefined && adjacent(before, span) ? cited[index - 1] : undefined, after !== undefined && adjacent(span, after) ? cited[index + 1] : undefined].flatMap((cite) => {
        const fileText = cite && token.test(cite.path) ? readLines(cite.path) : undefined
        return cite && fileText ? [{ ...cite, fileText }] : []
      })
      const word = new RegExp(`(?<![\\w$])${symbol.replace(/\$/g, '\\$')}(?![\\w$])`)
      const holds = (cite: (typeof cites)[number]) => cite.fileText.slice(Math.max(1, cite.first - SYMBOL_WINDOW) - 1, cite.last + SYMBOL_WINDOW).some((fileLine) => word.test(fileLine))
      if (cites.length > 0 && !cites.some(holds)) for (const cite of cites) found.add(`\`${symbol}\` at ${cite.range} (no \`${symbol}\` within ${SYMBOL_WINDOW} lines)`)
    })
  }
  return [...found]
}

describe('path:line citations that name a symbol in docs/architecture/**/*.md (#2968)', () => {
  const lines = (path: string) => (path === 'src/a.ts' ? ['', 'export function main() {', '', '', '', '', '', '', 'export const other = 1'] : undefined)

  // The live scan of docs/architecture (a symbol within 3 lines of each cited path:line) is retired: that folder is a frozen 2026-11-04 snapshot, so any later edit to a cited source file shifted lines and failed it with no doc left to fix.
  // The helper stays tested below; the path-existence and past-the-end checks above still run on the snapshot.

  it('keeps a citation whose symbol is on the cited line or within 3 lines of it', () => {
    expect(citationsOffSymbol('`main` `src/a.ts:2` and `main` (`src/a.ts:5`) and `main` at `src/a.ts:3-4`', lines)).toEqual([])
  })

  it('flags a citation whose symbol is 4 lines away', () => {
    expect(citationsOffSymbol('`main` `src/a.ts:6`', lines)).toEqual(['`main` at src/a.ts:6 (no `main` within 3 lines)'])
  })

  it('flags a symbol that is not in the file at all', () => {
    expect(citationsOffSymbol('`gone()` lives in `src/a.ts:2`', lines)).toEqual(['`gone` at src/a.ts:2 (no `gone` within 3 lines)'])
  })

  it('matches a whole word and the last part of a dotted name', () => {
    expect(citationsOffSymbol('`mai` `src/a.ts:2`', lines)).toEqual(['`mai` at src/a.ts:2 (no `mai` within 3 lines)'])
    expect(citationsOffSymbol('`ns.main` `src/a.ts:2`', lines)).toEqual([])
  })

  it('checks a range from 3 lines before its first line to 3 lines after its last', () => {
    expect(citationsOffSymbol('`other` `src/a.ts:6-8`', lines)).toEqual([])
    expect(citationsOffSymbol('`main` `src/a.ts:6-8`', lines)).toEqual(['`main` at src/a.ts:6-8 (no `main` within 3 lines)'])
  })

  it('checks a symbol that follows its citation, and passes a symbol between two citations when either one holds it', () => {
    expect(citationsOffSymbol('`src/a.ts:2` (`main`)', lines)).toEqual([])
    expect(citationsOffSymbol('`src/a.ts:9` (`main`)', lines)).toEqual(['`main` at src/a.ts:9 (no `main` within 3 lines)'])
    expect(citationsOffSymbol('`src/a.ts:2` (`main`), `src/a.ts:9`', lines)).toEqual([])
    expect(citationsOffSymbol('`src/a.ts:9` (`gone`), `src/a.ts:8`', lines)).toEqual(['`gone` at src/a.ts:9 (no `gone` within 3 lines)', '`gone` at src/a.ts:8 (no `gone` within 3 lines)'])
  })

  // docketship#3004: a bare `:N` after a full `path:line` cite on the same line names a line of that same file.
  it('checks a symbol next to a bare :N against the file of the full cite earlier on the same line', () => {
    const row = '`other` at `src/a.ts:9`, then a longer sentence, '
    expect(citationsOffSymbol(`${row}\`main\` at \`:2\``, lines)).toEqual([])
    expect(citationsOffSymbol(`${row}\`main\` at \`:7\``, lines)).toEqual(['`main` at :7 in src/a.ts (no `main` within 3 lines)'])
    expect(citationsOffSymbol(`${row}\`main\` (\`:6-8\`)`, lines)).toEqual(['`main` at :6-8 in src/a.ts (no `main` within 3 lines)'])
    expect(citationsOffSymbol(`${row}\`main\` \`:2\` and \`gone\` \`:2\``, lines)).toEqual(['`gone` at :2 in src/a.ts (no `gone` within 3 lines)'])
  })

  it('uses the nearest full cite before the bare :N, and skips a bare :N with no full cite before it on its line', () => {
    expect(citationsOffSymbol('`src/b.ts:1` and `src/a.ts:9` with a long gap, `main` `:2`', lines)).toEqual([])
    expect(citationsOffSymbol('`main` `:7`', lines)).toEqual([])
    expect(citationsOffSymbol('`src/a.ts:9`\n`main` `:7`', lines)).toEqual([])
  })

  it('resolves a bare :N to a short-name or comma-list cite before it, which is not checked, and does not pair a symbol across a sentence or clause end', () => {
    expect(citationsOffSymbol('`src/a.ts:9` then `notes.md:3,4`, `main` `:7`', lines)).toEqual([])
    expect(citationsOffSymbol('`notes.md:1` and `src/a.ts:2,9`, `main` `:7`', lines)).toEqual(['`main` at :7 in src/a.ts (no `main` within 3 lines)'])
    expect(citationsOffSymbol('`other` at `src/a.ts:9`, then a few more words, `main` at `:7`. `gone` and more', lines)).toEqual(['`main` at :7 in src/a.ts (no `main` within 3 lines)'])
    expect(citationsOffSymbol('`src/a.ts:9` (`other`); `main` and `gone` `:7`', lines)).toEqual(['`gone` at :7 in src/a.ts (no `gone` within 3 lines)'])
  })

  it('skips a file name, a symbol with a table pipe or a long gap before the citation, a missing file and a "(deleted in" line', () => {
    expect(citationsOffSymbol('`cli.ts` `src/a.ts:9` and `null` `src/a.ts:9`', lines)).toEqual([])
    expect(citationsOffSymbol('`gone` | `src/a.ts:9`', lines)).toEqual([])
    expect(citationsOffSymbol('`gone` and then some more words `src/a.ts:9`', lines)).toEqual([])
    expect(citationsOffSymbol('`gone` `src/missing.ts:9`', lines)).toEqual([])
    expect(citationsOffSymbol('`gone` `src/a.ts:9` (deleted in #1)', lines)).toEqual([])
  })
})

/**
 * Every `name.ts:N` citation in the parenthesis that follows a `call()` helper, where `src/page/name.ts` has no `call` definition (#2985).
 * `readSource` returns undefined for a file that does not exist, which other tests report.
 */
function callHelperClaimsWithoutDefinition(text: string, readSource: (path: string) => string | undefined): string[] {
  const found = new Set<string>()
  for (const line of text.split('\n')) {
    if (!line.includes('`call()`') || line.includes('(deleted in')) continue
    const list = /`call\(\)` helper[^(.]*\(([^)]*)\)/.exec(line)?.[1] ?? ''
    for (const [, file] of list.matchAll(/`([\w-]+\.tsx?):\d+(?:-\d+)?`/g)) {
      const source = readSource(`src/page/${file}`)
      if (source !== undefined && !/(?:function|const)\s+call\b/.test(source)) found.add(`\`call()\` is cited at ${file}, which defines no call`)
    }
  }
  return [...found]
}

describe('`call()` helper citations in docs/architecture/**/*.md (#2985)', () => {
  const source = (path: string) => (path === 'src/page/a.ts' ? 'async function call() {}' : path === 'src/page/b.ts' ? 'const current = () => 1' : undefined)

  it('none cites a file that has no call definition', () => {
    const bad = architectureDocs.flatMap((doc) => callHelperClaimsWithoutDefinition(readFileSync(join(root, doc), 'utf8'), (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : undefined)).map((claim) => `${doc}: ${claim}`))
    expect(bad).toEqual([])
  })

  it('flags a file without a call definition and keeps one with it', () => {
    expect(callHelperClaimsWithoutDefinition('The `call()` helper exists 2 times (`a.ts:1`, `b.ts:5`)', source)).toEqual(['`call()` is cited at b.ts, which defines no call'])
  })

  it('skips a list that does not follow a call() helper, a missing file and a "(deleted in" line', () => {
    expect(callHelperClaimsWithoutDefinition('The `call()` helper is gone; see `b.ts:5` (`a.ts:1`)', source)).toEqual([])
    expect(callHelperClaimsWithoutDefinition('The `call()` helper exists (`gone.ts:5`)', source)).toEqual([])
    expect(callHelperClaimsWithoutDefinition('The `call()` helper exists (`b.ts:5`) (deleted in #1)', source)).toEqual([])
  })
})

describe('docs/architecture/modules/cli.md subcommand table (#2930)', () => {
  it('has one row for every `name:` in src/cli/commands.ts', () => {
    const handlers = [...readFileSync(join(root, 'src/cli/commands.ts'), 'utf8').matchAll(/^\s+name: '([a-z0-9-]+)'/gm)].map((match) => match[1]!)
    const rows = [...readFileSync(join(root, 'docs/architecture/modules/cli.md'), 'utf8').matchAll(/^\| `([a-z0-9-]+)` \| \d+ \|/gm)].map((match) => match[1]!)
    expect(handlers.length).toBeGreaterThan(30)
    expect(handlers.filter((name) => !rows.includes(name))).toEqual([])
    expect(rows.filter((name) => !handlers.includes(name))).toEqual([])
  })
})

describe('reqts/*.md Status line (#1427)', () => {
  it('each file carries a Status: line in its first ten lines', () => {
    const without = docs
      .filter((doc) => doc.startsWith('reqts/'))
      .filter((doc) => !statusLine.test(readFileSync(join(root, doc), 'utf8').split('\n').slice(0, 10).join('\n')))
    expect(without).toEqual([])
  })
})

describe('generated and binary files (#1427)', () => {
  it('git tracks no file under docs/tmp, docs/pr-assets or docs/screenshots', () => {
    const tracked = execFileSync('/usr/bin/git', ['ls-files', 'docs/tmp', 'docs/pr-assets', 'docs/screenshots'], { cwd: root, encoding: 'utf8' })
    expect(tracked.trim()).toBe('')
  })

  it('git ignores the per-file coverage data and report', () => {
    for (const file of ['docs/analysis/2026-10-29-test-file-coverage.data.json', 'docs/analysis/2026-10-29-test-file-coverage.md']) {
      expect(() => execFileSync('/usr/bin/git', ['check-ignore', '-q', '--no-index', file], { cwd: root })).not.toThrow()
    }
  })
})
