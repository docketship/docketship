// docketship#4067: the plain words of a needs-you card. Raw error output, a thread's `WAITING ON` line, a literal `\n` and a full SHA never reach a question. Pure.

/** `Command failed: gh pr merge ...` and the rest of that sentence: a runner's error, which says nothing the owner can act on. */
const COMMAND_FAILED = /\b(?:merge refused:\s*)?Command failed:[^\n]*?(?=\.\s+[A-Z]|[?!]|\n|$)/gi
/** `WAITING ON james:` or `WAITING ON merge #582:` as a thread wrote its ending; the question says the same in lower case. */
const WAITING_ON = /\bWAITING ON\b/g
/** A full 40-character commit SHA; the question keeps the 7 characters the owner knows. */
const FULL_SHA = /\b([0-9a-f]{7})[0-9a-f]{33}\b/g
/** The line break a thread wrote as the two characters `\` and `n`, which a JSON round trip or a shell leaves in the text. */
const LITERAL_BREAK = /\\n/g

/** The text with each literal `\n` turned into the line break it stands for. */
export const breaksOf = (text: string): string => text.replace(LITERAL_BREAK, '\n')

/** A reason a thread or the hub wrote, cut to one sentence that ends in one period. */
export function oneSentence(text: string): string {
  return text.trim().replace(/[.\s]+$/, '')
}

/** The first paragraph of a question and the paragraphs after it. A literal `\n\n` and a real blank line both split. */
export function splitParagraphs(text: string): { head: string; rest: string } {
  const [head = '', ...rest] = breaksOf(text).split(/\n\s*\n/)
  return { head: head.trim(), rest: rest.join('\n\n').trim() }
}

/** The words the card's why gets from the paragraphs a question carried after its first: `Why: ...` becomes the sentence itself. */
export function whyFromRest(rest: string): string {
  return rest.replace(/^(?:Why|Context)\s*:\s*/i, '').replace(LITERAL_BREAK, ' ').replace(/\s+/g, ' ').trim()
}

/** The question line of a card, with every flaw the owner has seen on a live card taken out. */
export function plainQuestion(text: string): string {
  return splitParagraphs(text).head
    .replace(COMMAND_FAILED, 'a command failed')
    .replace(WAITING_ON, 'waiting on')
    .replace(FULL_SHA, '$1')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The card head's "checked 3 min ago": when the hub last read GitHub for the card's issue or PR. Null for a missing or unparseable time. */
export function checkedAgo(checkedAt: string | undefined, nowMs: number): string | null {
  const at = checkedAt === undefined ? Number.NaN : Date.parse(checkedAt)
  if (!Number.isFinite(at)) return null
  const minutes = Math.max(0, Math.floor((nowMs - at) / 60_000))
  if (minutes < 1) return 'checked just now'
  if (minutes < 60) return `checked ${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `checked ${hours} h ago` : `checked ${Math.round(hours / 24)} d ago`
}

/** The lines of the "Cleared since your last visit" strip: rows with one cause share a line (`#1730 and #2290: the issues closed on GitHub.`); a cause of its own reads `#1882: <its sentence>`. */
export function clearedLines(cleared: ReadonlyArray<{ kind: string; ref: string; text: string }>): string[] {
  const shared = new Map<string, string[]>()
  const lines: Array<{ order: number; line: string }> = []
  cleared.forEach((c, order) => {
    if (c.kind === 'other') lines.push({ order, line: `${c.ref}: ${c.text}` })
    else shared.set(`${c.kind}\u0000${c.text}`, [...(shared.get(`${c.kind}\u0000${c.text}`) ?? []), c.ref])
  })
  for (const [key, refs] of shared) {
    const first = cleared.findIndex((c) => `${c.kind}\u0000${c.text}` === key)
    lines.push({ order: first, line: `${refs.length === 1 ? refs[0]! : `${refs.slice(0, -1).join(', ')} and ${refs.at(-1)}`}: ${key.split('\u0000')[1]!}.` })
  }
  return lines.sort((a, b) => a.order - b.order).map((l) => l.line)
}
