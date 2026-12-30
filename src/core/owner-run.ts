// The owner, 2026-11-13: a Needs-you card that asks the owner to run a command (Pulumi, AWS, DNS, a migration) carries the commands, a Copy button and a paste-back box.
// A brief's `## For the owner` block holds the step as a `- Run:` part (or a fenced shell block); this parses it. Pure: the block text in, the step out.
// The Run comment of docketship#3257 (`docketship:run`, a machine-built block with a gate) stays the richer form; this one is plain text a thread writes inside its brief.

import { fenceOpen, headingOf, labelLine, type LabelLine, withoutBoldAndTicks, wholeCodeSpan, bulletBody } from './md-lines.js'
import type { Decision } from './model.js'

export interface OwnerRun {
  /** The commands to paste, one per entry, in order. Blank lines are dropped; `#` comment lines stay. */
  commands: string[]
  /** docketship#5555: the numbered steps of a Run part with no command (a form filled in a browser), in order, markdown kept; absent when the part holds commands. */
  steps?: string[]
  /** Machine, directory, AWS profile or stack the commands run in; null when the brief names none. */
  where: string | null
  /** `now`, or `after #N merges`; null when the brief names none. */
  when: string | null
  /** The resources the commands change; null when the brief names none. */
  changes: string | null
  /** The output the thread needs pasted back; null when the brief names none. */
  pasteBack: string | null
  /** The hub's reading of a `When: after #N merges` line once PR N merged or closed; absent for `now`, for a PR no list names, and on a freshly parsed step. */
  gate?: { open: boolean; text: string }
}


/** The `Run:` or `Steps:` label a line opens with (its `rest` is the text after the colon), or null. The five brief labels end the Run part. */
export const runLabelOf = (line: string): LabelLine | null => labelLine(line, ['Run', 'Steps'])
const briefLabelOf = (line: string): LabelLine | null => labelLine(line, ['What', 'Evidence', 'Recommendation', 'Options'], true)
const subLabelOf = (line: string): LabelLine | null => labelLine(line, ['When', 'Where', 'What changes', 'Changes', 'Paste back', 'Paste-back'])
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/
const SHELL_LANGS = new Set(['sh', 'bash', 'zsh', 'shell', 'console', 'terminal'])

/** True when a line opens a fence in a shell language, or any fence while `inRun` (the fence sits under a Run part). */
const countsAsCommands = (lang: string, inRun: boolean): boolean => inRun || SHELL_LANGS.has(lang.toLowerCase())


/** Strips raw `<!-- docketship:... -->` HTML marker comments from reader-facing text. Pure, zero regex. */
export function stripDocketshipComments(text: string): string {
  const startTag = '<!-- docketship:'
  if (!text.includes(startTag)) return text
  let out = ''
  let at = 0
  while (at < text.length) {
    const idx = text.indexOf(startTag, at)
    if (idx < 0) {
      out += text.slice(at)
      break
    }
    out += text.slice(at, idx)
    const end = text.indexOf('-->', idx + startTag.length)
    if (end < 0) break
    at = end + 3
  }
  return out.replace(/\s+/g, ' ').trim()
}

const stripOrNull = (text: string | null): string | null => {
  if (text === null) return null
  const cleaned = stripDocketshipComments(text)
  return cleaned === '' ? null : cleaned
}

/**
 * The step of a `## For the owner` block, or null when it holds no command and no numbered step. Commands come from fenced code blocks (any fence under a `Run:` or `Steps:` part,
 * a shell-language fence anywhere) and from a one-line `Run: \`cmd\`` part. `When:`, `Where:`, `Changes:` (or `What changes:`) and `Paste back:` sub-lines fill the other fields,
 * each continuing over the plain lines after it. A Run part with no command gives its numbered lines as `steps`.
 */
export function parseOwnerRun(block: string): OwnerRun | null {
  const commands: string[] = []
  const fields: Record<'when' | 'where' | 'changes' | 'pasteBack', string[]> = { when: [], where: [], changes: [], pasteBack: [] }
  const steps: string[] = []
  let inStep = false
  let inRun = false
  let fence: { close: string; take: boolean } | null = null
  let field: keyof typeof fields | null = null
  for (const line of block.split('\n')) {
    if (fence !== null) {
      if (line.trim().startsWith(fence.close)) fence = null
      else if (fence.take && line.trim() !== '') commands.push(line.trim())
      continue
    }
    const open = fenceOpen(line)
    if (open !== null) {
      inStep = false
      fence = { close: open.mark, take: countsAsCommands(open.lang, inRun) }
      field = null
      continue
    }
    const run = runLabelOf(line)
    if (run !== null) {
      inRun = true
      inStep = false
      field = null
      const inline = wholeCodeSpan(run.rest.trim())
      if (inline !== null) commands.push(inline.trim())
      continue
    }
    if (briefLabelOf(line) !== null) {
      inRun = false
      inStep = false
      field = null
      continue
    }
    const sub = subLabelOf(line)
    if (sub !== null && inRun) {
      inStep = false
      const name = sub.name.toLowerCase()
      field = name === 'when' ? 'when' : name === 'where' ? 'where' : name.startsWith('paste') ? 'pasteBack' : 'changes'
      fields[field] = [withoutBoldAndTicks(sub.rest)]
      continue
    }
    const numbered = inRun ? NUMBERED.exec(line) : null
    if (numbered !== null) {
      const cleaned = stripDocketshipComments(numbered[1]!.trim())
      if (cleaned !== '') steps.push(cleaned)
      inStep = true
      field = null
      continue
    }
    if (inStep && line.trim() !== '' && headingOf(line) === null && steps.length > 0) {
      steps[steps.length - 1] = stripDocketshipComments(`${steps[steps.length - 1]} ${line.trim()}`)
      continue
    }
    if (field !== null && inRun && line.trim() !== '' && headingOf(line) === null) fields[field].push(withoutBoldAndTicks(bulletBody(line.trimStart()) ?? line))
  }
  if (commands.length === 0 && steps.length === 0) return null
  const text = (key: keyof typeof fields): string | null => {
    const joined = stripDocketshipComments(fields[key].join(' ')).replace(/\s+/g, ' ').trim()
    return joined === '' ? null : joined
  }
  return { commands, ...(commands.length === 0 ? { steps } : {}), where: text('where'), when: text('when'), changes: text('changes'), pasteBack: text('pasteBack') }
}

const SAFE_SHELL_PATH = /^[A-Za-z0-9_./:@+-]+$/
const quoteShellPath = (path: string): string => (SAFE_SHELL_PATH.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`)

/** Parses a leading `cd <target><rest>` command into its unquoted target path and any trailing shell tokens (` && ...`), or null when `line` is not a `cd` command. */
function parseLeadingCd(line: string): { target: string; rest: string } | null {
  if (!line.startsWith('cd ') && !line.startsWith('cd\t')) return null
  const after = line.slice(2).trimStart()
  if (after === '') return null
  const quote = after[0]
  if (quote === '"' || quote === "'") {
    const end = after.indexOf(quote, 1)
    if (end < 0) return null
    return { target: after.slice(1, end), rest: after.slice(end + 1) }
  }
  if (after[0] === '<') {
    const close = after.indexOf('>', 1)
    if (close > 0) return { target: after.slice(0, close + 1), rest: after.slice(close + 1) }
  }
  const sep = after.search(/[\s;&|]/)
  return sep < 0 ? { target: after, rest: '' } : { target: after.slice(0, sep), rest: after.slice(sep) }
}

const isSelfContainedCommand = (line: string): boolean => line.startsWith('(') || line.startsWith('ssh ') || line.startsWith('ssh\t')
const isAbsoluteOrDynamicTarget = (target: string): boolean =>
  target === '' || target === '-' || target.startsWith('/') || target.startsWith('~') || target.startsWith('$') || target.startsWith('..') || target.includes('/..')
const isPlaceholderTarget = (target: string): boolean => {
  const trimmed = target.trim()
  return trimmed.startsWith('<') && trimmed.endsWith('>') && trimmed.length >= 3
}

function resolveRelativeCd(line: string, root: string): string | null {
  const cd = parseLeadingCd(line)
  if (cd === null || isAbsoluteOrDynamicTarget(cd.target)) return null
  const cleaned = cd.target.replace(/^\.\//, '').replace(/\/+$/, '')
  const abs = cleaned === '' || cleaned === '.' || isPlaceholderTarget(cleaned) ? root : `${root}/${cleaned}`
  return `cd ${quoteShellPath(abs)}${cd.rest}`
}

const hasChainedCommand = (rest: string): boolean => {
  const trimmed = rest.trimStart()
  return trimmed.startsWith('&&') || trimmed.startsWith(';')
}

/**
 * Resolves relative `cd <subdir>` lines against the repo checkout's absolute `project` directory, or prepends `cd <project>` when a command list has no leading `cd`,
 * so every Hands-on block can be copied and pasted from any terminal. Also resolves relative `cd <subdir> && ...` prefixes on later self-contained entries while leaving
 * sequential standalone `cd <subdir>` lines, already-absolute `cd`, `cd ~`, `ssh`, and `(...)` subshells untouched.
 */
export function withAbsoluteCd(commands: readonly string[], project: string): string[] {
  const root = project.trim().replace(/\/+$/, '')
  if (root === '' || commands.length === 0) return [...commands]
  const first = commands.findIndex((line) => {
    const t = line.trim()
    return t !== '' && !t.startsWith('#')
  })
  if (first < 0) return [...commands]
  const line = commands[first]!.trim()
  if (isSelfContainedCommand(line)) return [...commands]
  const out = [...commands]
  let startRest = first + 1
  const cd = parseLeadingCd(line)
  if (cd !== null) {
    const resolved = resolveRelativeCd(line, root)
    if (resolved !== null) out[first] = resolved
  } else {
    out.splice(first, 0, `cd ${quoteShellPath(root)}`)
    startRest = first + 2
  }
  for (let i = startRest; i < out.length; i += 1) {
    const entry = out[i]!.trim()
    const nextCd = parseLeadingCd(entry)
    if (nextCd === null || !hasChainedCommand(nextCd.rest)) continue
    const resolved = resolveRelativeCd(entry, root)
    if (resolved !== null) out[i] = resolved
  }
  return out
}

/** Applies {@link withAbsoluteCd} to a single (possibly multi-line) command block string. */
export function withAbsoluteCdBlock(block: string, project: string): string {
  if (project.trim() === '' || block.trim() === '') return block
  return withAbsoluteCd(block.split('\n'), project).join('\n')
}

/** Normalizes every Hands-on command list on a card (`ownerRun.commands`, `lastMessage.commands`, `inputs[].command`) to open with a full-path `cd`, and strips raw docketship marker comments from `ownerRun` text fields. */
export function withAbsoluteCdDecision(decision: Decision, project: string): Decision {
  const hasProject = project.trim() !== ''
  let changed = false
  let ownerRun = decision.ownerRun
  if (ownerRun !== undefined) {
    const nextCmds = hasProject && ownerRun.commands.length > 0 ? withAbsoluteCd(ownerRun.commands, project) : ownerRun.commands
    const cmdsChanged = nextCmds.length !== ownerRun.commands.length || nextCmds.some((v, i) => v !== ownerRun!.commands[i])
    const nextSteps = ownerRun.steps === undefined ? undefined : ownerRun.steps.map(stripDocketshipComments).filter((s) => s !== '')
    const stepsChanged = nextSteps !== undefined && (nextSteps.length !== ownerRun.steps!.length || nextSteps.some((v, i) => v !== ownerRun!.steps![i]))
    const nextWhere = stripOrNull(ownerRun.where)
    const nextWhen = stripOrNull(ownerRun.when)
    const nextChanges = stripOrNull(ownerRun.changes)
    const nextPasteBack = stripOrNull(ownerRun.pasteBack)
    const proseChanged = nextWhere !== ownerRun.where || nextWhen !== ownerRun.when || nextChanges !== ownerRun.changes || nextPasteBack !== ownerRun.pasteBack
    if (cmdsChanged || stepsChanged || proseChanged) {
      ownerRun = {
        ...ownerRun,
        commands: nextCmds,
        ...(nextSteps === undefined ? {} : { steps: nextSteps }),
        where: nextWhere,
        when: nextWhen,
        changes: nextChanges,
        pasteBack: nextPasteBack,
      }
      changed = true
    }
  }
  let lastMessage = decision.lastMessage
  if (hasProject && lastMessage !== undefined && lastMessage.commands.length > 0) {
    const next = lastMessage.commands.map((cmd) => withAbsoluteCdBlock(cmd, project))
    if (next.some((v, i) => v !== lastMessage!.commands[i])) {
      lastMessage = { ...lastMessage, commands: next }
      changed = true
    }
  }
  let inputs = decision.inputs
  if (hasProject && inputs !== undefined && inputs.some((item) => item.command !== undefined)) {
    const next = inputs.map((item) => (item.command === undefined ? item : { ...item, command: withAbsoluteCdBlock(item.command, project) }))
    if (next.some((v, i) => v.command !== inputs![i]!.command)) {
      inputs = next
      changed = true
    }
  }
  if (!changed) return decision
  return {
    ...decision,
    ...(ownerRun === undefined ? {} : { ownerRun }),
    ...(lastMessage === undefined ? {} : { lastMessage }),
    ...(inputs === undefined ? {} : { inputs }),
  }
}
