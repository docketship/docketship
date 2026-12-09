#!/usr/bin/env node
/**
 * scripts/per-file-coverage.ts
 *
 * #1037: measures which src/ lines each test file covers alone (v8 coverage, one vitest run per test file) and turns the raw
 * measurement into the docs/analysis/ report: redundant test files with the files that cover them and their seconds saved, and
 * the lines exactly one test file covers per src/ file.
 *
 *   node --experimental-strip-types scripts/per-file-coverage.ts --measure --out docs/analysis/<date>-test-file-coverage.data.json
 *   node --experimental-strip-types scripts/per-file-coverage.ts --report --data <raw.json> --out docs/analysis/<date>-test-file-coverage.md
 *   node --experimental-strip-types scripts/per-file-coverage.ts --check --data <raw.json> --report <report.md>
 *
 * --measure runs vitest once per test file with coverage and writes the raw measurement (heavy, minutes). --report regenerates
 * the markdown from the raw measurement. --check regenerates the report into a temp file and fails when the committed report
 * differs, so the report is never a stale count over old output. (Node strips the types itself, so this file sticks to erasable
 * TS syntax and node: builtins.)
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export type Ranges = Array<[number, number]>

export interface StatementMapEntry {
  start: { line: number; column?: number | null }
  end: { line: number; column?: number | null }
}

export interface FileCoverage {
  statementMap: Record<string, StatementMapEntry>
  s: Record<string, number>
}

export interface FileRow {
  ok: boolean
  tests: number
  ms: number
  src: Record<string, Ranges>
  io?: string[]
  each?: number
}

export interface RawData {
  meta: { commit: string; date: string; testFiles: number; tests: number; summedMs: number; srcFiles?: string[] }
  files: Record<string, FileRow>
}

const IO_PATTERNS: Array<[string, RegExp]> = [
  ['port', /\.listen\(|createServer|node:net|node:dgram/],
  ['socket', /socket/i],
  ['sqlite', /sqlite/i],
  ['child-process', /node:child_process|spawnSync?\(|execFileSync?\(|fork\(/],
]
const EACH_RE = /\b(?:describe|it|test)\.each\(/g

/** The covered src/ lines per test file: every line inside an executed statement's range, minus lines inside statements that
 * never ran (a hit `const f = () => {…}` must not credit its uncalled body). */
export function coverageToLines(coverage: Record<string, FileCoverage>): Record<string, Ranges> {
  const out: Record<string, Ranges> = {}
  for (const [path, file] of Object.entries(coverage)) {
    const at = path.lastIndexOf('/src/')
    if (at < 0) continue
    const rel = path.slice(at + 1)
    const lines = new Set<number>()
    for (const [id, stmt] of Object.entries(file.statementMap)) {
      const end = Math.max(stmt.end.line ?? stmt.start.line, stmt.start.line)
      if ((file.s[id] ?? 0) > 0) for (let line = stmt.start.line; line <= end; line++) lines.add(line)
    }
    for (const [id, stmt] of Object.entries(file.statementMap)) {
      const end = Math.max(stmt.end.line ?? stmt.start.line, stmt.start.line)
      if ((file.s[id] ?? 0) <= 0) for (let line = stmt.start.line; line <= end; line++) lines.delete(line)
    }
    if (lines.size === 0) continue
    const sorted = [...lines].sort((a, b) => a - b)
    const merged: Ranges = []
    for (const line of sorted) {
      const last = merged[merged.length - 1]
      if (last && line === last[1] + 1) last[1] = line
      else merged.push([line, line])
    }
    out[rel] = merged
  }
  return out
}

/** The covered lines as `src/…:line` keys, and the lines exactly one test file covers. */
function expand(data: RawData): { covered: Map<string, Set<string>>; owners: Map<string, string[]> } {
  const covered = new Map<string, Set<string>>()
  const owners = new Map<string, string[]>()
  for (const [file, row] of Object.entries(data.files)) {
    const set = new Set<string>()
    for (const [src, ranges] of Object.entries(row.src)) {
      for (const [from, to] of ranges) {
        for (let line = from; line <= to; line++) {
          const key = `${src}:${line}`
          set.add(key)
          const list = owners.get(key)
          if (list) list.push(file)
          else owners.set(key, [file])
        }
      }
    }
    covered.set(file, set)
  }
  return { covered, owners }
}

/** The files that cover every line of target, greedily by newly covered lines. */
function coverers(target: Set<string>, pool: string[], covered: Map<string, Set<string>>): string[] {
  const rest = new Set(target)
  const picked: string[] = []
  const candidates = pool.slice()
  while (rest.size > 0) {
    let best = ''
    let bestGain = 0
    for (const file of candidates) {
      const set = covered.get(file)
      if (!set) continue
      let gain = 0
      for (const key of rest) if (set.has(key)) gain++
      if (gain > bestGain || (gain === bestGain && gain > 0 && file < best)) {
        best = file
        bestGain = gain
      }
    }
    if (bestGain === 0) break
    picked.push(best)
    candidates.splice(candidates.indexOf(best), 1)
    for (const key of covered.get(best) ?? []) rest.delete(key)
  }
  return picked
}

function fmtSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`
}

function fmtRanges(ranges: Ranges): string {
  return ranges.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(', ')
}

interface Analysis {
  rule: Array<{ file: string; row: FileRow; coverers: string[] }>
  redundant: Array<{ file: string; row: FileRow; coverers: string[] }>
  merge: Array<{ file: string; row: FileRow; coverers: string[]; unique: Record<string, Ranges> }>
  uniqueBySrc: Array<{ src: string; holders: Array<{ file: string; ranges: Ranges }> }>
  noUnique: string[]
  neverCovered: string[]
  noSrc: Array<{ file: string; row: FileRow }>
  heavy: Array<{ file: string; row: FileRow }>
  each: Array<{ file: string; row: FileRow }>
  areas: Array<{ area: string; files: number; integration: Array<{ file: string; lines: number }> }>
  slowest: Array<{ file: string; row: FileRow }>
  totals: { files: number; tests: number; summedMs: number; redundantMs: number; ruleMs: number; mergeMs: number }
}

function analyze(data: RawData): Analysis {
  const { covered, owners } = expand(data)
  const files = Object.keys(data.files).sort()
  const isUnit = (file: string) => file.startsWith('tests/unit/')
  const uniqueOf = (file: string): Record<string, Ranges> => {
    const bySrc: Record<string, number[]> = {}
    for (const [key, holders] of owners) {
      if (holders.length === 1 && holders[0] === file) {
        const at = key.lastIndexOf(':')
        const src = key.slice(0, at)
        const line = Number(key.slice(at + 1))
        ;(bySrc[src] ??= []).push(line)
      }
    }
    const out: Record<string, Ranges> = {}
    for (const src of Object.keys(bySrc).sort()) {
      const lines = (bySrc[src] as number[]).sort((a, b) => a - b)
      const ranges: Ranges = []
      for (const line of lines) {
        const last = ranges[ranges.length - 1]
        if (last && line === last[1] + 1) last[1] = line
        else ranges.push([line, line])
      }
      out[src] = ranges
    }
    return out
  }

  const rule: Analysis['rule'] = []
  const redundant: Analysis['redundant'] = []
  const merge: Analysis['merge'] = []
  const noSrc: Analysis['noSrc'] = []
  const uniqueSets = new Map<string, Record<string, Ranges>>()
  for (const file of files) {
    const row = data.files[file] as FileRow
    const set = covered.get(file) as Set<string>
    const unique = uniqueOf(file)
    uniqueSets.set(file, unique)
    if (set.size === 0) {
      noSrc.push({ file, row })
      continue
    }
    if (Object.keys(unique).length === 0) {
      const integrationPool = files.filter((other) => other !== file && other.startsWith('tests/integration/'))
      const viaIntegration = coverers(set, integrationPool, covered)
      const union = new Set<string>()
      for (const other of viaIntegration) for (const key of covered.get(other) ?? []) union.add(key)
      if (isUnit(file) && [...set].every((key) => union.has(key))) rule.push({ file, row, coverers: viaIntegration })
      else redundant.push({ file, row, coverers: coverers(set, files.filter((other) => other !== file), covered) })
      continue
    }
    const uniqueCount = Object.values(unique).reduce((n, ranges) => n + ranges.reduce((m, [from, to]) => m + (to - from + 1), 0), 0)
    if (uniqueCount <= 3) {
      const shared = new Set([...set].filter((key) => !(owners.get(key)?.length === 1)))
      merge.push({ file, row, coverers: coverers(shared, files.filter((other) => other !== file), covered), unique })
    }
  }

  const uniqueBySrc: Analysis['uniqueBySrc'] = []
  const noUnique: string[] = []
  const bySrc = new Map<string, Array<{ file: string; ranges: Ranges }>>()
  for (const [file, unique] of uniqueSets) {
    for (const [src, ranges] of Object.entries(unique)) {
      const list = bySrc.get(src) ?? []
      list.push({ file, ranges })
      bySrc.set(src, list)
    }
  }
  const coveredSrc = new Set<string>()
  for (const row of Object.values(data.files)) for (const src of Object.keys(row.src)) coveredSrc.add(src)
  for (const src of [...coveredSrc].sort()) {
    const holders = (bySrc.get(src) ?? []).sort((a, b) => a.file.localeCompare(b.file))
    if (holders.length > 0) uniqueBySrc.push({ src, holders })
    else noUnique.push(src)
  }
  const neverCovered = (data.meta.srcFiles ?? []).filter((src) => !coveredSrc.has(src)).sort()

  const heavy: Analysis['heavy'] = []
  const each: Analysis['each'] = []
  for (const file of files) {
    const row = data.files[file] as FileRow
    if (isUnit(file) && (row.ms > 1000 || (row.io?.length ?? 0) > 0)) heavy.push({ file, row })
    if ((row.each ?? 0) > 0) each.push({ file, row })
  }
  heavy.sort((a, b) => b.row.ms - a.row.ms || a.file.localeCompare(b.file))
  each.sort((a, b) => b.row.tests - a.row.tests || a.file.localeCompare(b.file))

  const areaOf = (src: string) => {
    const parts = src.split('/')
    return parts.length > 2 ? (parts[1] as string) : '(root)'
  }
  const areaMap = new Map<string, { files: Set<string>; integration: Map<string, number> }>()
  for (const [file, row] of Object.entries(data.files)) {
    for (const [src, ranges] of Object.entries(row.src)) {
      const area = areaOf(src)
      const entry = areaMap.get(area) ?? { files: new Set<string>(), integration: new Map<string, number>() }
      entry.files.add(src)
      if (file.startsWith('tests/integration/')) {
        const lines = ranges.reduce((n, [from, to]) => n + (to - from + 1), 0)
        entry.integration.set(file, (entry.integration.get(file) ?? 0) + lines)
      }
      areaMap.set(area, entry)
    }
  }
  const areas = [...areaMap.entries()]
    .map(([area, entry]) => ({
      area,
      files: entry.files.size,
      integration: [...entry.integration.entries()].map(([file, lines]) => ({ file, lines })).sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file)).slice(0, 5),
    }))
    .sort((a, b) => a.area.localeCompare(b.area))

  const slowest = files.map((file) => ({ file, row: data.files[file] as FileRow })).sort((a, b) => b.row.ms - a.row.ms || a.file.localeCompare(b.file)).slice(0, 15)
  const ruleMs = rule.reduce((n, entry) => n + entry.row.ms, 0)
  const redundantMs = ruleMs + redundant.reduce((n, entry) => n + entry.row.ms, 0)
  return {
    rule,
    redundant,
    merge,
    uniqueBySrc,
    noUnique,
    neverCovered,
    noSrc,
    heavy,
    each,
    areas,
    slowest,
    totals: {
      files: data.meta.testFiles,
      tests: data.meta.tests,
      summedMs: data.meta.summedMs,
      redundantMs,
      ruleMs,
      mergeMs: merge.reduce((n, entry) => n + entry.row.ms, 0),
    },
  }
}

function candidateTable(rows: Array<{ file: string; row: FileRow; coverers: string[] }>, withUnique = false, unique?: (file: string) => string): string {
  const header = withUnique ? '| test file | tests | seconds | unique lines | covering files |' : '| test file | tests | seconds | covering files |'
  const divider = withUnique ? '|---|---|---|---|---|' : '|---|---|---|---|'
  const lines = rows.map((entry) => {
    const coverers = entry.coverers.map((file) => `\`${file}\``).join(', ')
    return withUnique
      ? `| \`${entry.file}\` | ${entry.row.tests} | ${(entry.row.ms / 1000).toFixed(1)} | ${unique ? unique(entry.file) : ''} | ${coverers} |`
      : `| \`${entry.file}\` | ${entry.row.tests} | ${(entry.row.ms / 1000).toFixed(1)} | ${coverers} |`
  })
  return [header, divider, ...lines].join('\n')
}

function fmtUnique(unique: Record<string, Ranges>): string {
  return Object.entries(unique).map(([src, ranges]) => `\`${src}:${fmtRanges(ranges)}\``).join(', ')
}

/** The markdown report. Regenerated byte-identically by --check, so every number comes from the raw measurement. */
export function buildReport(data: RawData): string {
  const a = analyze(data)
  const out: string[] = []
  out.push('# Which test files cover lines no other test file covers')
  out.push('')
  out.push(`Measured ${data.meta.date} on commit ${data.meta.commit}: ${data.meta.testFiles} test files, ${data.meta.tests} tests, ${fmtSeconds(data.meta.summedMs)} of summed per-file time. Each test file ran alone with v8 coverage; a line counts as covered when it falls inside an executed statement's range but outside every statement that never ran.`)
  out.push('')
  out.push('## Summary')
  out.push('')
  out.push(`- Redundant test files (every covered src/ line is covered by other files too): ${a.rule.length + a.redundant.length} files, ${fmtSeconds(a.totals.redundantMs)} of worker time (about ${fmtSeconds(a.totals.redundantMs / 2)} of wall time at \`--maxWorkers=2\`).`)
  out.push(`  - unit files fully covered by integration files (the #1037 rule): ${a.rule.length} files, ${fmtSeconds(a.totals.ruleMs)}.`)
  out.push(`  - other fully redundant files: ${a.redundant.length} files, ${fmtSeconds(a.totals.redundantMs - a.totals.ruleMs)}.`)
  out.push(`- Merge candidates (1 to 3 unique lines): ${a.merge.length} files, ${fmtSeconds(a.totals.mergeMs)}.`)
  out.push(`- Test files covering no src/ line: ${a.noSrc.length} (judged by their assertions, not by line coverage).`)
  out.push(`- src/ files whose lines exactly one test file covers: ${a.uniqueBySrc.length}.`)
  out.push('')
  out.push('## Deletion candidates: unit files covered by integration files')
  out.push('')
  out.push('A unit test of a module\'s internals, whose lines an integration test at that module\'s boundary already covers, is a deletion candidate (the #1037 rule). The covering files run the same lines through the integration surface.')
  out.push('')
  out.push(a.rule.length > 0 ? candidateTable(a.rule) : 'None.')
  out.push('')
  out.push(a.rule.length > 0 ? `Total: ${fmtSeconds(a.totals.ruleMs)} of worker time across ${a.rule.length} file${a.rule.length === 1 ? '' : 's'}.` : 'Total: 0.0 s across 0 files.')
  out.push('')
  out.push('## Deletion candidates: other fully redundant files')
  out.push('')
  out.push('Files whose covered lines are a subset of the union of the other files\' lines, whether unit or integration. The covering files are a greedy set that covers the candidate (largest gain first); deleting several candidates at once needs one joint re-measure.')
  out.push('')
  out.push(a.redundant.length > 0 ? candidateTable(a.redundant) : 'None.')
  out.push('')
  out.push(a.redundant.length > 0 ? `Total: ${fmtSeconds(a.totals.redundantMs - a.totals.ruleMs)} of worker time across ${a.redundant.length} file${a.redundant.length === 1 ? '' : 's'}.` : 'Total: 0.0 s across 0 files.')
  out.push('')
  out.push('## Merge candidates: 1 to 3 unique lines')
  out.push('')
  out.push('Files that hold only a handful of unique lines: merge those lines into a covering file instead of deleting the file. The covering files cover the candidate\'s shared lines.')
  out.push('')
  out.push(a.merge.length > 0 ? candidateTable(a.merge, true, (file) => fmtUnique(a.merge.find((entry) => entry.file === file)?.unique ?? {})) : 'None.')
  out.push('')
  out.push(`Total: ${fmtSeconds(a.totals.mergeMs)} of worker time across ${a.merge.length} file${a.merge.length === 1 ? '' : 's'}.`)
  out.push('')
  out.push('## Lines covered by exactly one test file, per src/ file')
  out.push('')
  out.push('Every line below is kept alive by exactly one test file. Those tests stay (the #1037 rule), and a deletion pass must not touch them without an assertion review.')
  out.push('')
  for (const { src, holders } of a.uniqueBySrc) {
    out.push(`- \`${src}\`: ${holders.map((holder) => `\`${holder.file}\` holds ${fmtRanges(holder.ranges)}`).join('; ')}`)
  }
  for (const src of a.noUnique) out.push(`- \`${src}\`: no unique lines (every covered line is covered by at least two test files)`)
  if (a.neverCovered.length > 0) {
    out.push('')
    out.push(`No test file covers: ${a.neverCovered.map((src) => `\`${src}\``).join(', ')}`)
  }
  out.push('')
  out.push('## Test files that cover no src/ line')
  out.push('')
  out.push('Line coverage proves nothing for these files: they assert on config, CLI shapes or other artifacts. Delete only on an assertion review.')
  out.push('')
  out.push(a.noSrc.length > 0 ? a.noSrc.map((entry) => `- \`${entry.file}\` (${entry.row.tests} tests, ${fmtSeconds(entry.row.ms)})`).join('\n') : 'None.')
  out.push('')
  out.push('## Heavy unit files (>1 s or port/socket/sqlite/child-process patterns)')
  out.push('')
  out.push('A unit test that starts servers, sockets, sqlite or real timers is an integration test in the wrong folder. The io column is a pattern match on the test file\'s source, not a confirmed behavior.')
  out.push('')
  out.push(a.heavy.length > 0 ? ['| test file | tests | seconds | io patterns |', '|---|---|---|---|', ...a.heavy.map((entry) => `| \`${entry.file}\` | ${entry.row.tests} | ${(entry.row.ms / 1000).toFixed(1)} | ${entry.row.io?.length ? entry.row.io.join(', ') : ''} |`)].join('\n') : 'None.')
  out.push('')
  out.push('## Parametrized (.each) suites by case count')
  out.push('')
  out.push('Case counts are the file\'s measured tests. Which cases drive the same branch is settled in the assertion review, not by line coverage.')
  out.push('')
  out.push(a.each.length > 0 ? ['| test file | .each sites | tests |', '|---|---|---|', ...a.each.map((entry) => `| \`${entry.file}\` | ${entry.row.each ?? 0} | ${entry.row.tests} |`)].join('\n') : 'None.')
  out.push('')
  out.push('## Boundary map: integration coverage per src/ area')
  out.push('')
  out.push('The integration files that enter each src/ area, by covered lines. A unit file whose area has such a test is judged against it in the deletion table above.')
  out.push('')
  out.push(a.areas.length > 0 ? ['| src/ area | src files | top integration files (covered lines) |', '|---|---|---|', ...a.areas.map((area) => `| \`${area.area}\` | ${area.files} | ${area.integration.map((entry) => `\`${entry.file}\` (${entry.lines})`).join(', ') || 'none'} |`)].join('\n') : 'None.')
  out.push('')
  out.push('## Slowest test files')
  out.push('')
  out.push(['| test file | tests | seconds |', '|---|---|---|', ...a.slowest.map((entry) => `| \`${entry.file}\` | ${entry.row.tests} | ${(entry.row.ms / 1000).toFixed(1)} |`)].join('\n'))
  out.push('')
  out.push('## Method and caveats')
  out.push('')
  out.push('- Measurement: `node --experimental-strip-types scripts/per-file-coverage.ts --measure --out docs/analysis/<date>-test-file-coverage.data.json`. Each test file runs alone under vitest 5 with `--coverage.provider=v8`; a src/ line counts as covered when it falls inside an executed statement\'s range but outside every statement that never ran (an imported but uncalled `const f = () => {…}` credits only its declaration, not its body). Durations are the JSON reporter\'s per-file wall time (start to end of the file\'s solo run).')
  out.push('- Redundancy: a file is redundant when its covered set is a subset of the union of the other files\' covered sets. Covering files are a greedy set cover (largest gain first), restricted to integration files in the rule table.')
  out.push('- Line overlap proves the code ran, not that the behavior is asserted. Integration files that load `src/app.ts` share thousands of import-time lines, so import-only overlap inflates redundancy. The #1037 Won\'t line stands: delete no test that is the only assertion on a behavior. Each candidate deletion still gets an assertion review.')
  out.push('- Not measured: branch coverage, assertion overlap, and `tests/contract/` (a separate vitest config).')
  out.push('- A file that failed its solo run is marked `ok: false` in the raw measurement; its covered lines are a lower bound.')
  out.push('')
  return out.join('\n')
}

function summaryLine(data: RawData): string {
  const a = analyze(data)
  return `${data.meta.testFiles} test files, ${a.rule.length + a.redundant.length} redundant (${fmtSeconds(a.totals.redundantMs)}), ${a.merge.length} merge candidates, ${a.uniqueBySrc.length} src files with unique lines`
}

function measure(out: string, concurrency: number): Promise<number> {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const testFiles: string[] = []
  const walk = (dir: string, match: RegExp) => {
    for (const name of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${name.name}`
      if (name.isDirectory()) walk(rel, match)
      else if (match.test(name.name)) testFiles.push(rel)
    }
  }
  walk('tests/unit', /\.test\.tsx?$/)
  walk('tests/integration', /\.test\.ts$/)
  testFiles.sort()

  const vitest = join(root, 'node_modules', '.bin', 'vitest')
  const results: Record<string, FileRow> = {}
  let done = 0
  let summedMs = 0
  let tests = 0
  const runOne = async (file: string): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), 'per-file-coverage-'))
    try {
      const code = await new Promise<number>((resolve) => {
        const child = spawn(vitest, [
          'run', file,
          '--coverage.enabled', '--coverage.provider=v8', '--coverage.reporter=json', '--coverage.reportOnFailure',
          `--coverage.reportsDirectory=${dir}`,
          '--reporter=json', `--outputFile.json=${join(dir, 'dur.json')}`,
        ], { cwd: root, stdio: 'ignore' })
        const timer = setTimeout(() => child.kill('SIGKILL'), 300_000)
        child.on('exit', (status) => {
          clearTimeout(timer)
          resolve(status ?? 1)
        })
      })
      const dur = JSON.parse(readFileSync(join(dir, 'dur.json'), 'utf8')) as { success: boolean; numTotalTests: number; testResults: Array<{ startTime: number; endTime: number }> }
      const coverage = JSON.parse(readFileSync(join(dir, 'coverage-final.json'), 'utf8')) as Record<string, FileCoverage>
      const run = dur.testResults[0]
      const ms = run ? Math.round(run.endTime - run.startTime) : 0
      const source = readFileSync(join(root, file), 'utf8')
      const io = IO_PATTERNS.filter(([, re]) => re.test(source)).map(([label]) => label)
      const each = (source.match(EACH_RE) ?? []).length
      results[file] = { ok: code === 0 && dur.success, tests: dur.numTotalTests, ms, src: coverageToLines(coverage), io, each }
      summedMs += ms
      tests += dur.numTotalTests
    } catch (error) {
      results[file] = { ok: false, tests: 0, ms: 0, src: {} }
      console.error(`per-file-coverage: ${file} produced no measurement: ${(error as Error).message}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      done++
      console.log(`per-file-coverage: ${done}/${testFiles.length} ${file} ${results[file]?.ms ?? 0}ms`)
    }
  }
  const queue = testFiles.slice()
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    for (let file = queue.shift(); file !== undefined; file = queue.shift()) await runOne(file)
  })
  return Promise.all(workers).then(() => {
    const srcFiles: string[] = []
    const walkSrc = (dir: string) => {
      for (const name of readdirSync(join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${name.name}`
        if (name.isDirectory()) walkSrc(rel)
        else if (/\.tsx?$/.test(name.name)) srcFiles.push(relative(root, join(root, rel)))
      }
    }
    if (statSync(join(root, 'src')).isDirectory()) walkSrc('src')
    const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim()
    const data: RawData = {
      meta: {
        commit,
        date: new Date().toISOString().slice(0, 10),
        testFiles: testFiles.length,
        tests,
        summedMs,
        srcFiles: srcFiles.sort(),
      },
      files: Object.fromEntries(Object.keys(results).sort().map((file) => [file, results[file] as FileRow])),
    }
    writeFileSync(out, `${JSON.stringify(data)}\n`)
    const failed = Object.entries(results).filter(([, row]) => !row.ok).map(([file]) => file)
    console.log(`per-file-coverage: measured ${testFiles.length} test files (${tests} tests), ${fmtSeconds(summedMs)} summed, ${failed.length} failed alone → ${out}`)
    for (const file of failed) console.log(`per-file-coverage: failed alone: ${file}`)
    return 0
  })
}

function main(argv: string[]): Promise<number> | number {
  const value = (flag: string): string => {
    const at = argv.indexOf(flag)
    return at >= 0 ? (argv[at + 1] ?? '') : ''
  }
  if (argv.includes('--measure')) {
    return measure(value('--out'), Number(value('--concurrency') || 2))
  }
  const dataPath = value('--data')
  if (!dataPath) {
    console.error('usage: per-file-coverage.ts --measure --out <raw.json> | --report --data <raw.json> --out <report.md> | --check --data <raw.json> --report <report.md>')
    return 1
  }
  const data = JSON.parse(readFileSync(dataPath, 'utf8')) as RawData
  if (argv.includes('--check')) {
    const reportPath = value('--report')
    const tmp = join(mkdtempSync(join(tmpdir(), 'per-file-coverage-')), 'report.md')
    writeFileSync(tmp, buildReport(data))
    const same = readFileSync(tmp, 'utf8') === readFileSync(reportPath, 'utf8')
    rmSync(join(tmp, '..'), { recursive: true, force: true })
    console.log(same ? `report matches regenerated output: ${summaryLine(data)}` : `report is stale: ${reportPath} differs from the output regenerated from ${dataPath}`)
    return same ? 0 : 1
  }
  const out = value('--out')
  if (!out) {
    console.error('usage: --report --data <raw.json> --out <report.md>')
    return 1
  }
  writeFileSync(out, buildReport(data))
  console.log(`per-file-coverage: wrote ${summaryLine(data)} → ${out}`)
  return 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void Promise.resolve(main(process.argv.slice(2))).then((code) => {
    process.exitCode = code
  })
}
