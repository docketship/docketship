#!/usr/bin/env node
/**
 * scripts/measure-architecture.ts
 *
 * #3002: re-measures the counts that docs/architecture/tests.md and composition.md carry, so a reader can reproduce them.
 *   node --experimental-strip-types scripts/measure-architecture.ts tests [--root <dir>]
 *   node --experimental-strip-types scripts/measure-architecture.ts layers [--root <dir>]
 *   node --experimental-strip-types scripts/measure-architecture.ts groups [--root <dir>]
 *   node --experimental-strip-types scripts/measure-architecture.ts classes [--root <dir>]
 *   node --experimental-strip-types scripts/measure-architecture.ts largest [--root <dir>]
 * `tests` prints, for tests/unit, tests/integration and tests/contract: test files (`*.test.ts` and `*.test.tsx`), their lines, and
 * their `it(`/`test(` lines (`it.each(` and `test.each(` count too). `layers` prints the import matrix of composition.md: cell (row R,
 * column C) is the number of relative `from '...'` statements in a file of layer R under `src/` or `relay/` that resolve to a file of
 * layer C; imports inside one layer are left out, and files in no layer are left out. The layer map is LAYERS below, which is the
 * "Steps by layer" table of composition.md. `groups` prints the "Inventory by module group" table of tests.md and `classes` prints the
 * two "Boundary versus internal" tables (#3086); MODULE_GROUPS and the rules beside HTTP_RULE below are the heuristic those tables
 * describe, and `--root` at `4e7740e7` prints their 2026-11-04 rows. `largest` prints "The 30 largest internal files" table of tests.md
 * (#3284): the 30 longest files that `classOf` classes `internal`, across unit and integration, with each file's dominant module
 * group, its same-stem `src/` file, its call-count lines (CALL_COUNT_RULE, counted per line as `rg -c` does) and its entry in
 * `tests/test-durations.json`. `--root` points any command at another checkout (a `git worktree`
 * at an old commit, for instance); the default is the current directory. (Node strips the types itself, so this file sticks to erasable TS syntax and
 * node: builtins.)
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

interface Layer {
  step: number
  name: string
  /** Directories under `src/` (or `relay/`), written with a trailing slash. */
  dirs: string[]
  /** Files directly under `src/`. */
  files: string[]
}

/** composition.md, "Steps by layer". Paths are relative to the repo root. */
export const LAYERS: Layer[] = [
  { step: 1, name: 'ports-adapters', dirs: ['src/ports/', 'src/adapters/', 'src/util/'], files: [] },
  { step: 2, name: 'core', dirs: ['src/core/'], files: [] },
  {
    step: 3,
    name: 'state',
    dirs: ['src/state/'],
    files: ['json-file.ts', 'json-map-store.ts', 'prefs-store.ts', 'seen-store.ts', 'reviewed-store.ts', 'runtime-files.ts'],
  },
  {
    step: 4,
    name: 'config+policy',
    dirs: ['src/policy/', 'src/config/'],
    files: [
      'config.ts',
      'local-config.ts',
      'dev-config.ts',
      'env-file.ts',
      'registry.ts',
      'model-policy.ts',
      'repo-policy.ts',
      'saved-view.ts',
    ],
  },
  { step: 5, name: 'producer', dirs: ['src/producer/'], files: [] },
  { step: 6, name: 'mirror-relay-app', dirs: ['src/github-mirror/', 'src/github-app/', 'relay/'], files: [] },
  { step: 7, name: 't3', dirs: ['src/t3/'], files: [] },
  { step: 8, name: 'shell', dirs: ['src/shell/'], files: [] },
  { step: 9, name: 'sync', dirs: ['src/sync/'], files: [] },
  {
    step: 10,
    name: 'launch+templates',
    dirs: ['src/launch/', 'src/templates/'],
    files: [
      'start.ts',
      'templates.ts',
      'launch-spec.ts',
      'template-source.ts',
      'brief-lines.ts',
      'context-bundle.ts',
      'bind-thread.ts',
      'stop-thread.ts',
      'follow-up-model.ts',
    ],
  },
  { step: 11, name: 'page+frame', dirs: ['src/page/', 'src/frame/'], files: [] },
  {
    step: 12,
    name: 'app+server',
    dirs: ['src/app/', 'src/server/', 'src/activity/', 'src/limits/', 'src/onboard/', 'src/options/', 'src/host/'],
    files: [
      'app.ts',
      'server.ts',
      'drain.ts',
      'loopback-guard.ts',
      'tailnet-access.ts',
      'view-routes.ts',
      'template-routes.ts',
      'entrypoint.ts',
    ],
  },
  { step: 13, name: 'hooks+cli', dirs: ['src/hooks/', 'src/cli/'], files: ['cli.ts', '*-cli.ts'] },
]

const SOURCE_EXT = /\.(ts|tsx)$/
const TEST_FILE = /\.test\.tsx?$/
const IMPORT = /\bfrom\s+['"](\.{1,2}\/[^'"]*)['"]/g
const TEST_CASE = /^\s*(it|test)(\.each)?\(/

function walk(dir: string, keep: (path: string) => boolean): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const name of readdirSync(dir).sort()) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...walk(path, keep))
    else if (keep(path)) out.push(path)
  }
  return out
}

/** A root file entry is a name under src/, or a `*-suffix` pattern that matches any file directly under src/. */
function fileMatches(path: string, entry: string): boolean {
  if (!path.startsWith('src/') || path.indexOf('/', 4) >= 0) return false
  const name = path.slice(4)
  return entry.startsWith('*') ? name.endsWith(entry.slice(1)) : name === entry
}

/** The step a repo-relative path belongs to, or undefined when no layer holds it. */
export function layerOf(path: string): number | undefined {
  for (const layer of LAYERS) {
    if (layer.dirs.some((dir) => path.startsWith(dir))) return layer.step
    if (layer.files.some((file) => fileMatches(path, file))) return layer.step
  }
  return undefined
}

function resolveImport(root: string, from: string, spec: string): string | undefined {
  const base = resolve(root, dirname(from), spec)
  const stem = base.replace(/\.(js|jsx|mjs)$/, '')
  for (const candidate of [base, `${stem}.ts`, `${stem}.tsx`, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(candidate) && statSync(candidate).isFile() && SOURCE_EXT.test(candidate)) return relative(root, candidate)
  }
  return undefined
}

export interface Matrix {
  cells: Map<string, number>
  backward: number
  forward: number
  files: number
}

export function importMatrix(root: string): Matrix {
  const cells = new Map<string, number>()
  const files = [...walk(join(root, 'src'), (p) => SOURCE_EXT.test(p)), ...walk(join(root, 'relay'), (p) => SOURCE_EXT.test(p))].map((p) =>
    relative(root, p),
  )
  let backward = 0
  let forward = 0
  for (const file of files) {
    const fromStep = layerOf(file)
    if (fromStep === undefined) continue
    const text = readFileSync(join(root, file), 'utf8')
    for (const match of text.matchAll(IMPORT)) {
      const target = resolveImport(root, file, match[1] as string)
      const toStep = target === undefined ? undefined : layerOf(target)
      if (toStep === undefined || toStep === fromStep) continue
      const key = `${fromStep}>${toStep}`
      cells.set(key, (cells.get(key) ?? 0) + 1)
      if (toStep > fromStep) backward += 1
      else forward += 1
    }
  }
  return { cells, backward, forward, files: files.length }
}

export function renderMatrix(matrix: Matrix): string {
  const steps = LAYERS.map((l) => l.step)
  const lines = [`| from \\ to | ${steps.join(' | ')} |`, `|---|${steps.map(() => '---').join('|')}|`]
  for (const row of LAYERS) {
    const cells = steps.map((col) => String(matrix.cells.get(`${row.step}>${col}`) ?? '').trim())
    lines.push(`| ${row.step} ${row.name} | ${cells.join(' | ')} |`)
  }
  lines.push('', `backward imports (a cell to the right of the diagonal): ${matrix.backward}`, `forward imports: ${matrix.forward}`)
  return lines.join('\n')
}

export interface TestTotals {
  dir: string
  files: number
  lines: number
  cases: number
}

export function testTotals(root: string): TestTotals[] {
  return ['tests/unit', 'tests/integration', 'tests/contract'].map((dir) => {
    const files = walk(join(root, dir), (p) => TEST_FILE.test(p))
    let lines = 0
    let cases = 0
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      // `wc -l` counts newline characters.
      lines += text.split('\n').length - 1
      cases += text.split('\n').filter((line) => TEST_CASE.test(line)).length
    }
    return { dir, files: files.length, lines, cases }
  })
}

export function renderTotals(totals: TestTotals[]): string {
  const sum = (key: 'files' | 'lines' | 'cases') => totals.reduce((n, t) => n + t[key], 0)
  const rows = totals.map((t) => `${t.dir}: ${t.files} files, ${t.lines} lines, ${t.cases} it/test lines`)
  rows.push(`total: ${sum('files')} files, ${sum('lines')} lines, ${sum('cases')} it/test lines`)
  return rows.join('\n')
}

/**
 * The 17 module docs that existed when tests.md was measured on 2026-11-04, as the `Paths:` line of each reads at `da1a9cbdd`.
 * `docs/architecture/modules/` held none of them at `4e7740e7` and holds more now, so the map lives here: `--root` at an old
 * commit still finds the groups. A path is a directory (trailing slash) or a file; a file entry beats a directory entry.
 */
export const MODULE_GROUPS: Array<{ name: string; paths: string[] }> = [
  { name: 'app', paths: ['src/app.ts', 'src/app/'] },
  { name: 'config', paths: ['src/config/config.ts', 'src/config/local-config.ts', 'src/dev-config.ts', 'src/config/env-file.ts', 'src/config/registry.ts', 'src/config/saved-view.ts'] },
  { name: 'core', paths: ['src/core/'] },
  { name: 'frame', paths: ['src/frame/'] },
  { name: 'github-app', paths: ['src/github-app/'] },
  { name: 'github-mirror', paths: ['src/github-mirror/'] },
  { name: 'hooks', paths: ['src/hooks/', 'hooks/', 'src/hooks/install.ts'] },
  {
    name: 'launch',
    paths: ['src/launch/', 'src/launch/start.ts', 'src/launch/launch-spec.ts', 'src/stop-thread.ts', 'src/launch/fix-thread.ts', 'src/launch/bind-thread.ts', 'src/provider-profile.ts'],
  },
  { name: 'page', paths: ['src/page/'] },
  { name: 'producer', paths: ['src/producer/'] },
  { name: 'relay', paths: ['relay/'] },
  { name: 'server', paths: ['src/server.ts', 'src/server/', 'src/host/loopback-guard.ts', 'src/host/tailnet-access.ts', 'src/entrypoint.ts', 'src/launch/start.ts'] },
  { name: 'shell', paths: ['src/shell/'] },
  {
    name: 'state',
    paths: ['src/state/', 'src/runtime-files.ts', 'src/state/json-file.ts', 'src/state/json-map-store.ts', 'src/state/prefs-store.ts', 'src/state/seen-store.ts', 'src/state/reviewed-store.ts'],
  },
  { name: 'sync', paths: ['src/sync/'] },
  { name: 't3', paths: ['src/t3/'] },
  {
    name: 'templates',
    paths: [
      'src/templates/',
      'src/templates/templates.ts',
      'src/templates/template-source.ts',
      'src/templates/brief-lines.ts',
      'src/templates/context-bundle.ts',
      'src/template-routes.ts',
    ],
  },
]

const NO_SRC_GROUP = 'repo meta (installers, CI, manifests; no src import)'
// The heuristic of tests.md, "Heuristic", as it ran on 2026-11-04. Three of its behaviors are not obvious and stay, because the
// 2026-11-04 rows depend on them: `serve(` also matches inside `observe(`; `vi.mock('...')` paths are not imports; and `fake()` with
// no capital after `fake` is not a fake.
const IMPORT_SPEC = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]*)['"]/g
const SOURCE_ROOTS = ['src/', 'relay/', 'scripts/', 'launchd/']

/** The module group of a repo-relative `src/`, `relay/`, `scripts/` or `launchd/` path: a module doc's group, else `other:<dir>`. */
export function groupOf(path: string): string {
  let best: { name: string; length: number } | undefined
  for (const group of MODULE_GROUPS) {
    for (const entry of group.paths) {
      const hit = entry.endsWith('/') ? path.startsWith(entry) : path === entry
      if (hit && (best === undefined || entry.length > best.length)) best = { name: group.name, length: entry.length }
    }
  }
  if (best !== undefined) return best.name
  if (path.startsWith('scripts/') || path.startsWith('launchd/')) return 'other:scripts-launchd'
  const dir = /^src\/([^/]+)\//.exec(path)
  return dir === null ? 'other:src-root-files' : `other:${dir[1]}`
}

export type TestClass = 'boundary-http' | 'boundary-cli' | 'boundary-port-fake' | 'boundary-contract' | 'internal' | 'no-src'
export const CLASSES: TestClass[] = ['boundary-http', 'boundary-cli', 'boundary-port-fake', 'boundary-contract', 'internal', 'no-src']

const HTTP_RULE = /app\.request\(|supertest|createApp\(|\.fetch\(new Request|startServer\(|serve\(|\bfetch\(\s*(?:`\$\{url\}|['\"`]https?:|\w*[uU][rR][lL]\w*\b)/
const CLI_TEXT_RULE = /exitCode|runCli\(|spawnSync\(|execFile/
const FAKE_RULE = /new Fake\w|\bfake[A-Z]\w*\(/

export interface TestFile {
  path: string
  tier: 'unit' | 'integration' | 'contract'
  lines: number
  /** Repo-relative `src/`, `relay/`, `scripts/` and `launchd/` files the test imports. */
  imports: string[]
  /** Repo-relative files under `tests/helpers/` the test imports. */
  helperImports: string[]
  text: string
}

export function testFiles(root: string): TestFile[] {
  const out: TestFile[] = []
  for (const tier of ['unit', 'integration', 'contract'] as const) {
    for (const file of walk(join(root, 'tests', tier), (p) => TEST_FILE.test(p))) {
      const path = relative(root, file)
      const text = readFileSync(file, 'utf8')
      const imports = new Set<string>()
      const helperImports = new Set<string>()
      for (const match of text.matchAll(IMPORT_SPEC)) {
        const target = resolveImport(root, path, match[1] as string)
        if (target === undefined) continue
        if (SOURCE_ROOTS.some((r) => target.startsWith(r))) imports.add(target)
        else if (target.startsWith('tests/helpers/')) helperImports.add(target)
      }
      out.push({ path, tier, lines: text.split('\n').length - 1, imports: [...imports], helperImports: [...helperImports], text })
    }
  }
  return out
}

/** The first rule of the tests.md "Heuristic" table that the file matches. */
export function classOf(file: TestFile): TestClass {
  if (file.tier === 'contract') return 'boundary-contract'
  if (HTTP_RULE.test(file.text)) return 'boundary-http'
  const cli = file.imports.some((p) => p === 'src/cli.ts' || p.startsWith('src/cli/') || /^src\/[^/]*-cli\.ts$/.test(p))
  if (cli || CLI_TEXT_RULE.test(file.text)) return 'boundary-cli'
  const fake = file.helperImports.some((p) => p.startsWith('tests/helpers/fakes/') || /^tests\/helpers\/fake-/.test(p))
  if (fake || FAKE_RULE.test(file.text)) return 'boundary-port-fake'
  return file.imports.length > 0 ? 'internal' : 'no-src'
}

/** The group holding most of the files the test imports; a tie goes to the group counted first. */
export function dominantGroup(file: TestFile): string {
  if (file.imports.length === 0) return NO_SRC_GROUP
  const counts = new Map<string, number>()
  for (const path of file.imports) counts.set(groupOf(path), (counts.get(groupOf(path)) ?? 0) + 1)
  let best = ''
  let bestCount = 0
  for (const [name, count] of counts) {
    if (count > bestCount) {
      best = name
      bestCount = count
    }
  }
  return best
}

const CALL_COUNT_RULE = /toHaveBeenCalledTimes|toHaveBeenNthCalledWith|toHaveBeenLastCalledWith|mock\.calls|invocationCallOrder|toHaveBeenCalledOnce/
const LARGEST_ROWS = 30

const n = (value: number): string => value.toLocaleString('en-US')

export function renderGroupTable(files: TestFile[]): string {
  interface Row {
    unitFiles: number
    unitLines: number
    intFiles: number
    intLines: number
    contractFiles: number
    internalUnit: number
  }
  const rows = new Map<string, Row>()
  for (const file of files) {
    const name = dominantGroup(file)
    const row = rows.get(name) ?? { unitFiles: 0, unitLines: 0, intFiles: 0, intLines: 0, contractFiles: 0, internalUnit: 0 }
    if (file.tier === 'unit') {
      row.unitFiles += 1
      row.unitLines += file.lines
      if (classOf(file) === 'internal') row.internalUnit += 1
    } else if (file.tier === 'integration') {
      row.intFiles += 1
      row.intLines += file.lines
    } else row.contractFiles += 1
    rows.set(name, row)
  }
  const ratio = (r: Row): string => (r.intLines === 0 ? 'no integration file' : (r.unitLines / r.intLines).toFixed(2))
  const sorted = [...rows.entries()].sort((a, b) => b[1].unitLines + b[1].intLines - (a[1].unitLines + a[1].intLines) || a[0].localeCompare(b[0]))
  const total: Row = { unitFiles: 0, unitLines: 0, intFiles: 0, intLines: 0, contractFiles: 0, internalUnit: 0 }
  const lines = [
    '| Module group | Unit files | Unit lines | Integration files | Integration lines | Contract files | Unit lines per integration line | Unit files classed internal |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ]
  for (const [name, r] of sorted) {
    lines.push(`| ${name} | ${r.unitFiles} | ${n(r.unitLines)} | ${r.intFiles} | ${n(r.intLines)} | ${r.contractFiles} | ${ratio(r)} | ${r.internalUnit} |`)
    for (const key of Object.keys(total) as Array<keyof Row>) total[key] += r[key]
  }
  lines.push(
    `| **Total** | ${total.unitFiles} | ${n(total.unitLines)} | ${total.intFiles} | ${n(total.intLines)} | ${total.contractFiles} | ${ratio(total)} | ${total.internalUnit} |`,
  )
  return lines.join('\n')
}

export function renderClassTables(files: TestFile[]): string {
  interface Cell {
    unitFiles: number
    unitLines: number
    intFiles: number
    intLines: number
    contractFiles: number
    contractLines: number
  }
  const cells = new Map<TestClass, Cell>(CLASSES.map((c) => [c, { unitFiles: 0, unitLines: 0, intFiles: 0, intLines: 0, contractFiles: 0, contractLines: 0 }]))
  for (const file of files) {
    const cell = cells.get(classOf(file)) as Cell
    if (file.tier === 'unit') {
      cell.unitFiles += 1
      cell.unitLines += file.lines
    } else if (file.tier === 'integration') {
      cell.intFiles += 1
      cell.intLines += file.lines
    } else {
      cell.contractFiles += 1
      cell.contractLines += file.lines
    }
  }
  const all = [...cells.values()]
  const sum = (key: keyof Cell): number => all.reduce((total, c) => total + c[key], 0)
  const lines = [
    '| Class | Unit files | Unit lines | Integration files | Integration lines | Contract files |',
    '|---|---:|---:|---:|---:|---:|',
  ]
  for (const [name, c] of cells) lines.push(`| ${name} | ${c.unitFiles} | ${n(c.unitLines)} | ${c.intFiles} | ${n(c.intLines)} | ${c.contractFiles} |`)
  lines.push(`| **Total** | ${sum('unitFiles')} | ${n(sum('unitLines'))} | ${sum('intFiles')} | ${n(sum('intLines'))} | ${sum('contractFiles')} |`)
  const get = (c: TestClass): Cell => cells.get(c) as Cell
  const boundary = (['boundary-http', 'boundary-cli', 'boundary-port-fake', 'boundary-contract'] as const).map(get)
  const files_ = (c: Cell): number => c.unitFiles + c.intFiles + c.contractFiles
  const lines_ = (c: Cell): number => c.unitLines + c.intLines + c.contractLines
  const internal = get('internal')
  const noSrc = get('no-src')
  lines.push(
    '',
    '| Measure | Files | Lines |',
    '|---|---:|---:|',
    `| Boundary (http, cli, port-fake, contract) | ${boundary.reduce((t, c) => t + files_(c), 0)} | ${n(boundary.reduce((t, c) => t + lines_(c), 0))} (includes the ${n(get('boundary-contract').contractLines)} contract lines) |`,
    `| Internal | ${files_(internal)} (${internal.unitFiles} unit, ${internal.intFiles} integration) | ${n(lines_(internal))} |`,
    `| No src import | ${files_(noSrc)} | ${n(lines_(noSrc))} |`,
  )
  return lines.join('\n')
}

/** `src/` files whose stem (name without extension) is `stem`, sorted by path. */
function sameStemSources(root: string, stem: string): string[] {
  return walk(join(root, 'src'), (p) => SOURCE_EXT.test(p) && p.replace(/\.tsx?$/, '').split('/').pop() === stem).map((p) => relative(root, p))
}

function durations(root: string): Record<string, number> {
  const path = join(root, 'tests', 'test-durations.json')
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, number>) : {}
}

export function renderLargest(root: string, files: TestFile[]): string {
  const internal = files.filter((f) => classOf(f) === 'internal').sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path))
  const top = internal.slice(0, LARGEST_ROWS)
  const ms = durations(root)
  const lines = [
    '| # | File | Lines | Dominant src module | Subject (same-stem src file) | Call-count assertions | Duration ms |',
    '|---:|---|---:|---|---|---:|---:|',
  ]
  top.forEach((file, i) => {
    const stem = (file.path.split('/').pop() as string).replace(/\.test\.tsx?$/, '')
    const candidates = sameStemSources(root, stem)
    const subject = candidates.find((c) => file.imports.includes(c)) ?? candidates[0]
    const calls = file.text.split('\n').filter((line) => CALL_COUNT_RULE.test(line)).length
    const duration = ms[file.path]
    lines.push(
      `| ${i + 1} | \`${file.path}\` | ${file.lines} | ${dominantGroup(file)} | ${subject === undefined ? 'none' : `\`${subject}\``} | ${calls} | ${duration === undefined ? 'not recorded' : duration} |`,
    )
  })
  const sum = (list: TestFile[]): number => list.reduce((total, f) => total + f.lines, 0)
  lines.push('', `Top ${LARGEST_ROWS} internal files hold ${n(sum(top))} lines of the ${n(sum(internal))} lines in all internal files.`)
  return lines.join('\n')
}

function main(argv: string[]): number {
  const command = argv[0]
  const rootFlag = argv.indexOf('--root')
  const root = resolve(rootFlag >= 0 ? (argv[rootFlag + 1] ?? '.') : '.')
  if (command === 'tests') {
    console.log(renderTotals(testTotals(root)))
    return 0
  }
  if (command === 'layers') {
    console.log(renderMatrix(importMatrix(root)))
    return 0
  }
  if (command === 'groups') {
    console.log(renderGroupTable(testFiles(root)))
    return 0
  }
  if (command === 'classes') {
    console.log(renderClassTables(testFiles(root)))
    return 0
  }
  if (command === 'largest') {
    console.log(renderLargest(root, testFiles(root)))
    return 0
  }
  console.error('usage: measure-architecture.ts tests|layers|groups|classes|largest [--root <dir>]')
  return 2
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)))
