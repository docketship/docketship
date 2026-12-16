// REGEX-246: the frozen wording patterns of the AskUserQuestion gate (reqts/question-tiers.md): the question text a deny rule reads. The one file that holds these patterns;
// scripts/lint-regex-baseline.json allowlists it. `src/core/ask-gate.ts` imports them.

/** A URL or a slash-separated file path with an extension: something the owner can open in T3's preview panel. */
export const PREVIEW_REF = /https?:\/\/\S+|(?:^|[\s"'`(])(?:\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)+\.\w+/
export const REFERS_ABOVE = /\babove\b|\bthe draft\b|\bthe command\b|\bthe text\b|\bthose\s+[a-z]+/i
export const TMP_PATH = /(?:^|[\s"'`(=])(?:\/private)?\/tmp\//
export const SECRET_ASK = /\b(?:paste|provide|send|share|give|enter|type|what(?:'s| is)|need)\b[^?\n]{0,60}\b(?:api[ -]?key|token|password|passphrase|secret|client secret)\b|\b(?:api[ -]?key|token|password|secret)\b[^?\n]{0,30}\b(?:paste|here|value)\b/i
export const TIER0 = [
  /\b(?:start|starting|launch|boot|run|running)\b[^?\n]{0,30}\b(?:docker|orbstack)\b|\b(?:docker|orbstack)\b[^?\n]{0,30}\b(?:start|starting|launch|boot|running)\b/i,
  /\/record\b/i,
  /\b(?:add|set|apply|remove|swap|change|mark|update)\b[^?\n]{0,30}\b(?:labels?|status)\b/i,
  /confirm[^?\n]{0,40}\bguess/i,
]
export const MAIN_BRANCH = /(?:->|→|\binto|\bto|\bonto|\bpush|\bpromote|\bmerge|\bbranch)[^?\n]{0,20}\bmain\b|`main`|\bmain\s+branch\b/i
export const TIER2_TRIGGER = /\bforce-push\b|\bsecrets?\b|\bbilling\b/i
