// #238 (epic #237): a regex over the complexity budget, or one that parses Markdown syntax, fails `pnpm lint` unless the baseline covers it.
// The budget: a pattern over 60 characters, 4 or more alternations (`|` outside a character class and not escaped), any lookaround,
// or 3 or more capture groups (plain and named). A pattern that parses Markdown syntax (a backtick or fence, a heading, a list marker,
// a link, an HTML comment, a table row, `**`) fails regardless of size, since the typed Markdown AST owns that job.
// Sites checked: regex literals and `RegExp(...)` / `new RegExp(...)` calls whose first argument is a string or a template with no
// substitutions, across `src/` and `packages/*/src/`. A dynamic `RegExp(variable)` has no source text to measure, so it passes.
// Baseline: `scripts/lint-regex-baseline.json` holds `entries` ({ file, hash, bucket, count }) keyed by file and pattern hash, not line,
// so moving code does not break the gate, and `allowlist`, a list of files that may hold any regex (the future Markdown AST module).
// A baseline entry that matches fewer sites than its `count` fails the run, so the baseline only shrinks.
// Corpus (#248): an allowlisted file needs `tests/unit/regex-corpus/<file name without extension>.test.ts`, holding a `describe`, `it` or `test`
// whose title starts with `positive` (a line the parser reads) and one that starts with `negative` (a look-alike it leaves alone).
// Run: `pnpm lint` (cwd is the repo root). `--list` prints one `file:line bucket` row per baselined site; `--update-baseline` rewrites
// the entries from the current sources, keeping the bucket of an entry that already exists and the allowlist.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, sep } from 'node:path'
import { parseSync, visitorKeys } from 'oxc-parser'

const SOURCE_ROOT = 'src'
const PACKAGES_DIR = 'packages'
const BASELINE_PATH = 'scripts/lint-regex-baseline.json'
const CORPUS_DIR = 'tests/unit/regex-corpus'
const MAX_LENGTH = 60
const MAX_ALTERNATIONS = 3
const MAX_GROUPS = 2

interface Node {
  type: string
  start: number
  end: number
  [key: string]: unknown
}

interface Site {
  file: string
  offset: number
  line: number
  column: number
  hash: string
  reasons: string[]
}

interface BaselineEntry {
  file: string
  hash: string
  bucket: string
  count: number
}

interface Baseline {
  allowlist: string[]
  entries: BaselineEntry[]
}

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'

interface Shape {
  alternations: number
  lookarounds: number
  groups: number
}

/** Counts the pipes, lookarounds and capture groups of a pattern source, skipping escapes and character classes. */
function shapeOf(pattern: string): Shape {
  const shape: Shape = { alternations: 0, lookarounds: 0, groups: 0 }
  let inClass = false
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === '\\') index += 1
    else if (inClass) inClass = char !== ']'
    else if (char === '[') inClass = true
    else if (char === '|') shape.alternations += 1
    else if (char === '(') {
      if (pattern[index + 1] !== '?') shape.groups += 1
      else if (pattern[index + 2] === '=' || pattern[index + 2] === '!') shape.lookarounds += 1
      else if (pattern[index + 2] === '<' && (pattern[index + 3] === '=' || pattern[index + 3] === '!')) shape.lookarounds += 1
      else if (pattern[index + 2] === '<') shape.groups += 1
    }
  }
  return shape
}

const LEADING_SPACE = String.raw`(?:\\s\*|\[ \\t\]\*| \{0,3\}| \*)?`
/** Pattern-source forms that parse Markdown. Each is tested against the pattern text, escapes included. */
const MARKDOWN_FORMS: readonly (readonly [string, RegExp])[] = [
  ['a backtick or code fence', /`|~~~/],
  ['a heading marker', new RegExp(String.raw`\^${LEADING_SPACE}#(?:\+|\{|\\s| )`)],
  ['a bullet marker', new RegExp(String.raw`\^${LEADING_SPACE}\[[-*+]{1,3}\](?:\+|\*|\?)?(?:\\s| )`)],
  ['a numbered-list marker', new RegExp(String.raw`\^${LEADING_SPACE}\\d\+\\?[.)](?:\\s| )`)],
  ['a link', /\\\]\\\(|\]\(/],
  ['an HTML comment', /<!--/],
  ['a table row', new RegExp(String.raw`\^${LEADING_SPACE}\\\|`)],
  ['bold markers', /\\\*\\\*|\\\*\{2\}/],
]

function markdownForm(pattern: string): string | undefined {
  return MARKDOWN_FORMS.find(([, form]) => form.test(pattern))?.[0]
}

function reasonsFor(pattern: string): string[] {
  const reasons: string[] = []
  const shape = shapeOf(pattern)
  if (pattern.length > MAX_LENGTH) reasons.push(`pattern is ${pattern.length} characters, over ${MAX_LENGTH}`)
  if (shape.alternations > MAX_ALTERNATIONS) reasons.push(`${shape.alternations} alternations, over ${MAX_ALTERNATIONS}`)
  if (shape.lookarounds > 0) reasons.push(`${shape.lookarounds} lookaround${shape.lookarounds === 1 ? '' : 's'}`)
  if (shape.groups > MAX_GROUPS) reasons.push(`${shape.groups} capture groups, over ${MAX_GROUPS}`)
  const markdown = markdownForm(pattern)
  if (markdown !== undefined) reasons.push(`parses Markdown syntax (${markdown})`)
  return reasons
}

/** The pattern and flags of a regex site, or undefined when the node is not a regex or has no static source. */
function regexSource(node: Node): { pattern: string; flags: string } | undefined {
  if (node.type === 'Literal' && typeof node.regex === 'object' && node.regex !== null) {
    const { pattern, flags } = node.regex as { pattern: string; flags: string }
    return { pattern, flags }
  }
  if (node.type !== 'NewExpression' && node.type !== 'CallExpression') return undefined
  const callee = node.callee as Node
  if (callee.type !== 'Identifier' || callee.name !== 'RegExp') return undefined
  const [first, second] = node.arguments as unknown[]
  let pattern: string | undefined
  if (isNode(first) && first.type === 'Literal' && typeof first.value === 'string') pattern = first.value
  else if (isNode(first) && first.type === 'TemplateLiteral' && (first.expressions as unknown[]).length === 0) pattern = ((first.quasis as Node[])[0]!.value as { cooked: string }).cooked
  if (pattern === undefined) return undefined
  const flags = isNode(second) && second.type === 'Literal' && typeof second.value === 'string' ? second.value : ''
  return { pattern, flags }
}

function lineAndColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset)
  return { line: before.split('\n').length, column: offset - before.lastIndexOf('\n') }
}

function sitesIn(file: string, text: string): Site[] | string {
  const parsed = parseSync(file, text, { lang: file.endsWith('.tsx') ? 'tsx' : 'ts', sourceType: 'module' })
  if (parsed.errors.length > 0) return `does not parse: ${parsed.errors[0]!.message}`
  const sites: Site[] = []
  const visit = (value: unknown): void => {
    if (!isNode(value)) return
    const source = regexSource(value)
    if (source !== undefined) {
      const reasons = reasonsFor(source.pattern)
      if (reasons.length > 0) {
        const hash = createHash('sha256').update(`/${source.pattern}/${source.flags}`).digest('hex').slice(0, 12)
        sites.push({ file, offset: value.start, ...lineAndColumn(text, value.start), hash, reasons })
      }
    }
    for (const key of visitorKeys[value.type] ?? []) {
      const child = value[key]
      if (Array.isArray(child)) for (const item of child) visit(item)
      else visit(child)
    }
  }
  visit(parsed.program)
  return sites.sort((a, b) => a.offset - b.offset)
}

/** The source files under `dir`; a directory that does not exist holds none. */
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

function readBaseline(cwd: string): Baseline {
  const path = join(cwd, BASELINE_PATH)
  if (!existsSync(path)) return { allowlist: [], entries: [] }
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<Baseline>
  return { allowlist: parsed.allowlist ?? [], entries: parsed.entries ?? [] }
}

const CASE_TITLE = /^[ \t]*(?:describe|it|test)(?:\.[a-z]+)?\(\s*['"`](positive|negative)\b/gim

/** One finding per allowlisted file whose corpus test is missing, and per missing positive or negative case in one that exists. */
function corpusFindings(root: string, allowlist: readonly string[]): string[] {
  const findings: string[] = []
  for (const file of allowlist) {
    const path = `${CORPUS_DIR}/${basename(file, extname(file))}.test.ts`
    if (!existsSync(join(root, path))) {
      findings.push(`${BASELINE_PATH} allowlisted file ${file} has no corpus test ${path}`)
      continue
    }
    const kinds = new Set([...readFileSync(join(root, path), 'utf8').matchAll(CASE_TITLE)].map((match) => match[1]!.toLowerCase()))
    for (const kind of ['positive', 'negative']) if (!kinds.has(kind)) findings.push(`${path} has no ${kind} case: add a describe, it or test titled "${kind}: ..." for ${file}`)
  }
  return findings
}

const bucketOf = (site: Site): string => (site.reasons.some((reason) => reason.startsWith('parses Markdown')) ? 'markdown' : 'other')

const cwd = process.cwd()
const posix = (path: string): string => relative(cwd, path).split(sep).join('/')
const baseline = readBaseline(cwd)
const allowlisted = new Set(baseline.allowlist)

const files = [...sourceFiles(join(cwd, SOURCE_ROOT))]
const packagesRoot = join(cwd, PACKAGES_DIR)
const packageNames = existsSync(packagesRoot) ? readdirSync(packagesRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : []
for (const name of packageNames) files.push(...sourceFiles(join(packagesRoot, name, 'src')))

const sites: Site[] = []
const unparsed: string[] = []
for (const file of files) {
  const path = posix(file)
  if (allowlisted.has(path)) continue
  const found = sitesIn(path, readFileSync(file, 'utf8'))
  if (typeof found === 'string') unparsed.push(`${path}:1:1 ${found}`)
  else sites.push(...found)
}

const groupKey = (file: string, hash: string): string => `${file}\0${hash}`
const byKey = new Map<string, Site[]>()
for (const site of sites) byKey.set(groupKey(site.file, site.hash), [...(byKey.get(groupKey(site.file, site.hash)) ?? []), site])

if (process.argv.includes('--update-baseline')) {
  const buckets = new Map(baseline.entries.map((entry) => [groupKey(entry.file, entry.hash), entry.bucket]))
  const entries: BaselineEntry[] = [...byKey.entries()].map(([key, group]) => ({ file: group[0]!.file, hash: group[0]!.hash, bucket: buckets.get(key) ?? bucketOf(group[0]!), count: group.length }))
  entries.sort((a, b) => (a.file === b.file ? a.hash.localeCompare(b.hash) : a.file.localeCompare(b.file)))
  mkdirSync(dirname(join(cwd, BASELINE_PATH)), { recursive: true })
  writeFileSync(join(cwd, BASELINE_PATH), `${JSON.stringify({ allowlist: baseline.allowlist, entries }, null, 2)}\n`)
  console.log(`lint-regex: wrote ${entries.length} baseline entries covering ${sites.length} sites to ${BASELINE_PATH}`)
} else if (process.argv.includes('--list')) {
  const rows: { file: string; line: number; bucket: string }[] = []
  for (const entry of baseline.entries) for (const site of (byKey.get(groupKey(entry.file, entry.hash)) ?? []).slice(0, entry.count)) rows.push({ file: site.file, line: site.line, bucket: entry.bucket })
  rows.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)))
  for (const row of rows) console.log(`${row.file}:${row.line} ${row.bucket}`)
} else {
  const messages: string[] = [...unparsed, ...corpusFindings(cwd, baseline.allowlist)]
  const covered = new Map(baseline.entries.map((entry) => [groupKey(entry.file, entry.hash), entry.count]))
  for (const site of sites) {
    const group = byKey.get(groupKey(site.file, site.hash)) ?? []
    if (group.indexOf(site) < (covered.get(groupKey(site.file, site.hash)) ?? 0)) continue
    messages.push(`${site.file}:${site.line}:${site.column} ${site.reasons.join('; ')}`)
  }
  for (const entry of baseline.entries) {
    const found = (byKey.get(groupKey(entry.file, entry.hash)) ?? []).length
    if (found < entry.count) messages.push(`${BASELINE_PATH} entry ${entry.file} ${entry.hash} no longer matches ${entry.count - found} of ${entry.count} baselined sites; remove it or lower its count (\`--update-baseline\`)`)
  }
  for (const message of messages) console.log(message)
  if (messages.length > 0) {
    console.error(`lint-regex: ${messages.length} finding${messages.length === 1 ? '' : 's'} (regex over the complexity budget, parsing Markdown, or an allowlisted file with no corpus test; see #237, baseline ${BASELINE_PATH})`)
    process.exitCode = 1
  }
}
