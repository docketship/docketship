// docketship#3306: edits to a JSON text that touch only the bytes of the value they add or remove. Re-serializing a settings file would rewrite every line the owner formatted by hand.
// The text must already be valid JSON (the callers parse it first); the scanner here locates value spans and does not validate.

type Path = Array<string | number>

interface Node {
  start: number
  end: number
  /** An array's elements, in order. */
  items?: Node[]
  /** An object's members, in order; `start` is where the key's quote begins. */
  members?: Array<{ key: string; start: number; value: Node }>
}

function skipSpace(text: string, from: number): number {
  let i = from
  while (i < text.length && /\s/.test(text[i]!)) i++
  return i
}

function scanString(text: string, from: number): number {
  let i = from + 1
  while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1
  return i + 1
}

function scanValue(text: string, from: number): Node {
  const start = skipSpace(text, from)
  const first = text[start]
  if (first === '"') return { start, end: scanString(text, start) }
  if (first === '[') {
    const items: Node[] = []
    let i = skipSpace(text, start + 1)
    while (text[i] !== ']') {
      const item = scanValue(text, i)
      items.push(item)
      i = skipSpace(text, item.end)
      if (text[i] === ',') i = skipSpace(text, i + 1)
    }
    return { start, end: i + 1, items }
  }
  if (first === '{') {
    const members: NonNullable<Node['members']> = []
    let i = skipSpace(text, start + 1)
    while (text[i] !== '}') {
      const keyEnd = scanString(text, i)
      const key = JSON.parse(text.slice(i, keyEnd)) as string
      const value = scanValue(text, skipSpace(text, keyEnd) + 1)
      members.push({ key, start: i, value })
      i = skipSpace(text, value.end)
      if (text[i] === ',') i = skipSpace(text, i + 1)
    }
    return { start, end: i + 1, members }
  }
  let end = start
  while (end < text.length && !/[\s,\]}]/.test(text[end]!)) end++
  return { start, end }
}

function locate(text: string, path: Path): Node | undefined {
  let node: Node | undefined = scanValue(text, 0)
  for (const step of path) {
    if (node === undefined) return undefined
    node = typeof step === 'number' ? node.items?.[step] : node.members?.find((member) => member.key === step)?.value
  }
  return node
}

/** The leading whitespace of the line that holds `offset`. */
function lineIndent(text: string, offset: number): string {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1
  return /^[ \t]*/.exec(text.slice(lineStart))?.[0] ?? ''
}

/** The indent unit one level deep, taken from the file: the first indented line, else two spaces. */
function indentUnit(text: string): string {
  return /\n([ \t]+)\S/.exec(text)?.[1] ?? '  '
}

const splice = (text: string, start: number, end: number, insert: string): string => text.slice(0, start) + insert + text.slice(end)

/** `value` as JSON whose continuation lines start with `base`. */
const pretty = (value: unknown, unit: string, base: string): string => JSON.stringify(value, null, unit).split('\n').join(`\n${base}`)

/** True when the container's first child sits on a later line than its opening bracket. */
const multiLine = (text: string, container: Node, firstChildStart: number): boolean => text.slice(container.start, firstChildStart).includes('\n')

/** Adds a child (`member` for an object, `element` otherwise) to the container at `path`, in the container's own layout. */
function addChild(text: string, path: Path, child: { key?: string; value: unknown }): string {
  const container = locate(text, path)
  if (container === undefined) throw new Error(`no value at ${path.join('.')}`)
  const unit = indentUnit(text)
  const isObject = container.members !== undefined
  const spans = isObject ? container.members!.map((member) => ({ start: member.start, end: member.value.end })) : container.items!
  const render = (base: string, compact: boolean): string => {
    const value = compact ? JSON.stringify(child.value) : pretty(child.value, unit, base)
    return isObject ? `${JSON.stringify(child.key)}: ${value}` : value
  }
  const open = isObject ? '{' : '['
  const close = isObject ? '}' : ']'
  if (spans.length === 0) {
    const base = lineIndent(text, container.start)
    const inner = `${base}${unit}`
    return splice(text, container.start, container.end, `${open}\n${inner}${render(inner, false)}\n${base}${close}`)
  }
  const firstStart = spans[0]!.start
  const lastEnd = spans[spans.length - 1]!.end
  if (!multiLine(text, container, firstStart)) return splice(text, lastEnd, lastEnd, `, ${render('', true)}`)
  const indent = lineIndent(text, firstStart)
  return splice(text, lastEnd, lastEnd, `,\n${indent}${render(indent, false)}`)
}

/** Appends `value` to the array at `path`. */
export function appendElement(text: string, path: Path, value: unknown): string {
  return addChild(text, path, { value })
}

/** Adds `key: value` after the last member of the object at `path`. */
export function addMember(text: string, path: Path, key: string, value: unknown): string {
  return addChild(text, path, { key, value })
}

/** Removes the array element or object member `step` of the container at `path`, with the comma that joined it to its neighbour. */
export function removeChild(text: string, path: Path, step: string | number): string {
  const container = locate(text, path)
  if (container === undefined) return text
  const spans: Array<{ start: number; end: number }> =
    container.members?.map((member) => ({ start: member.start, end: member.value.end })) ?? container.items?.map((item) => ({ start: item.start, end: item.end })) ?? []
  const index = typeof step === 'number' ? step : (container.members ?? []).findIndex((member) => member.key === step)
  const span = spans[index]
  if (span === undefined || index < 0) return text
  if (spans.length === 1) return splice(text, container.start, container.end, container.members === undefined ? '[]' : '{}')
  if (index > 0) return splice(text, spans[index - 1]!.end, span.end, '')
  return splice(text, span.start, spans[1]!.start, '')
}
