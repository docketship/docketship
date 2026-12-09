// docketship#3306: the edits `docketship hooks install` and `hooks uninstall` make to a Claude settings file, as pure functions over its text. No I/O.
// An install inserts whole hook groups and nothing else; an uninstall deletes exactly those groups. Every other byte of the file stays where it is.
import { createHash } from 'node:crypto'
import { addMember, appendElement, removeChild } from './json-edit.js'

/** One hook docketship registers: the settings event, the optional tool matcher, the command string and the timeout in seconds. */
export interface HookEntry {
  event: string
  matcher?: string
  command: string
  timeout: number
}

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** The message when `text` is not a settings file docketship can edit; undefined when it is (an empty file counts: it becomes `{}`). */
function problemWith(text: string, path: string): string | undefined {
  if (text.trim() === '') return undefined
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return `${path} is not valid JSON. Fix it by hand; docketship changes nothing in a file it cannot parse.`
  }
  if (!isRecord(value)) return `${path} does not hold a JSON object.`
  if (value.hooks === undefined) return undefined
  if (!isRecord(value.hooks)) return `${path} has a "hooks" key that is not an object.`
  for (const [event, groups] of Object.entries(value.hooks)) {
    if (!Array.isArray(groups)) return `${path} has hooks.${event} that is not an array.`
  }
  return undefined
}

const groupsOf = (settings: Json, event: string): unknown[] => {
  const groups = isRecord(settings.hooks) ? settings.hooks[event] : undefined
  return Array.isArray(groups) ? groups : []
}

const innerHooks = (group: unknown): unknown[] => (isRecord(group) && Array.isArray(group.hooks) ? group.hooks : [])

/** True when a group already registers `entry`: the same matcher (or none) and the same command. */
function groupHas(group: unknown, entry: HookEntry): boolean {
  if (!isRecord(group) || group.matcher !== entry.matcher) return false
  return innerHooks(group).some((hook) => isRecord(hook) && hook.command === entry.command)
}

type InstallPlan = { ok: true; next: string; added: HookEntry[]; createdKeys: string[] } | { ok: false; message: string }

/** The settings text after registering each entry that is not yet registered. `createdKeys` names the `hooks` and `hooks.<event>` keys this install created. */
export function planHooksInstall(text: string | undefined, path: string, wanted: HookEntry[]): InstallPlan {
  const source = text ?? ''
  const problem = problemWith(source, path)
  if (problem !== undefined) return { ok: false, message: problem }
  let current = source.trim() === '' ? '{}\n' : source
  const added: HookEntry[] = []
  const createdKeys: string[] = []
  for (const entry of wanted) {
    const settings = JSON.parse(current) as Json
    if (groupsOf(settings, entry.event).some((group) => groupHas(group, entry))) continue
    const group = { ...(entry.matcher === undefined ? {} : { matcher: entry.matcher }), hooks: [{ type: 'command', command: entry.command, timeout: entry.timeout }] }
    if (settings.hooks === undefined) {
      current = addMember(current, [], 'hooks', { [entry.event]: [group] })
      createdKeys.push('hooks', `hooks.${entry.event}`)
    } else if ((settings.hooks as Json)[entry.event] === undefined) {
      current = addMember(current, ['hooks'], entry.event, [group])
      createdKeys.push(`hooks.${entry.event}`)
    } else {
      current = appendElement(current, ['hooks', entry.event], group)
    }
    added.push(entry)
  }
  return { ok: true, next: added.length === 0 ? source : current, added, createdKeys }
}

type UninstallPlan = { ok: true; next: string; removed: HookEntry[] } | { ok: false; message: string }

/** The settings text after deleting each entry's group (or its hook, when the group holds others). A `hooks` or `hooks.<event>` key in `createdKeys` goes when it ends up empty. */
export function planHooksUninstall(text: string, path: string, entries: HookEntry[], createdKeys: string[]): UninstallPlan {
  const problem = problemWith(text, path)
  if (problem !== undefined) return { ok: false, message: problem }
  let current = text
  const removed: HookEntry[] = []
  for (const entry of entries) {
    let hit = false
    for (;;) {
      const groups = groupsOf(JSON.parse(current) as Json, entry.event)
      const index = groups.findIndex((group) => groupHas(group, entry))
      if (index < 0) break
      hit = true
      const inner = innerHooks(groups[index])
      if (inner.length === 1) current = removeChild(current, ['hooks', entry.event], index)
      else current = removeChild(current, ['hooks', entry.event, index, 'hooks'], inner.findIndex((hook) => isRecord(hook) && hook.command === entry.command))
    }
    if (!hit) continue
    removed.push(entry)
    const settings = JSON.parse(current) as Json
    if (isRecord(settings.hooks) && Array.isArray(settings.hooks[entry.event]) && groupsOf(settings, entry.event).length === 0 && createdKeys.includes(`hooks.${entry.event}`)) {
      current = removeChild(current, ['hooks'], entry.event)
    }
  }
  const settings = JSON.parse(current) as Json
  if (isRecord(settings.hooks) && Object.keys(settings.hooks).length === 0 && createdKeys.includes('hooks')) current = removeChild(current, [], 'hooks')
  return { ok: true, next: removed.length === 0 ? text : current, removed }
}

type Op = { kind: ' ' | '-' | '+'; line: string }

/** A line edit script from `before` to `after`: the common head and tail are kept, the middle is an LCS table walk. */
function editScript(before: string[], after: string[]): Op[] {
  let head = 0
  while (head < before.length && head < after.length && before[head] === after[head]) head++
  let tail = 0
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++
  const a = before.slice(head, before.length - tail)
  const b = after.slice(head, after.length - tail)
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
  }
  const ops: Op[] = before.slice(0, head).map((line) => ({ kind: ' ', line }))
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ kind: ' ', line: a[i]! })
      i++
      j++
    } else if (j < b.length && (i === a.length || table[i]![j + 1]! > table[i + 1]![j]!)) ops.push({ kind: '+', line: b[j++]! })
    else ops.push({ kind: '-', line: a[i++]! })
  }
  for (const line of before.slice(before.length - tail)) ops.push({ kind: ' ', line })
  return ops
}

const CONTEXT = 3

/** A unified diff of two texts with three lines of context, or an empty string when they are equal. */
export function unifiedDiff(path: string, before: string, after: string): string {
  if (before === after) return ''
  const split = (text: string): string[] => (text === '' ? [] : text.replace(/\n$/, '').split('\n'))
  const ops = editScript(split(before), split(after))
  const changed = ops.flatMap((op, index) => (op.kind === ' ' ? [] : [index]))
  const hunks: Array<[number, number]> = []
  for (const index of changed) {
    const last = hunks[hunks.length - 1]
    if (last !== undefined && index - last[1] <= CONTEXT * 2) last[1] = index
    else hunks.push([index, index])
  }
  const out = [`--- ${path}`, `+++ ${path}`]
  for (const [first, last] of hunks) {
    const from = Math.max(0, first - CONTEXT)
    const to = Math.min(ops.length - 1, last + CONTEXT)
    const slice = ops.slice(from, to + 1)
    const oldStart = ops.slice(0, from).filter((op) => op.kind !== '+').length + 1
    const newStart = ops.slice(0, from).filter((op) => op.kind !== '-').length + 1
    out.push(`@@ -${oldStart},${slice.filter((op) => op.kind !== '+').length} +${newStart},${slice.filter((op) => op.kind !== '-').length} @@`)
    for (const op of slice) out.push(`${op.kind}${op.line}`)
  }
  return out.join('\n')
}
