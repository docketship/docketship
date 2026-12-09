// #1069: production code reaches outside systems only through the ports (`src/ports/`), whose real implementations live in
// `src/adapters/`. This lint fails, naming `file:line:column`, on direct I/O anywhere else under `src/`: a `process.env` read, a
// `Date.now()` call, a zero-argument `new Date()`, a value import or require of `child_process` or `node:sqlite`, and a read of the
// global `fetch`. `new Date(value)` parses a value, `import type` loads nothing, and a parameter or variable named `fetch` is a
// local binding, so none of those fail. Run: `pnpm lint` (cwd is the repo root; the source root is `src`).
// #3131: one more rule, floating-finally, covers `src/` (adapters included) and `packages/*/src/`. It fails on a statement that drops the
// promise a `.finally()` returns (`void p.finally(f)`, `p.finally(f)`), since that promise rejects again when `p` rejects and Node exits
// on a rejection nobody handles. A `.finally()` whose result is returned, awaited, assigned or chained into `.catch` does not fail.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { parseSync, visitorKeys } from 'oxc-parser'

const SOURCE_ROOT = 'src'
const PACKAGES_DIR = 'packages'
const ADAPTERS_DIR = join(SOURCE_ROOT, 'adapters')
const BANNED_MODULES = new Set(['child_process', 'node:child_process', 'node:sqlite'])

interface Node {
  type: string
  start: number
  end: number
  [key: string]: unknown
}

interface Finding {
  offset: number
  message: string
}

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'

const nameOf = (node: unknown): string | undefined => (isNode(node) && node.type === 'Identifier' ? (node.name as string) : undefined)

/** A member's property name: `a.b` and `a['b']` both give `b`. */
function propertyName(member: Node): string | undefined {
  const property = member.property as Node
  if (member.computed !== true) return nameOf(property)
  return property.type === 'Literal' && typeof property.value === 'string' ? property.value : undefined
}

/** Keys that hold types only. A type annotation names `fetch` or `Date` without reading them. */
const TYPE_KEYS = new Set(['typeAnnotation', 'returnType', 'typeParameters', 'typeArguments', 'superTypeArguments', 'implements'])
const TYPE_ONLY_NODES = new Set(['TSInterfaceDeclaration', 'TSTypeAliasDeclaration', 'TSDeclareFunction', 'TSModuleDeclaration', 'TSImportType'])

/** The names a binding pattern declares (`a`, `{ a, b: c }`, `[a, ...b]`, `a = 1`). */
function boundNames(pattern: unknown, into: Set<string>): void {
  if (!isNode(pattern)) return
  switch (pattern.type) {
    case 'Identifier':
      into.add(pattern.name as string)
      return
    case 'ObjectPattern':
      for (const property of pattern.properties as Node[]) boundNames(property.type === 'RestElement' ? property.argument : property.value, into)
      return
    case 'ArrayPattern':
      for (const element of pattern.elements as unknown[]) boundNames(element, into)
      return
    case 'RestElement':
      boundNames(pattern.argument, into)
      return
    case 'AssignmentPattern':
      boundNames(pattern.left, into)
      return
    case 'TSParameterProperty':
      boundNames(pattern.parameter, into)
  }
}

/** The names a block or program body declares directly (functions, classes, variables, imports, enums). */
function declaredNames(statements: unknown[], into: Set<string>): void {
  for (const raw of statements) {
    let statement = raw
    if (isNode(statement) && (statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration') && isNode(statement.declaration)) statement = statement.declaration
    if (!isNode(statement)) continue
    if (statement.type === 'VariableDeclaration') for (const declarator of statement.declarations as Node[]) boundNames(declarator.id, into)
    else if (statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration' || statement.type === 'TSEnumDeclaration') {
      const name = nameOf(statement.id)
      if (name !== undefined) into.add(name)
    } else if (statement.type === 'ImportDeclaration') for (const specifier of statement.specifiers as Node[]) into.add(nameOf(specifier.local) as string)
  }
}

/** Strips parentheses and optional-chain wrappers: `(a?.b())` gives the call `a?.b()`. */
function unwrap(value: unknown): unknown {
  let node = value
  while (isNode(node) && (node.type === 'ParenthesizedExpression' || node.type === 'ChainExpression')) node = node.expression
  return node
}

/** Whether an expression is a call whose outermost method is `.finally(...)`. */
function isFinallyCall(value: unknown): boolean {
  const node = unwrap(value)
  if (!isNode(node) || node.type !== 'CallExpression') return false
  const callee = unwrap(node.callee)
  return isNode(callee) && callee.type === 'MemberExpression' && propertyName(callee) === 'finally'
}

const FLOATING_FINALLY = 'drops the promise .finally() returns, which rejects again when its source rejects and exits Node; return or await it, or end the chain in .catch'

// `ioRules` is false under `packages/<name>/src/` and `src/adapters/`: the floating-finally rule covers them and the I/O rules do not.
function lintSource(path: string, text: string, ioRules: boolean): Finding[] {
  const parsed = parseSync(path, text, { lang: path.endsWith('.tsx') ? 'tsx' : 'ts', sourceType: 'module' })
  if (parsed.errors.length > 0) return [{ offset: 0, message: `does not parse: ${parsed.errors[0]!.message}` }]
  const findings: Finding[] = []
  const floating = (node: Node, expression: unknown): void => {
    if (isFinallyCall(expression)) findings.push({ offset: node.start, message: FLOATING_FINALLY })
  }
  const scopes: Set<string>[] = []
  const shadowed = (name: string): boolean => scopes.some((scope) => scope.has(name))
  const banModule = (node: Node, source: unknown): void => {
    if (ioRules && isNode(source) && source.type === 'Literal' && typeof source.value === 'string' && BANNED_MODULES.has(source.value)) findings.push({ offset: node.start, message: `imports ${source.value}` })
  }

  const visitChildren = (node: Node, skip: ReadonlySet<string> = new Set()): void => {
    for (const key of visitorKeys[node.type] ?? []) {
      if (TYPE_KEYS.has(key) || skip.has(key)) continue
      const child = node[key]
      if (Array.isArray(child)) for (const item of child) visit(item, node, key)
      else visit(child, node, key)
    }
  }

  /** The defaults and computed keys of a binding pattern are expressions; its names are not. */
  const visitPattern = (pattern: unknown): void => {
    if (!isNode(pattern)) return
    if (pattern.type === 'AssignmentPattern') {
      visitPattern(pattern.left)
      visit(pattern.right, pattern, 'right')
    } else if (pattern.type === 'ObjectPattern') {
      for (const property of pattern.properties as Node[]) {
        if (property.type === 'RestElement') visitPattern(property.argument)
        else {
          if (property.computed === true) visit(property.key, property, 'key')
          visitPattern(property.value)
        }
      }
    } else if (pattern.type === 'ArrayPattern') for (const element of pattern.elements as unknown[]) visitPattern(element)
    else if (pattern.type === 'RestElement') visitPattern(pattern.argument)
    else if (pattern.type === 'TSParameterProperty') visitPattern(pattern.parameter)
    else if (pattern.type !== 'Identifier') visit(pattern, undefined, undefined)
  }

  const withScope = (names: Set<string>, body: () => void): void => {
    scopes.push(names)
    try {
      body()
    } finally {
      scopes.pop()
    }
  }

  function visit(value: unknown, parent: Node | undefined, key: string | undefined): void {
    if (!isNode(value)) return
    const node = value
    if (TYPE_ONLY_NODES.has(node.type)) return
    switch (node.type) {
      case 'ExpressionStatement':
        floating(node, node.expression)
        break
      case 'UnaryExpression':
        if (node.operator === 'void') floating(node, node.argument)
        break
    }
    switch (node.type) {
      case 'ImportDeclaration': {
        // `import type { A }` and `import { type A }` load nothing; a bare `import 'm'` loads the module.
        const specifiers = node.specifiers as Node[]
        const loadsValue = node.importKind !== 'type' && (specifiers.length === 0 || specifiers.some((specifier) => specifier.importKind !== 'type'))
        if (loadsValue) banModule(node, node.source)
        return
      }
      case 'ExportAllDeclaration':
      case 'ExportNamedDeclaration':
        if (node.exportKind !== 'type' && node.source !== null && node.source !== undefined) banModule(node, node.source)
        visitChildren(node, new Set(['source', 'specifiers']))
        return
      case 'ImportExpression':
        banModule(node, node.source)
        break
      case 'CallExpression': {
        const callee = node.callee as Node
        const first = (node.arguments as unknown[])[0]
        if ((nameOf(callee) === 'require' && !shadowed('require')) || callee.type === 'CallExpression') banModule(node, first)
        if (ioRules && callee.type === 'MemberExpression' && nameOf(callee.object) === 'Date' && propertyName(callee) === 'now' && !shadowed('Date')) findings.push({ offset: node.start, message: 'calls Date.now(); read the Clock port' })
        break
      }
      case 'NewExpression':
        if (ioRules && nameOf(node.callee) === 'Date' && (node.arguments as unknown[]).length === 0 && !shadowed('Date')) findings.push({ offset: node.start, message: 'calls new Date() with no arguments; read the Clock port' })
        break
      case 'MemberExpression':
        if (ioRules && nameOf(node.object) === 'process' && propertyName(node) === 'env' && !shadowed('process')) {
          findings.push({ offset: node.start, message: 'reads process.env; read the Env port' })
          return
        }
        if (ioRules && nameOf(node.object) === 'globalThis' && propertyName(node) === 'fetch') {
          findings.push({ offset: node.start, message: 'reads the global fetch; use a port' })
          return
        }
        visit(node.object, node, 'object')
        if (node.computed === true) visit(node.property, node, 'property')
        return
      case 'Identifier':
        if (ioRules && node.name === 'fetch' && !shadowed('fetch') && parent !== undefined && isValueReference(parent, key)) findings.push({ offset: node.start, message: 'reads the global fetch; use a port' })
        return
      case 'Program':
      case 'BlockStatement':
      case 'StaticBlock': {
        const names = new Set<string>()
        declaredNames(node.body as unknown[], names)
        withScope(names, () => visitChildren(node))
        return
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const names = new Set<string>()
        if (node.type === 'FunctionExpression' && nameOf(node.id) !== undefined) names.add(nameOf(node.id) as string)
        for (const param of node.params as unknown[]) boundNames(param, names)
        withScope(names, () => {
          for (const param of node.params as unknown[]) visitPattern(param)
          visit(node.body, node, 'body')
        })
        return
      }
      case 'CatchClause': {
        const names = new Set<string>()
        boundNames(node.param, names)
        withScope(names, () => visit(node.body, node, 'body'))
        return
      }
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const names = new Set<string>()
        const head = node.type === 'ForStatement' ? node.init : node.left
        if (isNode(head) && head.type === 'VariableDeclaration') for (const declarator of head.declarations as Node[]) boundNames(declarator.id, names)
        withScope(names, () => visitChildren(node))
        return
      }
      case 'VariableDeclarator':
        visitPattern(node.id)
        visit(node.init, node, 'init')
        return
      case 'ClassDeclaration':
      case 'ClassExpression':
        visit(node.superClass, node, 'superClass')
        visit(node.body, node, 'body')
        return
    }
    visitChildren(node)
  }

  visit(parsed.program, undefined, undefined)
  return findings
}

/** Whether an `Identifier` under `parent[key]` reads a variable (rather than naming a property, a label or a declaration). */
function isValueReference(parent: Node, key: string | undefined): boolean {
  switch (parent.type) {
    case 'Property':
    case 'PropertyDefinition':
    case 'MethodDefinition':
    case 'AccessorProperty':
    case 'TSPropertySignature':
    case 'TSMethodSignature':
      return key !== 'key' || parent.computed === true
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return false
    case 'ExportSpecifier':
    case 'ImportSpecifier':
      return false
    case 'JSXAttribute':
      return key !== 'name'
    default:
      return true
  }
}

/** The files under `dir`; a directory that does not exist holds none. */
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

function lineAndColumn(text: string, offset: number): string {
  const before = text.slice(0, offset)
  const line = before.split('\n').length
  return `${line}:${offset - before.lastIndexOf('\n')}`
}

const cwd = process.cwd()
let failures = 0
const check = (file: string, ioRules: boolean): void => {
  const path = relative(cwd, file).split(sep).join('/')
  const text = readFileSync(file, 'utf8')
  for (const finding of lintSource(path, text, ioRules)) {
    failures += 1
    console.log(`${path}:${lineAndColumn(text, finding.offset)} ${finding.message}`)
  }
}
for (const file of sourceFiles(join(cwd, SOURCE_ROOT))) check(file, !relative(cwd, file).split(sep).join('/').startsWith(`${ADAPTERS_DIR.split(sep).join('/')}/`))
const packagesRoot = join(cwd, PACKAGES_DIR)
const packageNames = existsSync(packagesRoot) ? readdirSync(packagesRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : []
for (const name of packageNames) for (const file of sourceFiles(join(packagesRoot, name, 'src'))) check(file, false)
if (failures > 0) {
  console.error(`lint-io: ${failures} finding${failures === 1 ? '' : 's'} (direct I/O outside ${ADAPTERS_DIR}/, see reqts/ports-and-adapters.md; dropped .finally() promises, see #3131)`)
  process.exitCode = 1
}
