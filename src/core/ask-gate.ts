// The pure rule logic of the PreToolUse hook on AskUserQuestion (reqts/question-tiers.md, behaviors 5 and 6): `evaluateAskGate` decides allow, deny
// or allow-after-denials from the question text and a few transcript facts. The rules are regexes (no LLM), so a deny is reproducible.
// `src/hooks/ask-gate.ts` reads the transcript and prints the decision; `src/core/provider-guard.ts` applies the same rules to a provider with no hooks.
import { MAIN_BRANCH, PREVIEW_REF, REFERS_ABOVE, SECRET_ASK, TIER0, TIER2_TRIGGER, TMP_PATH } from './legacy-ask-gate-patterns.js'
import { namesMergeHold } from './merge-hold-text.js'
import { ownerName as currentOwnerName } from './owner.js'
import { mentionsOf, THE_OWNER } from './owner-mentions.js'
/** Denials of one question text before the next identical call is allowed. */
const DENIAL_CAP = 2
const MIN_QUESTION_CHARS = 200

export type MergeVerdictWord = 'allowed' | 'held'

interface AskOption {
  label?: string
  description?: string
}
export interface AskQuestion {
  question: string
  header?: string
  options?: AskOption[]
}

export interface AskGateFacts {
  questions: AskQuestion[]
  /** Assistant text blocks of the current turn, joined. */
  visibleText: string
  /** The brief's `Policy: merge=true` line is in the transcript. */
  hasPolicyMergeTrue: boolean
  /** #818: the newest user-message `Merge:` line (the brief's, or a PR wake's) reads `allowed` or `held`; absent when the transcript has none. */
  mergeVerdict?: MergeVerdictWord | null
  /** Earlier denials of this same question text in this session. */
  priorDenials: number
  /** docketship#3293: the owner's name in the deny reasons and in the `<name> runs ...` step rule. Absent: the process's owner (`currentOwnerName`). */
  ownerName?: string
  /** docketship#3293: the config's `askGate.triggers`: words or phrases that make a question a Tier 2 decision beside the generic ones. Absent: none. */
  triggers?: readonly string[]
}

interface Violation {
  rule: string
  reason: string
}

export type AskGateDecision =
  | { kind: 'allow' }
  | { kind: 'allow-after-denials'; rules: string[]; additionalContext: string }
  | { kind: 'deny'; rule: string; reason: string }

const CARD_HEADINGS: Array<[string, RegExp]> = [
  ['What and why', /what and why/i],
  ['If yes', /\bif yes\b/i],
  ['If no', /\bif no\b/i],
  ['Who it affects', /who it affects/i],
  ['Undo', /\bundo\b/i],
  ['Cost', /\bcost\b/i],
  ['Claude recommends', /claude recommends/i],
]
/** A card heading at the start of a line, after any markdown marker (`**`, `#`, `-`, `>`), so the picker and T3 can show the card in sections. */
const atLineStart = (re: RegExp): RegExp => new RegExp(`^[\\s>#*_-]*(?:${re.source})`, 'im')

const STORY_STATES = ['deferred', 'blocked', 'ready', 'active', 'proposed']
/** A question that lists two or more story states as choices is asking which state to land on: it reaches the owner. */
const listsStoryStates = (text: string): boolean => STORY_STATES.filter((st) => new RegExp(`\\b${st}\\b`, 'i').test(text)).length >= 2
const MERGE = /\bmerg(?:e|es|ing)\b/i
const OWNER_STEP_VERBS = '(?:runs?|pastes?|applies|apply|copies|copy|merges?|types?)'
const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** An option that tells the owner (by name, "the owner" or "you") to run, paste, apply, copy, type or merge something. */
const ownerStep = (name: string): RegExp => new RegExp(`\\b(?:${escapeRe(name)}|the owner|you)\\s+${OWNER_STEP_VERBS}\\b`, 'i')
/** A trigger from the config matches as a whole word or phrase, case-insensitively; a trigger that ends in a non-word character matches as a prefix of one. */
const triggerRe = (trigger: string): RegExp => new RegExp(`(?<![\\w])${escapeRe(trigger)}(?![\\w])`, 'i')
const tier2 = (text: string, triggers: readonly string[] = []): boolean => TIER2_TRIGGER.test(text) || MAIN_BRANCH.test(text) || triggers.some((t) => triggerRe(t).test(text))
const who = (f: AskGateFacts): string => f.ownerName ?? currentOwnerName()

const isHigh = (q: AskQuestion): boolean => (q.header ?? '').trim().startsWith('HIGH:')
const questionText = (qs: AskQuestion[]): string => qs.map((q) => q.question).join('\n')
const optionText = (q: AskQuestion): string => (q.options ?? []).map((o) => `${o.label ?? ''}\n${o.description ?? ''}`).join('\n')
const allText = (qs: AskQuestion[]): string => qs.map((q) => `${q.question}\n${optionText(q)}`).join('\n')

type Check = (f: AskGateFacts) => string | null

// Order is the priority when several rules hold: f (a secret) comes first so its reason names request_secret.
const RULES: Array<[string, Check]> = [
  [
    'f',
    (f) =>
      f.questions.some((q) => SECRET_ASK.test(q.question))
        ? 'the question asks ' + who(f) + ' for a key, token, password, or secret. Never ask for it in an answer box: use the T3 `request_secret` tool and continue without the value.'
        : null,
  ],
  [
    'a',
    (f) => {
      const qs = questionText(f.questions)
      const total = (qs + f.questions.map((q) => (q.options ?? []).map((o) => o.description ?? '').join('')).join('')).trim().length
      return total < MIN_QUESTION_CHARS && !PREVIEW_REF.test(qs)
        ? `the question text plus option descriptions total ${total} characters (minimum ${MIN_QUESTION_CHARS}) and the question names no preview file. T3 may show ${who(f)} only a one-line summary of chat text before the call, so put the full context of the decision in the question text itself (or open a file with preview_open and name its path in the question text), then ask again.`
        : null
    },
  ],
  [
    'b',
    (f) =>
      REFERS_ABOVE.test(allText(f.questions))
        ? 'the question or an option points at "above", "the draft", "the command", "the text", or "those <noun>". Those words refer to chat text ' + who(f) + ' may not see. Paste the referenced material into the question text, or open it with preview_open and name the file in the question text, then ask again.'
        : null,
  ],
  [
    'c',
    (f) =>
      TMP_PATH.test(allText(f.questions))
        ? 'the question or an option contains a /tmp/ or /private/tmp/ path. ' + who(f) + ' cannot open it. Paste the content into the question text, or link a file in the repo.'
        : null,
  ],
  [
    'd',
    (f) => {
      const hit = f.questions.find((q) => !isHigh(q) && !listsStoryStates(q.question) && TIER0.some((re) => re.test(q.question)))
      if (hit) return 'the question is Tier 0 (Docker or OrbStack start, /record, label, status, or a confirmation of Claude\'s own guess). Act, and list it under `Decided without asking:` in the final message.'
      // #818: the thread's own PR verdict outranks the repo-wide Policy line and the header. `held` is the one reading that lets a merge question reach the owner.
      if (f.mergeVerdict === 'allowed' && f.questions.some((q) => MERGE.test(q.question))) return 'the newest `Merge:` line in this thread reads allowed, so this merge is Tier 0 whatever the header says. Merge, and list it under `Decided without asking:`. A PR whose line reads `held (<reasons>)` still reaches ' + who(f) + '.'
      // docketship#380: a merge question that names a merge hold (in its text or header) is about a PR the owner merges; the Policy line does not make it Tier 0.
      const merge = f.mergeVerdict === 'held' ? undefined : f.questions.find((q) => MERGE.test(q.question) && !isHigh(q) && !namesMergeHold(`${q.header ?? ''}\n${q.question}`))
      if (merge && f.hasPolicyMergeTrue) return 'the brief\'s Policy line says merge=true, so this merge is Tier 0. Merge, and list it under `Decided without asking:`. A merge the policy does not allow still reaches ' + who(f) + '.'
      return null
    },
  ],
  [
    'e',
    (f) =>
      f.questions.some((q) => !isHigh(q) && ownerStep(who(f)).test(optionText(q)))
        ? 'an option assigns ' + who(f) + ' a run, paste, apply, copy, or merge step. Claude does that work itself; rewrite the option as an outcome, or use a `HIGH:` header if only ' + who(f) + ' may do it.'
        : null,
  ],
  [
    'g',
    (f) =>
      f.questions.some((q) => !isHigh(q) && tier2(q.question, f.triggers))
        ? 'the question names a Tier 2 trigger (force-push, main, secret, billing, or a word in the `askGate.triggers` config key) and the header does not start with `HIGH:`. Start the header with `HIGH:` and a domain, and put the decision card in the question text.'
        : null,
  ],
  [
    'h',
    (f) => {
      if (!f.questions.some(isHigh)) return null
      const missing = new Set<string>()
      const inline = new Set<string>()
      for (const q of f.questions.filter(isHigh)) {
        for (const [name, re] of CARD_HEADINGS) {
          if (!re.test(q.question)) missing.add(name)
          else if (!atLineStart(re).test(q.question)) inline.add(name)
        }
      }
      if (missing.size > 0) return `a HIGH: question needs the full decision card in its own question text; missing: ${[...missing].join(', ')}. Put all seven headings in the question text (chat text before the call may reach ${who(f)} only as a one-line summary), then ask again.`
      return inline.size > 0
        ? `a HIGH: question's decision card runs its headings together; not at the start of a line: ${[...inline].join(', ')}. Start each heading on its own line with a blank line before it, keep each section to one or two short sentences, then ask again.`
        : null
    },
  ],
  [
    'i',
    (f) => {
      // The configured name is not flagged: a question may name its reader (REGEX-247 ## Guesses). The generic third person is.
      const found = mentionsOf(allText(f.questions), [THE_OWNER])[0]
      return found === undefined
        ? null
        : `the question or an option names the reader as "${found.found}". The text is shown to ${who(f)} as written; write to the reader as "you".`
    },
  ],
]

function violations(facts: AskGateFacts): Violation[] {
  const found: Violation[] = []
  for (const [rule, check] of RULES) {
    const reason = check(facts)
    if (reason !== null) found.push({ rule, reason })
  }
  return found
}

export function evaluateAskGate(facts: AskGateFacts): AskGateDecision {
  const broken = violations(facts)
  const first = broken[0]
  if (first === undefined) return { kind: 'allow' }
  if (facts.priorDenials >= DENIAL_CAP) {
    const rules = broken.map((v) => v.rule)
    return {
      kind: 'allow-after-denials',
      rules,
      additionalContext: `ask-gate: allowed after ${DENIAL_CAP} denials; broke rules ${rules.join(', ')}. Record the miss under ## Guesses.`,
    }
  }
  return { kind: 'deny', rule: first.rule, reason: `ask-gate rule ${first.rule}: ${first.reason}` }
}
