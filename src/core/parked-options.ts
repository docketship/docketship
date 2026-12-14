// docketship#3656: a thread parks its question as one bullet: the question, its context, `Options: (a) ...; (b) ...` and `Claude's default: (b), because ...`.
// docketship#3780: a thread also writes the options unlettered (`Options: x; y; or z.`), with `Claude recommends ...` and `Default Claude takes if nobody answers: ...`.
// This splits that bullet into the parts the card draws, so the card asks one sentence, lists the options as choices and shows the thread's own pick.

/** One option of a parked bullet: `label` is the clause before its first comma or parenthesis (the whole text when unlettered), `text` is the whole option. */
interface ParkedOption { letter: string; label: string; text: string }

/** A parked bullet taken apart. `recommended` is the letter the thread named as its default, `reason` the fact it gave for it.
 *  `stated` is a `Claude recommends ...` sentence from the context, which names no option letter. `fallback` is what the thread does when nobody answers. */
export interface ParkedQuestion { question: string; context: string; options: ParkedOption[]; recommended: string | null; reason: string | null; stated: string | null; fallback: string | null }

const OPTIONS_AT = /\bOptions?:\s*/i
const LETTERED = /^\(a\)\s/i
const DEFAULT_AT = /\bClaude(?:'|’)s (?:default|recommendation|pick):\s*\(?([a-z])\)?\s*[,:.]?\s*(?:because\s+)?/i
const FALLBACK_AT = /\bDefault Claude takes if (?:nobody|no one) answers:\s*/i
const OPTION_SPLIT = /;\s*(?=\([b-z]\)\s)/
const PLAIN_SPLIT = /;\s*(?:or\s+)?/
// docketship#210: a line after the options that states the thread's own pick (`Claude recommends (b): ...`, `Claude's recommendation: ...`, `Recommendation: ...`, `Default: ...`) is not part of the last option.
const TRAILING_PICK = /\s*\b(?:Claude(?:'|’)s recommendation|Claude recommends|Recommendation|Recommended|Default)\b(?:\s*\(([a-z])\))?\s*:\s*(?:\(([a-z])\)\s*[,:.]?\s*)?(?:because\s+)?/i
const STATED = /\bClaude recommends\b[\s\S]*?[.?!](?=\s|$)/i

const trimEnd = (text: string): string => text.trim().replace(/[.;\s]+$/, '')

/** The text of one option without its `(a) ` prefix, and the short label a button can carry. */
function optionOf(raw: string): ParkedOption | null {
  const m = /^\(([a-z])\)\s+([\s\S]+)$/.exec(raw.trim())
  if (m === null) return null
  const text = trimEnd(m[2]!)
  const label = trimEnd(text.split(/\s*[(,]/)[0] ?? text)
  return label === '' ? null : { letter: m[1]!, label, text }
}

/** An unlettered option is its own label: a clause such as `set up key pair, security group, ...` has no shorter name to cut it to. */
const plainOptions = (listed: string): ParkedOption[] =>
  listed.split(PLAIN_SPLIT).map(trimEnd).filter((text) => text !== '').map((text, i) => ({ letter: String.fromCharCode(97 + i), label: text, text }))

/** The parts of a parked bullet that lists at least two options after a question sentence (lettered `(a)`, or separated by semicolons); null for any other text. */
export function parseParkedQuestion(text: string): ParkedQuestion | null {
  const open = OPTIONS_AT.exec(text)
  if (open === null || open.index <= 0) return null
  const lead = text.slice(0, open.index).trim()
  const rest = text.slice(open.index + open[0].length)
  const fallbackAt = FALLBACK_AT.exec(rest)
  const body = fallbackAt === null ? rest : rest.slice(0, fallbackAt.index)
  const fallback = fallbackAt === null ? '' : trimEnd(rest.slice(fallbackAt.index + fallbackAt[0].length))
  const lettered = LETTERED.test(rest)
  const def = lettered ? DEFAULT_AT.exec(body) : null
  const pick = def === null ? TRAILING_PICK.exec(body) : null
  const listed = def !== null ? body.slice(0, def.index) : pick !== null ? body.slice(0, pick.index) : body
  const options = lettered ? listed.split(OPTION_SPLIT).map(optionOf).filter((o): o is ParkedOption => o !== null) : plainOptions(listed)
  if (options.length < 2) return null
  const end = lead.search(/\?(?:\s|$)/)
  const question = end < 0 ? lead : lead.slice(0, end + 1)
  if (question === '') return null
  const after = lead.slice(question.length).trim()
  const said = STATED.exec(after)
  const context = said === null ? after : `${after.slice(0, said.index)} ${after.slice(said.index + said[0].length)}`.trim().replace(/\s+/g, ' ')
  const named = def !== null ? def[1]! : pick === null ? undefined : (pick[1] ?? pick[2])
  const reason = def !== null ? trimEnd(body.slice(def.index + def[0].length)) : pick === null ? '' : trimEnd(body.slice(pick.index + pick[0].length))
  const recommended = named !== undefined && options.some((o) => o.letter === named.toLowerCase()) ? named.toLowerCase() : null
  // A trailing pick that names no option letter is a statement of the thread's pick, when the context holds none.
  const stated = said !== null ? said[0].trim() : pick !== null && recommended === null && reason !== '' ? trimEnd(body.slice(pick.index).trim()) : null
  return { question, context, options, recommended, reason: reason === '' || recommended === null ? null : reason, stated, fallback: fallback === '' ? null : fallback }
}
