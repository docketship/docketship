// docketship#2958 (reqts/picker-home-redesign.md, piece 3): the typed `docketship_ask` block a thread leaves in a message before it calls AskUserQuestion. Pure: no I/O, no clock read.
// The agent reads the newest block into the thread snapshot's `openAsk`; the hub runs `checkAsk` on it and either shows the owner a card or answers the pending request with `Restate: ...`.
import { z } from 'zod'

// The same portable fenced form as `docketship_report` (`packages/hub/src/github-read/github-source.ts`), with the block name `docketship_ask`.
const ASK_BLOCK = /```docketship_ask\s*\n([\s\S]*?)```/gi

const text = z.string().default('')

const AskOptionSchema = z.object({
  label: text,
  pros: text,
  cons: text,
  evidence: z.array(z.string()).default([]),
})

/** Every field defaults to empty, so a block with a missing field still parses and `checkAsk` names the field. */
export const AskSchema = z.object({
  class: text,
  question: text,
  why: text,
  /** Story refs (`owner/repo#N`) the question holds up; the card's queue sorts by their count. */
  blocks: z.array(z.string()).default([]),
  options: z.array(AskOptionSchema).default([]),
  /** The label of the option Claude recommends. */
  pick: text,
})

export type Ask = z.infer<typeof AskSchema>

/**
 * The newest `docketship_ask` block in `messages` (oldest first), or null. Only the newest block counts: a malformed newest block gives null and
 * never falls back to an older one, since the older block asked a question the thread has moved past.
 */
export function parseAsk(messages: readonly string[]): Ask | null {
  let json: string | null = null
  for (const message of messages) for (const match of message.matchAll(ASK_BLOCK)) if (match[1] !== undefined) json = match[1]
  if (json === null) return null
  try {
    const parsed = AskSchema.safeParse(JSON.parse(json))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

type AskCheck = { ok: true } | { ok: false; missing: string }

/**
 * What the hub requires of an ask before the owner sees it: the question, why it matters, each option's label, pros and cons, a `pick` that names an option, and
 * a `class` on the repo's owner-only list. `blocks` and an option's `evidence` may be empty arrays. The first failure names its field.
 */
export function checkAsk(ask: Ask, ownerOnly: readonly string[]): AskCheck {
  if (ask.question.trim() === '') return { ok: false, missing: 'question' }
  if (ask.why.trim() === '') return { ok: false, missing: 'why' }
  if (ask.options.length === 0) return { ok: false, missing: 'options' }
  for (const [i, option] of ask.options.entries()) {
    for (const field of ['label', 'pros', 'cons'] as const) if (option[field].trim() === '') return { ok: false, missing: `options[${i}].${field}` }
  }
  if (ask.pick.trim() === '') return { ok: false, missing: 'pick' }
  if (!ask.options.some((option) => option.label === ask.pick)) return { ok: false, missing: 'pick names no option' }
  if (!ownerOnly.includes(ask.class)) return { ok: false, missing: 'class' }
  return { ok: true }
}

/** The text the hub answers an invalid ask with, so the thread asks again: `Restate: pick is missing`. */
export function restateText(missing: string, ownerOnly: readonly string[]): string {
  if (missing === 'class') return `Restate: class is missing or not on the owner-only list (${ownerOnly.join(', ')})`
  return missing.includes(' ') ? `Restate: ${missing}` : `Restate: ${missing} is missing`
}
