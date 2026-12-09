// docketship#3838: a story's `## Owner inputs` section lists what only the owner can supply before the build starts (a secret, an infrastructure apply, a credential, data the owner holds). Pure.
import type { Disposition, OwnerInput } from './model.js'

const HEADING = /^##\s+Owner inputs\s*$/i
const ANSWERS_HEADING = /^##\s+Answers\s*$/i
const TOP_BULLET = /^[-*]\s+/
const ANSWER_CHILD = /^\s+[-*]\s+(\*\*)?answer\b/i
const FENCE = /^\s+```/
const COMMENT_ANSWER = /^\s*\*\*Answer:\*\*\s*/i

/** The name an answer refers to: the item's text up to its first colon, else the whole text. */
export const ownerInputName = (text: string): string => (text.includes(':') ? text.slice(0, text.indexOf(':')) : text).trim()

/** docketship#3860: an input that names a secret (`STRIPE_KEY: the live Stripe secret`). Its value never goes in an answer box or an issue comment; the owner supplies it through the secret card. */
const SECRET_WORDS = /\b(?:secrets?|passwords?|passphrases?|credentials?|tokens?|api[ _-]?keys?|private[ _-]?keys?|access[ _-]?keys?)\b/i
const SECRET_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|SECRET|TOKEN|PASSWORD)$/
export const isSecretOwnerInput = (text: string): boolean => SECRET_NAME.test(ownerInputName(text)) || SECRET_WORDS.test(text)

const sectionLines = (lines: readonly string[], heading: RegExp): string[] => {
  const start = lines.findIndex((l) => heading.test(l.trim()))
  if (start === -1) return []
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => /^##\s+/.test(l.trim()))
  return end === -1 ? rest : rest.slice(0, end)
}

/**
 * The top-level bullets of `## Owner inputs`, each with the fenced command nested under it, if any. A bullet counts as answered when an indented `Answer` child sits under it,
 * when a `## Answers` bullet starts with its name, or when a comment opening `**Answer:**` starts with its name. `comments` are the issue's comment bodies.
 */
export function parseOwnerInputs(body: string, comments: readonly string[] = []): OwnerInput[] {
  const lines = body.split('\n')
  const items: Array<{ text: string; command?: string; answered: boolean }> = []
  let fenced: string[] | null = null
  for (const line of sectionLines(lines, HEADING)) {
    if (fenced !== null) {
      if (FENCE.test(line)) {
        const item = items.at(-1)
        if (item !== undefined) item.command = fenced.join('\n').trim()
        fenced = null
      } else fenced.push(line.trim())
    } else if (TOP_BULLET.test(line)) items.push({ text: line.replace(TOP_BULLET, '').trim(), answered: false })
    else if (FENCE.test(line) && items.length > 0) fenced = []
    else if (ANSWER_CHILD.test(line) && items.length > 0) items.at(-1)!.answered = true
  }
  const given = [
    ...sectionLines(lines, ANSWERS_HEADING).filter((l) => TOP_BULLET.test(l)).map((l) => l.replace(TOP_BULLET, '')),
    ...comments.filter((c) => COMMENT_ANSWER.test(c)).map((c) => c.replace(COMMENT_ANSWER, '')),
  ].map((text) => text.trim().toLowerCase())
  return items.map((item) => {
    const name = ownerInputName(item.text).toLowerCase()
    return { text: item.text, ...(item.command === undefined ? {} : { command: item.command }), answered: item.answered || given.some((g) => g.startsWith(name)) }
  })
}

const unansweredOwnerInputs = (inputs: readonly OwnerInput[] | undefined): OwnerInput[] => (inputs ?? []).filter((i) => !i.answered)

/** docketship#3838: an unanswered owner input holds a story with no closing PR on the approve card, approved or not; its label names the first input it waits on. */
export function ownerInputsGate(issue: { ownerInputs?: readonly OwnerInput[]; closingPrs: readonly unknown[] }): Disposition | null {
  const inputs = unansweredOwnerInputs(issue.ownerInputs)
  if (inputs.length === 0 || issue.closingPrs.length > 0) return null
  return { kind: 'needs-owner', need: 'approve', detail: `Waiting on owner input: ${ownerInputName(inputs[0]!.text)}`, inputs }
}

/** The `ownerInputs` fact of an issue read from GitHub: present only when the body has an Owner inputs section. */
export const ownerInputFacts = (body: string, comments: readonly string[]): { ownerInputs?: OwnerInput[] } => {
  const inputs = parseOwnerInputs(body, comments)
  return inputs.length === 0 ? {} : { ownerInputs: inputs }
}
