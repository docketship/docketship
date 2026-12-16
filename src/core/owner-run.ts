// The owner, 2026-11-13: a Needs-you card that asks the owner to run a command (Pulumi, AWS, DNS, a migration) carries the commands, a Copy button and a paste-back box.
// A brief's `## For the owner` block holds the step as a `- Run:` part (or a fenced shell block); this parses it. Pure: the block text in, the step out.
// The Run comment of docketship#3257 (`docketship:run`, a machine-built block with a gate) stays the richer form; this one is plain text a thread writes inside its brief.

import { fenceOpen, headingOf, labelLine, type LabelLine, withoutBoldAndTicks, wholeCodeSpan, bulletBody } from './md-lines.js'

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
      steps.push(numbered[1]!.trim())
      inStep = true
      field = null
      continue
    }
    if (inStep && line.trim() !== '' && headingOf(line) === null) {
      steps[steps.length - 1] += ` ${line.trim()}`
      continue
    }
    if (field !== null && inRun && line.trim() !== '' && headingOf(line) === null) fields[field].push(withoutBoldAndTicks(bulletBody(line.trimStart()) ?? line))
  }
  if (commands.length === 0 && steps.length === 0) return null
  const text = (key: keyof typeof fields): string | null => {
    const joined = fields[key].join(' ').replace(/\s+/g, ' ').trim()
    return joined === '' ? null : joined
  }
  return { commands, ...(commands.length === 0 ? { steps } : {}), where: text('where'), when: text('when'), changes: text('changes'), pasteBack: text('pasteBack') }
}
