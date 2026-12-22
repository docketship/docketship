// docketship#3795, docketship#4983: the issue and PR refs a card's text names. It imports nothing, so a card writer and the served-card check can both read it. Pure.
const REF = /(?:\bPR\s+|(?<![\w/.-])#)(\d+)\b/gi

/** The ref right after "merge". A ref with a repo between them (`merge o/r PR 12`) is another repo's, and does not match. */
const MERGE_ASK_REF = /\bmerge\s+(?:PR\s+#?|#)(\d+)\b/gi

/** The numbers a question asks the owner to merge (`merge PR 12`, `merge #12`). A number it names in any other way is context or evidence and says nothing about whether the question still holds. */
export function mergeAskedNumbers(question: string): number[] {
  return [...question.matchAll(MERGE_ASK_REF)].map((m) => Number(m[1]))
}

/** `text` with every `PR 12` and `#12` put in words (`PR #12` as `a PR`, `#12` as `a linked item`), for a card question that quotes another thread's text and must not be judged by the rows it names. */
export function withoutRefs(text: string): string {
  return text.replace(/\bPR\s+#?\d+\b/gi, 'a PR').replace(REF, 'a linked item')
}
