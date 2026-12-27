// REGEX-246: the frozen prose classifier of a parked question's owner-only class. A thread tags its own question (`Owner-only: <class>`, see taggedClasses); when it does not, KIND_PATTERNS
// match the wording of the question. The one file that holds these patterns; scripts/lint-regex-baseline.json allowlists it. `src/core/answer-pass.ts` re-exports `ownerOnlyMatch`.
import { currentOwner } from './owner.js'

const KIND_PATTERNS: Readonly<Record<string, readonly RegExp[]>> = {
  secret: [
    /\b(secrets?|tokens?|passwords?|api[ -]?keys?|credentials?|private keys?)\b/i,
    /\b(?:admin|maintain|write)\s+(?:access|role|permissions?)\b/i,
    /\b(?:hold|grant|change|revoke)\b[^.?\n]{0,30}\b(?:admin|maintain|permissions?|access)\b/i,
  ],
  'service-restart': [/\brestart(?:s|ed|ing)?\b[^.?\n]{0,60}\b(service|daemon|launchd|bridge|hub|server|agent|t3)\b/i, /\b(service|daemon|launchd|bridge|hub|server|agent)\b[^.?\n]{0,40}\brestart/i],
  'network-outage': [/\boutage\b/i, /\b(network|tailnet|tailscale|vpn|wi-?fi|internet)\b[^.?\n]{0,40}\b(down|unreachable|offline|dropped|lost)\b/i],
  'owner-done-when': [/\b(?:owner|James):/],
  'epic-closure': [/\bclos(?:e|es|ed|ing)\b[^.?\n]{0,40}\bepic\b/i, /\bepic\b[^.?\n]{0,40}\bclos(?:e|ure|ing)\b/i],
  'production-merge': [/\b(?:develop|staging|release)\b\s*(?:->|→|=>|into|to)\s*\b(?:main|prod|production)\b/i, /\bpromot\w*\b[^.?\n]{0,40}\b(?:production|main|prod)\b/i, /\b(?:merge|ship|deploy)\w*\b[^.?\n]{0,30}\b(?:to|into)\s+(?:production|prod|main)\b/i],
  'spec-approval': [/\bapprov\w*\b[^.?\n]{0,40}\b(?:spec|story|epic)\b/i, /\b(?:spec|story)\b[^.?\n]{0,30}\bapproval\b/i],
  'pr-review': [/\bneeds-review\b/i, /\bpr-review\b/i],
  'physical-action': [/\b(sudo|hardware|usb|plug(?:ged)? in|power cycle|physical(?:ly)?)\b/i, /\b(?:confirmation|verification) (?:email|link)\b/i, /\b(?:his|her|their|the owner's) inbox\b/i],
  // docketship#2958: the five classes the owner's approval rules add (reqts/picker-home-redesign.md, piece 3). Each pattern is narrow: a class matched by prose alone sends an ordinary question to the owner, so the `owner-only: <class>` first line is the usual route.
  irreversible: [/\birreversibl[ey]\b/i, /\b(?:delete|drop|purge|wipe|destroy)\b[^.?\n]{0,40}\b(?:data|files?|branches?|tables?|records?|database|rows?|buckets?|volumes?)\b/i],
  'outside-worktree': [/\boutside (?:the |this |its |a )?(?:thread's )?(?:worktree|branch)\b/i],
  architecture: [/\barchitectur(?:e|al)\b[^.?\n]{0,40}\b(?:change|decision|shift|rewrite)\b/i, /\b(?:change|changes|changing)\b[^.?\n]{0,40}\barchitecture\b/i],
  // The owner, 2026-11-16: product and business calls, and changes that reach the mechanical engineering, stay the owner's.
  executive: [/\b(?:product|business|pricing|executive|strategic)\s+(?:decision|direction|call|strategy|priority)\b/i],
  'mech-eng': [/\bmechanical(?: engineering)?\b/i, /\bMechE\b/i],
  partner: [/\b(?:contact|email|message|notify|reach(?:es|ed|ing)? out to)\w*\b[^.?\n]{0,40}\bpartners?\b/i],
}

const SPEND_THRESHOLD_USD = 25
const SPEND_ALWAYS = /\b(billing|purchase|subscribe|subscription|upgrade (?:the )?plan|invoice)\b/i
const SPEND_RECURRING = /\b(month|monthly|year|yearly|annual|annually|recurring|per month|\/mo|plan)\b/i
const SPEND_UNQUANTIFIED = /(?<![/-])\b(?:spend|spending|pay(?:ing)? for)\b(?![-/])/i
const DOLLAR_AMOUNT = /\$\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?/g

/** Recurring or account-level spend always stays owner-only; explicit one-off dollar amounts match only at or above $25, and hyphenated identifiers like `acme/spend-tool` do not match. */
function matchesSpend(question: string): boolean {
  if (SPEND_ALWAYS.test(question)) return true
  const amounts = [...question.matchAll(DOLLAR_AMOUNT)].map((m) => Number(`${m[1]!.replace(/,/g, '')}.${m[2] ?? '0'}`))
  if (amounts.length > 0) return SPEND_RECURRING.test(question) || amounts.some((amount) => amount >= SPEND_THRESHOLD_USD)
  return SPEND_UNQUANTIFIED.test(question)
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** reqts/answer-pass-reads-tag.md: the words a tag line may start with before `-only:`: `owner`, the owner's login, and the first word of the owner's name (`James-only:`). */
function tagPrefixes(): string {
  const { login, name } = currentOwner()
  const first = name.trim().split(/\s+/)[0] ?? ''
  return ['owner', login, first].filter((word, i, all) => /^[A-Za-z]\w*$/.test(word) && word.toLowerCase() !== 'the' && all.indexOf(word) === i).map(escapeRe).join('|')
}

/** The classes a thread tagged on its own question (briefs: `src/templates/_contract.md`), in the order they appear. Two shapes, both read from any line:
 *  - a line `Owner-only: <class>` (or `<owner name>-only: <class>`, behind the page's `Asking: ` prefix when it has one); every word of the line counts, so `Owner-only: irreversible. James: copy it` names `irreversible`.
 *  - the class `splitTag` (src/core/decision.ts) strips into `Decision.tag`: the question opens with the class, an optional `HIGH:` before it, and a period or a newline after it. */
function taggedClasses(question: string): string[] {
  const out: string[] = []
  const lead = /^\s*(?:Asking:\s*)?(?:HIGH:\s*)?([A-Za-z][A-Za-z-]*)(?:\.\s+|\s*\n)/.exec(question)?.[1]
  if (lead !== undefined) out.push(lead.toLowerCase())
  const line = new RegExp(`^[ \\t>*_-]*(?:Asking:[ \\t]*)?(?:${tagPrefixes()})-only[ \\t]*:[ \\t]*(\\S[^\\n]*)$`, 'gim')
  for (const found of question.matchAll(line)) out.push(...(found[1] ?? '').toLowerCase().split(/[^a-z0-9-]+/).filter((word) => word !== ''))
  return out
}

/** The first entry of `list` the question falls under: a class the thread tagged on it (see `taggedClasses`) when `list` holds it, else a kind's name when its pattern matches, else a free entry when the question contains it (case-insensitive). Null when none does. */
export function ownerOnlyMatch(question: string, list: readonly string[]): string | null {
  const tags = taggedClasses(question)
  const tagged = list.find((entry) => tags.includes(entry.toLowerCase()))
  if (tagged !== undefined) return tagged
  for (const entry of list) {
    if (entry === 'spend') {
      if (matchesSpend(question)) return entry
      continue
    }
    const patterns = KIND_PATTERNS[entry]
    if (patterns === undefined ? question.toLowerCase().includes(entry.toLowerCase()) : patterns.some((p) => p.test(question))) return entry
  }
  return null
}
