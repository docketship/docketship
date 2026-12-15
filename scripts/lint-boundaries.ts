// Module-boundary lint. `pnpm lint` runs `scripts/lint-io.ts` for direct I/O; this script keeps the import graph layered so a module's
// blast radius stays predictable. It parses every `.ts`/`.tsx` file under `src/` and `packages/*/src/` with oxc-parser and fails, naming
// `file:line:column`, on six rules:
//   1. contracts-isolated: `packages/contracts/src/` imports no internal file (only external packages such as `zod`).
//   1b. markdown-isolated: `packages/markdown/src/` imports no file outside itself (only external packages such as `marked`).
//   2. core-purity: `src/core/` and `packages/core/src/` import nothing from `packages/hub/`, `packages/agent/`, `src/page/`,
//      `src/adapters/`, `src/cli/`, `src/frame/`, `src/sandbox/`, `src/onboard/`, `src/hooks/`, `src/producer/`, `src/config/` or
//      `src/provider-profile.ts` (a type-only import counts), and load no Node I/O module (`node:fs`, `node:child_process`,
//      `node:sqlite`, `node:http`, `node:net`; a type-only import loads nothing and passes). `packages/core/src/` also imports
//      nothing under `src/` other than `src/core/`, `src/ports/` and `src/util/`.
//   3. page-values: `src/page/` loads no runtime value from `packages/hub/`, `packages/agent/`, `src/state/`, `src/t3/`,
//      `src/launch/` or `src/github-app/`; `import type` passes.
//   4. cross-unit-cycle: no cycle of static value imports spans two units (`src`, `packages/hub`, `packages/agent`, `packages/core`,
//      `packages/contracts`). A dynamic `import()` is a lazy edge and does not count.
//   5. src-root-cap: the `.ts`/`.tsx` files directly in `src/` never exceed `SRC_ROOT_CAP`; new code goes into a module folder.
// Pre-existing violations sit in `BASELINE` below, each with a reason. The baseline can only shrink: an entry that no longer matches a
// violation fails the run, so a fix deletes its entry in the same PR. Run: `node --experimental-strip-types --no-warnings
// scripts/lint-boundaries.ts` (cwd is the repo root). `--src-root-cap <n>` overrides the cap and `--no-baseline` ignores `BASELINE`
// (used by `tests/unit/lint-boundaries.test.ts`); `--list` prints every violation key, for filling the baseline.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, relative, sep } from 'node:path'
import { parseSync } from 'oxc-parser'

const SRC = 'src'
const PACKAGES = 'packages'

/** `.ts`/`.tsx` files directly in `src/`: the entry and build files (`cli.ts`, `entrypoint.ts`, `version.ts`, `build-id.ts`, `build-minify.ts`). New code goes into a module folder. */
const SRC_ROOT_CAP = 5

/** Pre-existing violations: `rule|<file>|<target>` keys, each with the reason it still stands. Delete an entry when its violation is fixed. Empty since Wave 6C. */
const BASELINE: Record<string, string> = {}

const CORE_FORBIDDEN = [
  'packages/hub/',
  'packages/agent/',
  'src/page/',
  'src/adapters/',
  'src/cli/',
  'src/frame/',
  'src/sandbox/',
  'src/onboard/',
  'src/hooks/',
  'src/producer/',
  'src/config/',
  'src/provider-profile.ts',
]
/** `packages/core/src/` may reach into `src/` only through these. */
const PACKAGE_CORE_SRC_ALLOWED = ['src/core/', 'src/ports/', 'src/util/']
const NODE_IO = new Set(['fs', 'fs/promises', 'child_process', 'sqlite', 'http', 'https', 'net'])
const PAGE_VALUE_FORBIDDEN = ['packages/hub/', 'packages/agent/', 'src/state/', 'src/t3/', 'src/launch/', 'src/github-app/']

interface Node {
  type: string
  start: number
  [key: string]: unknown
}

interface Edge {
  specifier: string
  /** The resolved repo-relative file for a relative or `@docketship/*` specifier; the bare specifier otherwise. */
  target: string
  internal: boolean
  kind: 'value' | 'type'
  /** A dynamic `import()` loads lazily, so it never forms a cycle. */
  dynamic: boolean
  offset: number
}

interface Violation {
  rule: string
  file: string
  offset: number
  target: string
  message: string
}

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'
const posix = (path: string): string => path.split(sep).join('/')

function sourceFiles(dir: string): string[] {
  const files: string[] = []
  const entries = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...sourceFiles(path))
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(path)
  }
  return files.sort()
}

/** The raw import edges a file declares: static imports, `export ... from`, and `import('literal')`. */
function rawImports(path: string, text: string): { specifier: string; kind: 'value' | 'type'; dynamic: boolean; offset: number }[] {
  const parsed = parseSync(path, text, { lang: path.endsWith('.tsx') ? 'tsx' : 'ts', sourceType: 'module' })
  const found: { specifier: string; kind: 'value' | 'type'; dynamic: boolean; offset: number }[] = []
  const literal = (source: unknown): string | undefined => (isNode(source) && source.type === 'Literal' && typeof source.value === 'string' ? source.value : undefined)
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (!isNode(value)) return
    switch (value.type) {
      case 'ImportDeclaration': {
        const specifiers = value.specifiers as Node[]
        const typeOnly = value.importKind === 'type' || (specifiers.length > 0 && specifiers.every((specifier) => specifier.importKind === 'type'))
        const specifier = literal(value.source)
        if (specifier !== undefined) found.push({ specifier, kind: typeOnly ? 'type' : 'value', dynamic: false, offset: value.start })
        return
      }
      case 'ExportAllDeclaration':
      case 'ExportNamedDeclaration': {
        const specifier = literal(value.source)
        if (specifier !== undefined) {
          const specifiers = (value.specifiers as Node[] | undefined) ?? []
          const typeOnly = value.exportKind === 'type' || (specifiers.length > 0 && specifiers.every((item) => item.exportKind === 'type'))
          found.push({ specifier, kind: typeOnly ? 'type' : 'value', dynamic: false, offset: value.start })
        }
        break
      }
      case 'ImportExpression': {
        const specifier = literal(value.source)
        if (specifier !== undefined) found.push({ specifier, kind: 'value', dynamic: true, offset: value.start })
        break
      }
      case 'TSImportType': {
        // `typeof import('x')` and `import('x').T` in a type position: a type edge.
        const argument = value.argument as Node | undefined
        const specifier = literal(isNode(argument) && argument.type === 'TSLiteralType' ? argument.literal : argument)
        if (specifier !== undefined) found.push({ specifier, kind: 'type', dynamic: false, offset: value.start })
        break
      }
    }
    for (const key of Object.keys(value)) {
      if (key === 'type' || key === 'start' || key === 'end') continue
      const child = value[key]
      if (typeof child === 'object' && child !== null) walk(child)
    }
  }
  if (parsed.errors.length === 0) walk(parsed.program)
  return found
}

/** Resolves a relative or `@docketship/<pkg>` specifier to a known repo-relative file, or undefined when it names no source file. */
function resolveInternal(from: string, specifier: string, known: ReadonlySet<string>): string | undefined {
  let base: string
  if (specifier.startsWith('.')) base = posix(normalize(join(dirname(from), specifier)))
  else if (specifier.startsWith('@docketship/')) base = `${PACKAGES}/${specifier.slice('@docketship/'.length)}/src/index`
  else return undefined
  const stem = base.replace(/\.(m|c)?jsx?$/, '').replace(/\.tsx?$/, '')
  for (const candidate of [`${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`, `${stem}/index.tsx`, base]) if (known.has(candidate)) return candidate
  return undefined
}

function unitOf(file: string): string {
  const match = /^packages\/([^/]+)\//.exec(file)
  return match === null ? SRC : `${PACKAGES}/${match[1]}`
}

const lineAndColumn = (text: string, offset: number): string => {
  const before = text.slice(0, offset)
  return `${before.split('\n').length}:${offset - before.lastIndexOf('\n')}`
}

/** Tarjan's strongly connected components over `graph`; every component with more than one node is a cycle. */
function cycles(graph: ReadonlyMap<string, string[]>): string[][] {
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const found: string[][] = []
  let counter = 0
  const connect = (root: string): void => {
    // Iterative to survive a 500-file component without a deep call stack.
    const work: { node: string; next: number }[] = [{ node: root, next: 0 }]
    index.set(root, counter)
    low.set(root, counter)
    counter += 1
    stack.push(root)
    onStack.add(root)
    while (work.length > 0) {
      const frame = work[work.length - 1]!
      const edges = graph.get(frame.node) ?? []
      if (frame.next < edges.length) {
        const to = edges[frame.next]!
        frame.next += 1
        if (!index.has(to)) {
          index.set(to, counter)
          low.set(to, counter)
          counter += 1
          stack.push(to)
          onStack.add(to)
          work.push({ node: to, next: 0 })
        } else if (onStack.has(to)) low.set(frame.node, Math.min(low.get(frame.node)!, index.get(to)!))
        continue
      }
      work.pop()
      const parent = work[work.length - 1]
      if (parent !== undefined) low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!))
      if (low.get(frame.node) === index.get(frame.node)) {
        const component: string[] = []
        let member: string
        do {
          member = stack.pop()!
          onStack.delete(member)
          component.push(member)
        } while (member !== frame.node)
        if (component.length > 1) found.push(component.sort())
      }
    }
  }
  for (const node of [...graph.keys()].sort()) if (!index.has(node)) connect(node)
  return found
}

const startsWithAny = (file: string, prefixes: readonly string[]): string | undefined => prefixes.find((prefix) => (prefix.endsWith('/') ? file.startsWith(prefix) : file === prefix))

function lintProject(cwd: string, options: { srcRootCap: number; useBaseline: boolean }): { violations: Violation[]; texts: Map<string, string>; stale: string[] } {
  const files: string[] = []
  for (const file of sourceFiles(join(cwd, SRC))) files.push(posix(relative(cwd, file)))
  const packagesRoot = join(cwd, PACKAGES)
  const names = existsSync(packagesRoot) ? readdirSync(packagesRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : []
  for (const name of names) for (const file of sourceFiles(join(packagesRoot, name, 'src'))) files.push(posix(relative(cwd, file)))
  const known = new Set(files)

  const texts = new Map<string, string>()
  const edges = new Map<string, Edge[]>()
  for (const file of files) {
    const text = readFileSync(join(cwd, file), 'utf8')
    texts.set(file, text)
    edges.set(
      file,
      rawImports(file, text).map((raw) => {
        const resolved = resolveInternal(file, raw.specifier, known)
        return { specifier: raw.specifier, target: resolved ?? raw.specifier, internal: resolved !== undefined, kind: raw.kind, dynamic: raw.dynamic, offset: raw.offset }
      }),
    )
  }

  const violations: Violation[] = []
  const add = (rule: string, file: string, offset: number, target: string, message: string): void => {
    violations.push({ rule, file, offset, target, message })
  }

  for (const file of files) {
    for (const edge of edges.get(file) ?? []) {
      const nodeModule = edge.specifier.startsWith('node:') ? edge.specifier.slice('node:'.length) : edge.specifier
      if (file.startsWith('packages/contracts/src/') && edge.internal && !edge.target.startsWith('packages/contracts/src/')) add('contracts-isolated', file, edge.offset, edge.target, `contracts imports internal file ${edge.target}; contracts depends on external packages only`)
      if (file.startsWith('packages/markdown/src/') && edge.internal && !edge.target.startsWith('packages/markdown/src/')) add('markdown-isolated', file, edge.offset, edge.target, `markdown imports internal file ${edge.target}; markdown depends on external packages only`)
      const inCore = file.startsWith('src/core/') || file.startsWith('packages/core/src/')
      if (inCore) {
        const forbidden = edge.internal ? startsWithAny(edge.target, CORE_FORBIDDEN) : undefined
        if (forbidden !== undefined) add('core-purity', file, edge.offset, edge.target, `core imports ${edge.target} (${forbidden}); core stays below it, so move the shared type or value into core`)
        if (edge.kind === 'value' && NODE_IO.has(nodeModule)) add('core-purity', file, edge.offset, edge.specifier, `core loads Node I/O module ${edge.specifier}; put the I/O in src/adapters/ behind a port`)
        if (file.startsWith('packages/core/src/') && edge.internal && edge.target.startsWith('src/') && startsWithAny(edge.target, PACKAGE_CORE_SRC_ALLOWED) === undefined && forbidden === undefined) {
          add('core-purity', file, edge.offset, edge.target, `packages/core imports ${edge.target}; packages/core reaches src/ only through src/core/, src/ports/ and src/util/`)
        }
      }
      if (file.startsWith('src/page/') && edge.kind === 'value' && edge.internal) {
        const forbidden = startsWithAny(edge.target, PAGE_VALUE_FORBIDDEN)
        if (forbidden !== undefined) add('page-values', file, edge.offset, edge.target, `page loads a runtime value from ${edge.target} (${forbidden}); import a type, or take the value through the hub API`)
      }
    }
  }

  // Rule 4: file-level cycles of static value imports that span two units.
  const graph = new Map<string, string[]>()
  for (const file of files) {
    const out = new Set<string>()
    for (const edge of edges.get(file) ?? []) if (edge.internal && edge.kind === 'value' && !edge.dynamic && edge.target !== file) out.add(edge.target)
    graph.set(file, [...out].sort())
  }
  for (const component of cycles(graph)) {
    const units = new Set(component.map(unitOf))
    if (units.size < 2) continue
    const first = component[0]!
    add('cross-unit-cycle', first, 0, component.join(','), `value-import cycle across ${[...units].sort().join(' <-> ')} through ${component.length} files: ${component.slice(0, 6).join(', ')}${component.length > 6 ? ', ...' : ''}`)
  }

  const rootFiles = files.filter((file) => file.split('/').length === 2 && file.startsWith('src/'))
  if (rootFiles.length > options.srcRootCap) {
    add('src-root-cap', 'src', 0, String(rootFiles.length), `src/ holds ${rootFiles.length} root files, over the cap of ${options.srcRootCap}; put new code in a module folder`)
  }

  if (!options.useBaseline) return { violations, texts, stale: [] }
  const key = (violation: Violation): string => `${violation.rule}|${violation.file}|${violation.target}`
  const live = new Set(violations.map(key))
  const stale = Object.keys(BASELINE).filter((entry) => !live.has(entry))
  return { violations: violations.filter((violation) => !(key(violation) in BASELINE)), texts, stale }
}

const args = process.argv.slice(2)
const capIndex = args.indexOf('--src-root-cap')
const srcRootCap = capIndex >= 0 ? Number(args[capIndex + 1]) : SRC_ROOT_CAP
const listOnly = args.includes('--list')
const { violations, texts, stale } = lintProject(process.cwd(), { srcRootCap, useBaseline: !args.includes('--no-baseline') && !listOnly })
if (listOnly) {
  for (const violation of violations) console.log(`${violation.rule}|${violation.file}|${violation.target}`)
} else {
  for (const violation of violations) {
    const text = texts.get(violation.file)
    const where = text === undefined || violation.offset === 0 ? `${violation.file}:1:1` : `${violation.file}:${lineAndColumn(text, violation.offset)}`
    console.log(`${where} [${violation.rule}] ${violation.message}`)
  }
  for (const entry of stale) console.log(`scripts/lint-boundaries.ts [stale-baseline] ${entry} is no longer a violation; delete it from BASELINE`)
  const failures = violations.length + stale.length
  if (failures > 0) {
    console.error(`lint-boundaries: ${failures} finding${failures === 1 ? '' : 's'} (module layering, see the header of scripts/lint-boundaries.ts)`)
    process.exitCode = 1
  }
}
