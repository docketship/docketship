// docketship#419: the text the card's `Copy for T3` button puts on the clipboard. The owner pastes it into a new T3 thread, which has no other context, so it holds the question, the reasons,
// the owner's step with its commands, and the issue or PR link. Pure: the card's fields in, a prompt out.
import { stripDocketshipMarkers } from './card-markers.js'
import type { AttentionRow } from './attention.js'

/** The row fields the prompt reads. */
export type T3PromptRow = Pick<AttentionRow, 'repo' | 'key' | 'kind' | 'title' | 'url' | 'presentation'>

const clean = (text: string | null | undefined): string => stripDocketshipMarkers(text ?? '').replace(/\s+/g, ' ').trim()
const section = (heading: string, lines: readonly string[]): string[] => (lines.length === 0 ? [] : ['', `${heading}:`, ...lines])
const line = (label: string, text: string | null | undefined): string[] => (clean(text) === '' ? [] : [`- ${label}: ${clean(text)}`])

/** The prompt for a new T3 thread to help the owner with this card, built from what the card shows. */
export function copyForT3Prompt(row: T3PromptRow): string {
  const d = row.presentation.decision
  const number = /#(\d+)$/.exec(row.key ?? '')?.[1]
  const subject = clean(row.title ?? row.presentation.label ?? '') || row.key || row.repo
  const run = d?.ownerRun
  const out: string[] = [
    `You are starting a new thread with no earlier context. This is a card from the docketship Needs-you queue for ${row.repo}${number === undefined ? '' : `, ${row.kind === 'pr' ? 'PR' : 'issue'} #${number}`}: ${subject}.`,
    'Help the owner understand the card and finish it. Read the linked issue or PR before you answer, and say when a fact cannot be checked from them.',
  ]
  if (row.url !== undefined && row.url !== null && row.url !== '') out.push('', `Link: ${row.url}`)
  if (d === undefined) {
    out.push(...section('The card', [`- ${clean(row.presentation.label) || 'The card carries no question.'}`]))
    return out.join('\n')
  }
  out.push('', `Question: ${clean(d.question)}`)
  if (clean(d.why) !== '') out.push('', `Why it is the owner's call: ${clean(d.why)}`)
  if (d.task !== undefined) out.push('', `The step to do: ${clean(d.task.step)}`)
  out.push(...section('The brief', [...line('What', d.brief?.what), ...line('Why owner', d.brief?.why), ...line('Evidence', d.brief?.evidence)]))
  out.push(...section('Recommendation', [...line('Claude recommends', d.brief?.recommendation ?? d.recommendation)]))
  out.push(...section('Options', d.options.flatMap((o) => line(o.label, o.outcome))))
  if (run !== undefined) {
    out.push(...section("The owner's step", [...line('Where', run.where), ...line('When', run.when), ...line('Changes', run.changes), ...line('Paste back', run.pasteBack), ...(run.steps ?? []).map((s, i) => `${i + 1}. ${clean(s)}`)]))
    if (run.commands.length > 0) out.push('', 'Commands to run:', '```sh', ...run.commands.map((c) => stripDocketshipMarkers(c)), '```')
  }
  return out.join('\n')
}
