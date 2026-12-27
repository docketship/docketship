// Auto-apply a thread's recommendation on an ended story `WAITING ON OWNER` turn when the question is reversible, carries no hands-on shell commands, and is not owner-only. Pure.
import { keptWithOwner } from './answer-pass.js'
import { hashOf } from './hash.js'
import { OWNER_WAIT, type Ending } from './model.js'
import { ownerName } from './owner.js'

export interface EndedAutoAnswer {
  recommendation: string
  replyText: string
  fingerprint: string
}

const OWNER_IMPERATIVE_PREFIXES = [
  'run ', 'paste ', 'copy ', 'create ', 'rotate ', 'click ', 'open ', 'check ', 'confirm ',
  'grant ', 'approve ', 'add ', 'remove ', 'terminate ', 'deploy ', 'merge ', 'post ', 'send ',
  'ask ', 'pick ', 'sign-off', 'sign off', 'verify ', 'walk ', 'review ', 'close ', 'delete ',
  'drop ', 'update ', 'set ', 'configure ', 'install ', 'enable ', 'disable ', 'publish ',
  'promote ', 'release ',
] as const

const OWNER_ONLY_PHRASES = [
  'will you ', 'can you ', 'could you ', 'please ', 'will the owner ', 'can the owner ',
  'you only', 'only the ', 'claude has no ', 'claude cannot ', 'claude does not ',
  'claude may not ', 'aws account', 'pulumi up', 'iam role', 'admin', 'permissions',
  'sign-off', 'sign off', 'domain-reviewed', 'meche', 'mechanical engineer',
] as const

/** Strip a leading `<name>:` address prefix before checking imperative verbs. */
function withoutAddressPrefix(lowerText: string): string {
  const colon = lowerText.indexOf(':')
  if (colon <= 0 || colon > 32) return lowerText
  const head = lowerText.slice(0, colon).trim()
  if (head === '' || head.includes('?') || head.includes('.')) return lowerText
  return lowerText.slice(colon + 1).trimStart()
}

function asksOwnerAction(text: string): boolean {
  const lower = text.trim().toLowerCase()
  const body = withoutAddressPrefix(lower)
  if (OWNER_IMPERATIVE_PREFIXES.some((prefix) => body.startsWith(prefix))) return true
  return OWNER_ONLY_PHRASES.some((phrase) => lower.includes(phrase))
}

/**
 * The recommendation reply to send back to a story thread whose `WAITING ON OWNER` ending is reversible and outside the owner-only list.
 * Returns null when the ending is not an owner wait, carries hands-on shell commands, has no written recommendation, falls under an owner-only class or merge hold, or asks the owner to take a hands-on or ops action.
 */
export function endedAutoAnswer(ending: Ending, ownerOnly: readonly string[]): EndedAutoAnswer | null {
  if (ending.kind !== 'waiting-on' || ending.wait.kind !== OWNER_WAIT) return null
  if (ending.steps !== undefined && ending.steps.commands.length > 0) return null
  const recommendation = ending.recommendation?.trim() ?? ''
  if (recommendation === '') return null
  const combined = [ending.text, ending.context ?? '', recommendation].filter((part) => part !== '').join('\n')
  if (keptWithOwner(combined, ownerOnly) !== null) return null
  if (asksOwnerAction(ending.text) || (ending.context !== undefined && asksOwnerAction(ending.context))) return null
  const replyText = `${recommendation}\n\n(Hub applied the recommended option: this question is not on the owner-only list, so ${ownerName()} was not asked. Record the choice and the rejected alternative under ## Guesses in the story's issue and continue. Reply here to change it.)`
  const fingerprint = `ended-answer:${hashOf(`${ending.text}\u0000${recommendation}`)}`
  return { recommendation, replyText, fingerprint }
}
