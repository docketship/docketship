// docketship#3795, docketship#4983: the issue and PR refs a card's text names. It imports nothing, so a card writer and the served-card check can both read it. Pure.
const REF = /(?:\bPR\s+|(?<![\w/.-])#)(\d+)\b/gi

/** The numbers a card's text names as `PR 12` or `#12`. */
export function namedNumbers(text: string): number[] {
  return [...text.matchAll(REF)].map((m) => Number(m[1]))
}

/** `text` with every ref {@link namedNumbers} reads put in words (`PR #12` as `a PR`, `#12` as `a linked item`), for a card question that quotes another thread's text and must not be judged by the rows it names. */
export function withoutRefs(text: string): string {
  return text.replace(/\bPR\s+#?\d+\b/gi, 'a PR').replace(REF, 'a linked item')
}
