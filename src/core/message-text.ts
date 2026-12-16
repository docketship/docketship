// docketship#2745: the text of each message in a thread's window that no rule reads. Pure.
import { GOAL_LINE } from './model.js'
import { waitingOnLine } from './waiting-on.js'
import { newestAssistantMessage } from './work.js'

/** The fields of a message the reduction reads; the source's raw messages carry `role` as a string. */
interface TextMessage {
  role: string
  streaming: boolean
  createdAt: string
  text: string
}

const FENCE = /```[\s\S]*?```/g
const PR_TOKEN = /(?:#|\/pull\/)(\d+)/g

/** The lines of a message outside its closed code fences. */
const proseLines = (text: string): string[] => text.replace(FENCE, '').split('\n')

/** True when a line outside a code fence ends in a question mark: something addressed to the reader. */
export const asksInProse = (text: string): boolean => proseLines(text).some((line) => line.trim().endsWith('?'))

/** The assistant's newest finished message by `createdAt` text, the pick the launch history shows as a thread's final text. */
export function finalAssistantMessage<M extends TextMessage>(messages: readonly M[]): M | null {
  return messages.filter((m) => m.role === 'assistant' && !m.streaming).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] ?? null
}

/**
 * What the rules read of an assistant message that is not the newest one: each prose line ending in `?` (`quiet-archive.ts` `asksInProse`
 * and its `question` ending), the last `WAITING ON` line (its `waiting-on` ending), a `GOAL:` line (`derive.ts` `hasGoalLine`), and each
 * `#N` or `/pull/N` it names (`derive.ts` `mentioned`). A question line carries a `Q: ` prefix, so a fence cut out of the middle of a line
 * cannot join the rest into a line a pattern anchored at the line start matches.
 */
function reducedText(text: string): string {
  const kept: string[] = []
  for (const line of proseLines(text)) if (line.trim().endsWith('?')) kept.push(`Q: ${line.trim()}`)
  if (GOAL_LINE.test(text)) kept.push('GOAL:')
  for (const hit of text.matchAll(PR_TOKEN)) kept.push(`#${hit[1] ?? ''}`)
  const waiting = waitingOnLine(text)
  if (waiting !== '') kept.push(waiting)
  return kept.join('\n')
}

/**
 * The messages of a thread with the text no rule reads cut away; every other field is as it was. Whole: the newest finished assistant message,
 * the newest assistant message of any state (`classifyEnding`, `settledClaimsDone`, `parseGoalLine`, the hand and ask-gate rules read these two
 * in full) and the launch history's final text. A user message reads as empty, because no rule reads one's text. An older assistant message
 * keeps `reducedText`.
 */
export function reduceMessageText<M extends TextMessage>(messages: readonly M[]): M[] {
  const whole = new Set<M>()
  for (const pick of [newestAssistantMessage({ messages }, false), newestAssistantMessage({ messages }, true), finalAssistantMessage(messages)]) if (pick !== null) whole.add(pick)
  return messages.map((m) => (whole.has(m) ? m : { ...m, text: m.role === 'assistant' ? reducedText(m.text) : '' }))
}
