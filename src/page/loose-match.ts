// docketship#5466: the text match behind the Rows filter and the Setup repo search. Case and punctuation do not count (`auth login` finds `auth-login`),
// and a query of five letters or more survives one slip: a wrong, missing, extra or swapped letter (`lgoin` finds `login`).

/** Fewest letters a query needs before one slip is forgiven; a shorter query would match nearly everything. */
const TYPO_MIN_LENGTH = 5

/** `s` lower-cased with every character that is not a letter or a digit removed. */
function squash(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

/** True when `a` and `b` differ by one wrong, missing, extra or swapped adjacent letter, or are equal. */
function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false
  if (a.length === b.length) {
    const wrong: number[] = []
    for (let i = 0; i < a.length && wrong.length < 3; i++) if (a[i] !== b[i]) wrong.push(i)
    if (wrong.length < 2) return true
    return wrong.length === 2 && wrong[1] === wrong[0]! + 1 && a[wrong[0]!] === b[wrong[1]!] && a[wrong[1]!] === b[wrong[0]!]
  }
  const [shorter, longer] = a.length < b.length ? [a, b] : [b, a]
  let i = 0
  while (i < shorter.length && shorter[i] === longer[i]) i++
  return shorter.slice(i) === longer.slice(i + 1)
}

/** True when some stretch of `text` is within one slip of `needle`. */
function containsWithOneSlip(needle: string, text: string): boolean {
  if (needle.length < TYPO_MIN_LENGTH) return false
  for (const width of [needle.length, needle.length - 1, needle.length + 1]) {
    for (let at = 0; at + width <= text.length; at++) if (withinOneEdit(needle, text.slice(at, at + width))) return true
  }
  return false
}

/** True when `needle`'s characters appear in `text` in order. */
function isSubsequence(needle: string, text: string): boolean {
  let from = 0
  for (const ch of needle) {
    const at = text.indexOf(ch, from)
    if (at === -1) return false
    from = at + 1
  }
  return true
}

/** The query's characters appear in `text` in order (`pkr` finds `picker`), or `text` holds the query within one slip. A query with no letter or digit matches everything. */
export function looseMatches(query: string, text: string): boolean {
  const needle = squash(query)
  if (needle === '') return true
  const haystack = squash(text)
  return isSubsequence(needle, haystack) || containsWithOneSlip(needle, haystack)
}

/** `text` holds the query whole, or within one slip. A query with no letter or digit matches everything. For a short name such as a repo, where an in-order match would be too loose. */
export function looseContains(query: string, text: string): boolean {
  const needle = squash(query)
  if (needle === '') return true
  const haystack = squash(text)
  return haystack.includes(needle) || containsWithOneSlip(needle, haystack)
}
