// docketship#1072: reads which records the code stores (StateStore keys, picker.db tables, state files) and which records reqts/state-table.md lists,
// so the guard test can fail on a record the table does not name. Parses with Vite's oxc parser (TypeScript 7 ships no JS parser API), so comments
// and type annotations never count.
import { parseSync } from 'vite'

export type RecordKind = 'store' | 'table' | 'file'

export interface FoundRecord {
  kind: RecordKind
  /** The name as the code spells it, with each `${expr}` written as `<expr>`. */
  name: string
  /** `path:line` of the literal or call that names it. */
  at: string
}

export interface SourceScan {
  found: FoundRecord[]
  /** `path:line call(arg)` of a store call whose key the scan cannot read; the guard fails on each one. */
  unresolved: string[]
  /** The text of every string and template literal in the scanned files, for the table's reverse check. */
  literals: Set<string>
}

export interface SourceFile {
  path: string
  text: string
}

// StateStore methods whose first argument is a key, record set, log or lease name. These names are unique to the store interfaces.
const STORE_METHODS = new Set(['putRecords', 'deleteRecords', 'getRecords', 'getAllRecords', 'setIfAbsent', 'claimLease', 'renewLease', 'releaseLease', 'readAfter', 'lastCursor', 'firstCursor'])
// Methods a Map, Set or array also has; a call counts only when its receiver is named `store` or `...Store`.
const SHARED_NAME_METHODS = new Set(['get', 'set', 'delete', 'append'])
const STORE_RECEIVER = /(?:^|\.)\w*[sS]tore$/
// Tested against the name with each `${expr}` read as `*`, so `bridge-${hash(...)}.lock` counts.
const STATE_FILE = /^[A-Za-z0-9._*-]*[A-Za-z0-9_*-]\.(?:json|jsonl|db|sqlite|log|lock|pid)$/
const CREATE_TABLE = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)/gi
// Type-only syntax: a string in a type (`type Kind = 'a.json'`) names no stored record.
const SKIPPED_KEYS = new Set(['typeAnnotation', 'returnType', 'typeParameters', 'typeArguments', 'superTypeArguments'])
const SKIPPED_TYPES = new Set(['ImportDeclaration', 'ExportAllDeclaration', 'ImportExpression', 'TSTypeAliasDeclaration', 'TSInterfaceDeclaration', 'TSModuleDeclaration', 'TSDeclareFunction', 'TSImportType'])

/** `${a}` and `<a>` both read as one wildcard, so `gh:${lowerRepo}:issues` matches the table's `gh:<repo>:issues`. */
export function normalizeName(name: string): string {
  return name.replace(/<[^>]*>/g, '*')
}

// The oxc AST is ESTree-shaped JSON; these are the few fields the scan reads.
interface Node {
  type: string
  start: number
  end: number
  [field: string]: unknown
}

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'

function children(node: Node): Node[] {
  const out: Node[] = []
  for (const [key, value] of Object.entries(node)) {
    if (SKIPPED_KEYS.has(key)) continue
    if (Array.isArray(value)) for (const item of value) if (isNode(item)) out.push(item)
    if (isNode(value)) out.push(value)
  }
  return out
}

/**
 * A name in scope. `init` is its initializer or default value. A parameter also records its function's name and position (and, inside a
 * destructured parameter, its property), so the scan can read the value each call in the same file passes.
 */
type Binding = { init: Node | null; parameter?: { fn: string | null; index: number; property: string | null } }
type Scope = Map<string, Binding>

const isFunctionNode = (node: Node | null | undefined): boolean => node != null && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression')

/** Adds each name a binding pattern declares; `init` is the default or initializer that names its value, when there is one. */
function bindPattern(scope: Scope, pattern: Node | undefined, init: Node | null, parameter?: Binding['parameter']): void {
  if (pattern === undefined) return
  if (pattern.type === 'Identifier') scope.set(pattern.name as string, { init, ...(parameter === undefined ? {} : { parameter }) })
  else if (pattern.type === 'AssignmentPattern') bindPattern(scope, pattern.left as Node, pattern.right as Node, parameter)
  else if (pattern.type === 'ObjectPattern')
    for (const property of pattern.properties as Node[]) {
      const key = isNode(property.key) && property.computed !== true ? ((property.key.name ?? property.key.value) as string) : null
      const inner = parameter === undefined ? undefined : { ...parameter, property: parameter.property ?? key }
      bindPattern(scope, (property.type === 'RestElement' ? property.argument : property.value) as Node, null, inner)
    }
  else if (pattern.type === 'ArrayPattern') for (const element of pattern.elements as Array<Node | null>) bindPattern(scope, element ?? undefined, null, parameter === undefined ? undefined : { ...parameter, fn: null })
  else if (pattern.type === 'RestElement') bindPattern(scope, pattern.argument as Node, null, parameter === undefined ? undefined : { ...parameter, fn: null })
  else if (pattern.type === 'TSParameterProperty') bindPattern(scope, pattern.parameter as Node, null, parameter)
}

/** The scope a function, block or program opens: its parameters, its `const`/`let`/`var` declarations and its function declarations. */
function scopeOf(node: Node, names: WeakMap<Node, string>): Scope | null {
  const scope: Scope = new Map()
  const isFunction = isFunctionNode(node)
  if (isFunction) {
    const fn = names.get(node) ?? (isNode(node.id) ? (node.id.name as string) : null)
    ;(node.params as Node[]).forEach((parameter, index) => bindPattern(scope, parameter, null, { fn, index, property: null }))
  }
  const statements = node.type === 'Program' || node.type === 'BlockStatement' || node.type === 'StaticBlock' ? (node.body as Node[]) : null
  if (statements === null) return isFunction ? scope : null
  for (const raw of statements) {
    const statement = raw.type === 'ExportNamedDeclaration' && isNode(raw.declaration) ? raw.declaration : raw
    if (statement.type === 'VariableDeclaration')
      for (const declarator of statement.declarations as Node[]) {
        const init = (declarator.init as Node | null) ?? null
        if (init !== null && isFunctionNode(init) && isNode(declarator.id) && declarator.id.type === 'Identifier') names.set(init, declarator.id.name as string)
        bindPattern(scope, declarator.id as Node, init)
      }
    if (statement.type === 'FunctionDeclaration' && isNode(statement.id)) scope.set(statement.id.name as string, { init: statement })
  }
  return scope
}

function lookup(scopes: Scope[], name: string): Binding | undefined {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const binding = scopes[i]?.get(name)
    if (binding !== undefined) return binding
  }
  return undefined
}

// A call whose key the scan cannot read (a loop variable, a forwarded parameter) names its records in a `// state-key: a, b` comment at the end of its line or on a comment line above it.
const STATE_KEY_COMMENT = /\/\/\s*state-key:\s*(.+?)\s*$/

/** The string each `export const NAME = '...'` gives, across every file, so a key imported from another file reads. A name two files export with different values stays unreadable. */
function exportedStrings(files: SourceFile[]): Map<string, Set<string>> {
  const exported = new Map<string, Set<string>>()
  for (const { text } of files)
    for (const match of text.matchAll(/^export const (\w+)(?::[^=\n]+)?\s*=\s*(['"])([^'"\n]*)\2/gm)) exported.set(match[1] ?? '', (exported.get(match[1] ?? '') ?? new Set<string>()).add(match[3] ?? ''))
  return exported
}

export function scanSources(files: SourceFile[]): SourceScan {
  const found: FoundRecord[] = []
  const unresolved: string[] = []
  const literals = new Set<string>()
  const exported = exportedStrings(files)
  for (const { path, text } of files) {
    const functionNames = new WeakMap<Node, string>()
    // Calls of a named function in this file, with the scopes at each call, so a key parameter reads the value each call passes.
    const callsByName = new Map<string, Array<{ args: Node[]; scopes: Scope[] }>>()
    const keyUses: Array<{ call: Node; callee: Node; key: Node; scopes: Scope[] }> = []
    const parsed = parseSync(path, text, { lang: path.endsWith('.tsx') ? 'tsx' : 'ts' })
    if (parsed.errors.length > 0) throw new Error(`${path}: the state-table scan cannot parse this file: ${parsed.errors[0]?.message ?? 'unknown error'}`)
    const lineStarts = [0]
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1)
    const at = (node: Node): string => {
      let line = 0
      while (line + 1 < lineStarts.length && (lineStarts[line + 1] ?? Infinity) <= node.start) line++
      return `${path}:${line + 1}`
    }
    const source = (node: Node): string => text.slice(node.start, node.end)
    const literalText = (node: Node): string | null => {
      if (node.type === 'Literal' && typeof node.value === 'string') return node.value
      if (node.type !== 'TemplateLiteral') return null
      const quasis = node.quasis as Array<{ value: { cooked: string | null; raw: string } }>
      const expressions = node.expressions as Node[]
      // An expression's own `<` and `>` (a comparison, an arrow) are dropped, so `<...>` always spans exactly one expression.
      return quasis.map((quasi, i) => (i === 0 ? '' : `<${source(expressions[i - 1] as Node).replace(/[<>]/g, '')}>`) + (quasi.value.cooked ?? quasi.value.raw)).join('')
    }
    /** The names `expr` can evaluate to, or null when the scan cannot read them (a parameter with no default, a property, an import). */
    const namesOf = (expr: Node, scopes: Scope[], depth = 0): string[] | null => {
      if (depth > 8) return null
      const literal = literalText(expr)
      if (literal !== null) return [literal]
      if (expr.type === 'TSAsExpression' || expr.type === 'TSSatisfiesExpression' || expr.type === 'TSNonNullExpression' || expr.type === 'ParenthesizedExpression') return namesOf(expr.expression as Node, scopes, depth + 1)
      if (expr.type === 'ConditionalExpression') {
        const whenTrue = namesOf(expr.consequent as Node, scopes, depth + 1)
        const whenFalse = namesOf(expr.alternate as Node, scopes, depth + 1)
        return whenTrue === null || whenFalse === null ? null : [...whenTrue, ...whenFalse]
      }
      if (expr.type === 'Identifier') {
        const binding = lookup(scopes, expr.name as string)
        if (binding === undefined) {
          const imported = exported.get(expr.name as string)
          return imported?.size === 1 ? [...imported] : null
        }
        if (binding.parameter === undefined) return binding.init === null ? null : namesOf(binding.init, scopes, depth + 1)
        // A parameter: its default, plus what each call in this file passes. No default and no call here leaves it unreadable.
        const { fn, index, property } = binding.parameter
        const values: Array<{ expr: Node; scopes: Scope[] }> = binding.init === null ? [] : [{ expr: binding.init, scopes }]
        for (const call of fn === null ? [] : (callsByName.get(fn) ?? [])) {
          const arg = call.args[index]
          if (arg === undefined) continue
          if (property === null) values.push({ expr: arg, scopes: call.scopes })
          else if (arg.type === 'ObjectExpression') {
            const named = (arg.properties as Node[]).find((entry) => entry.type === 'Property' && isNode(entry.key) && (entry.key.name ?? entry.key.value) === property)
            if (named !== undefined) values.push({ expr: named.value as Node, scopes: call.scopes })
          } else return null
        }
        if (values.length === 0) return null
        const names = values.map((value) => namesOf(value.expr, value.scopes, depth + 1))
        return names.some((list) => list === null) ? null : names.flatMap((list) => list ?? [])
      }
      if (expr.type === 'CallExpression' && isNode(expr.callee) && expr.callee.type === 'Identifier') {
        const fn = lookup(scopes, expr.callee.name as string)?.init
        if (fn == null) return null
        const body = fn.body as Node | undefined
        if (fn.type === 'ArrowFunctionExpression' && body !== undefined && body.type !== 'BlockStatement') return namesOf(body, scopes, depth + 1)
        const returned = body?.type === 'BlockStatement' ? (body.body as Node[]).find((statement) => statement.type === 'ReturnStatement')?.argument : undefined
        return isNode(returned) ? namesOf(returned, scopes, depth + 1) : null
      }
      return null
    }
    const visit = (node: Node, scopes: Scope[]): void => {
      if (SKIPPED_TYPES.has(node.type)) return
      const scope = scopeOf(node, functionNames)
      const inner = scope === null ? scopes : [...scopes, scope]
      const literal = literalText(node)
      if (literal !== null) {
        literals.add(literal)
        if (STATE_FILE.test(normalizeName(literal))) found.push({ kind: 'file', name: literal, at: at(node) })
        for (const match of literal.matchAll(CREATE_TABLE)) found.push({ kind: 'table', name: match[1] ?? '', at: at(node) })
      }
      const callee = node.type === 'CallExpression' && isNode(node.callee) ? node.callee : null
      if (callee !== null && callee.type === 'Identifier') callsByName.set(callee.name as string, [...(callsByName.get(callee.name as string) ?? []), { args: node.arguments as Node[], scopes: inner }])
      if (callee !== null && callee.type === 'MemberExpression' && callee.computed === false && isNode(callee.property) && isNode(callee.object)) {
        const method = callee.property.name as string
        const isStoreCall = STORE_METHODS.has(method) || (SHARED_NAME_METHODS.has(method) && STORE_RECEIVER.test(source(callee.object)))
        const [key] = node.arguments as Node[]
        // A Map-style `store.set({...})` on another store type passes no key; only an identifier, literal, call or conditional can name one.
        const canNameKey = key !== undefined && (key.type === 'Identifier' || key.type === 'CallExpression' || key.type === 'ConditionalExpression' || literalText(key) !== null)
        if (isStoreCall && key !== undefined && canNameKey) keyUses.push({ call: node, callee, key, scopes: inner })
      }
      for (const child of children(node)) visit(child, inner)
    }
    visit(parsed.program as unknown as Node, [])
    // Keys resolve after the walk, so a parameter can read calls that appear later in the file.
    const lines = text.split('\n')
    for (const use of keyUses) {
      const line = Number(at(use.call).split(':').pop()) - 1
      const above = /^\s*\/\//.test(lines[line - 1] ?? '') ? lines[line - 1] : undefined
      const commented = [lines[line], above].map((candidate) => STATE_KEY_COMMENT.exec(candidate ?? '')?.[1]).find((list) => list !== undefined)
      const names = commented === undefined ? namesOf(use.key, use.scopes) : commented.split(',').map((name) => name.trim())
      if (names === null) unresolved.push(`${at(use.call)} ${source(use.callee)}(${source(use.key)})`)
      else for (const name of names) found.push({ kind: 'store', name, at: at(use.call) })
    }
  }
  return { found, unresolved, literals }
}

export interface TableRow {
  name: string
  kind: string
  home: string
  class: string
  today: string
  cells: string[]
}

/** Every row of every markdown table in `markdown` whose first cell is a backticked name. */
export function readStateTable(markdown: string): TableRow[] {
  const rows: TableRow[] = []
  let header: string[] | null = null
  for (const line of markdown.split('\n')) {
    if (!line.trimStart().startsWith('|')) {
      header = null
      continue
    }
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim())
    if (header === null) {
      header = cells.map((cell) => cell.toLowerCase())
      continue
    }
    if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue
    const name = /^`([^`]+)`$/.exec(cells[0] ?? '')?.[1]
    if (name === undefined) continue
    const column = header
    const cell = (title: string): string => (column.indexOf(title) === -1 ? '' : (cells[column.indexOf(title)] ?? '').replace(/`/g, ''))
    rows.push({ name, kind: cell('kind'), home: cell('home'), class: cell('class'), today: cell('today'), cells })
  }
  return rows
}

/** The table kinds a found record of each kind may match. */
export const TABLE_KINDS: Record<RecordKind, string[]> = { store: ['key', 'record set', 'log', 'lease'], table: ['picker.db table'], file: ['file', 'read only'] }

/** Each found record that no table row of a matching kind names, one per name. */
export function unlistedRecords(found: FoundRecord[], rows: TableRow[]): FoundRecord[] {
  const listed = (record: FoundRecord): boolean => rows.some((row) => TABLE_KINDS[record.kind].includes(row.kind) && normalizeName(row.name) === normalizeName(record.name))
  const seen = new Set<string>()
  return found.filter((record) => {
    const id = `${record.kind}:${normalizeName(record.name)}`
    if (seen.has(id) || listed(record)) return false
    seen.add(id)
    return true
  })
}
