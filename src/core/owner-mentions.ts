// REGEX-247: where a text names the owner. `card-reason.ts` writes each mention as "you"; the brief check, the ask-gate and the card lint list each mention as a third-person problem.
// One scan with no regex over a name list: a mention is a whole word (or phrase) that the owner goes by. Pure.

/** One place a text names the owner: `found` is the text as written, `name` the entry of the name list it matched. */
export interface Mention {
  start: number
  end: number
  found: string
  name: string
}

/** The phrase the default owner goes by, and the generic third-person way to name any owner. */
export const THE_OWNER = 'the owner'

const isWord = (ch: string | undefined): boolean => ch !== undefined && /\w/.test(ch)

/**
 * The names a text may call the owner: "the owner", each full name, and its first word when that word has three or more characters. Longest first.
 * A full name of "the owner" (the default owner) adds nothing more.
 */
export function ownerNameList(fullNames: readonly string[]): string[] {
  const names = new Set<string>([THE_OWNER])
  for (const full of fullNames) {
    const name = full.trim()
    if (name.length < 2 || name.toLowerCase() === THE_OWNER) continue
    names.add(name)
    const first = name.split(/\s+/)[0] ?? ''
    if (first.length >= 3 && first.toLowerCase() !== 'the') names.add(first)
  }
  return [...names].sort((a, b) => b.length - a.length)
}

/** The GitHub login as a name a text may use (`@login` or `login`); `undefined` for the placeholder login of the default owner. */
export const usableLogin = (login: string): string | undefined => (login.length >= 2 && login !== 'owner' ? login : undefined)

/**
 * Each place `text` names the owner, left to right, none overlapping. A name matches as a whole word in any case, with these exceptions that keep a
 * word from being mistaken for a person: a lowercase match of a name that has capitals stays (a first name that is also a verb, `Grant`, does not turn `grant` into a mention),
 * and a name that continues as `-word` is part of a longer term (`the owner-only`). The `login` also matches with a leading `@`.
 */
export function mentionsOf(text: string, names: readonly string[], login?: string): Mention[] {
  const lower = text.toLowerCase()
  const all: Mention[] = []
  const scan = (name: string, isLogin: boolean): void => {
    const needle = name.toLowerCase()
    for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + 1)) {
      const end = at + needle.length
      const start = isLogin && text[at - 1] === '@' ? at - 1 : at
      if (isWord(text[start - 1]) || text[start - 1] === '@') continue
      if (isWord(text[end]) || (text[end] === '-' && isWord(text[end + 1]))) continue
      const found = text.slice(start, end)
      if (!isLogin && found === found.toLowerCase() && name !== name.toLowerCase()) continue
      all.push({ start, end, found, name })
    }
  }
  for (const name of names) scan(name, false)
  if (login !== undefined) scan(login, true)
  all.sort((a, b) => a.start - b.start || b.end - a.end)
  const kept: Mention[] = []
  for (const m of all) if (kept.length === 0 || m.start >= kept[kept.length - 1]!.end) kept.push(m)
  return kept
}

const isHorizontal = (ch: string | undefined): boolean => ch === ' ' || ch === '\t'
const isLetter = (ch: string): boolean => ch.toLowerCase() !== ch.toUpperCase()
/** The first words after `Name,` that make the name a subject (`Dana, who owns it`) or the head of a list (`Dana, and Sam`), never a greeting. */
const NOT_GREETING_WORDS = new Set(['who', 'whom', 'whose', 'which', 'and', 'or', 'but', 'then'])
const CLAUSE_ENDS = '.!?;:\n'

/**
 * docketship#292: a greeting. `Dana, a read-only path does not exist.` and `Question: Dana, how should Claude reach the db?` address the owner by name, so the card drops the name and its comma.
 * `before` is the text ahead of the mention, `rest` the text after it, `found` the mention as written. Null when the mention is no greeting: `the owner`, a mention in the middle of a sentence
 * (`Tell Dana, then merge.`), a name followed by `who`, `which`, `and` or `or`, and a name that opens a list of names (`Dana, Sam, and Alex share the key.`).
 * Otherwise `skip` counts the characters after the mention to drop (the comma and the spaces after it) and `capitalizeNext` says whether the word that follows opens a sentence.
 */
export function vocativeComma(before: string, rest: string, found: string, isTheOwner: boolean): { skip: number; capitalizeNext: boolean } | null {
  if (isTheOwner) return null
  let k = before.length
  while (k > 0 && isHorizontal(before[k - 1])) k--
  const prev = k === 0 ? undefined : before[k - 1]
  if (prev !== undefined && !'\n.!?:'.includes(prev)) return null
  if (rest[0] !== ',' || !isHorizontal(rest[1])) return null
  let skip = 1
  while (isHorizontal(rest[skip])) skip++
  const after = rest.slice(skip)
  if (after === '' || after[0] === '\n') return null
  let word = 0
  while (word < after.length && isLetter(after[word]!)) word++
  if (NOT_GREETING_WORDS.has(after.slice(0, word).toLowerCase())) return null
  let stop = 0
  while (stop < after.length && !CLAUSE_ENDS.includes(after[stop]!)) stop++
  const clause = after.slice(0, stop)
  const comma = clause.indexOf(',')
  if (comma >= 0) {
    const item = clause.slice(0, comma).trim()
    const tail = clause.slice(comma + 1).trim().toLowerCase()
    if (item !== '' && item.split(/\s+/).length <= 3 && (tail.startsWith('and ') || tail.startsWith('or '))) return null
  }
  const capitalizeNext = prev === undefined ? /^\p{Lu}/u.test(found.replace(/^@/, '')) : prev !== ':'
  return { skip, capitalizeNext }
}
