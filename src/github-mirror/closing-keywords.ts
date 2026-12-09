// The issues a PR body closes, by GitHub's closing keywords. A PR that reaches the mirror by webhook carries no GitHub-supplied closing list, so this parse stands in until a full PR read lands.

// GitHub links an issue from a PR body by these keywords, as `#N` or `owner/repo#N`.
const CLOSING_REFERENCE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)/gi

// GitHub ignores a keyword inside a code block or code span; fenced blocks (``` or ~~~) and single-line spans are cut before the match.
const CODE = /(```|~~~)[\s\S]*?(?:\1|$)|`[^`\n]*`/g

// docketship#4700: a line that links an issue and leaves it open: it starts with `Refs` or `Part of`, then names one or more issues.
const ISSUE = String.raw`(?:[\w.-]+\/[\w.-]+)?#\d+`
const OPEN_LINK_LINE = new RegExp(String.raw`^[ \t]*(?:[-*+][ \t]+)?(?:refs|part of)[ \t]*:?[ \t]+(${ISSUE}(?:(?:[ \t]*,[ \t]*|[ \t]+and[ \t]+|[ \t]+)${ISSUE})*)`, 'gim')
const EACH_ISSUE = /([\w.-]+\/[\w.-]+)?#(\d+)/g

/** True when a `Refs` or `Part of` line of a PR body names issue `number` of `repo`. A line inside a code block or span does not count. */
export function bodyLinksIssueOpen(body: string, repo: string, number: number): boolean {
  for (const line of body.replace(CODE, '').matchAll(OPEN_LINK_LINE)) {
    for (const match of (line[1] ?? '').matchAll(EACH_ISSUE)) {
      if (Number(match[2]) === number && (match[1] === undefined || match[1].toLowerCase() === repo.toLowerCase())) return true
    }
  }
  return false
}

// docketship#4701: a line that starts with `Refs` or `Part of` and an issue, after any list, quote or bold marker, names that issue without closing it.
const NAMING_LINE = /^[ \t>*+-]*(?:refs?|part[ \t]+of)\b[ \t:*]*(?:[\w.-]+\/[\w.-]+)?#\d+/im

/** True when a PR body links an issue of any repo: a closing keyword, or a `Refs` or `Part of` line. */
export function bodyLinksAnIssue(body: string): boolean {
  const text = body.replace(CODE, '')
  return text.search(CLOSING_REFERENCE) !== -1 || NAMING_LINE.test(text)
}

/** The same-repo issue numbers a PR body closes, sorted. A reference to another repo is dropped. */
export function closingIssuesFromBody(body: string, repo: string): number[] {
  const numbers = new Set<number>()
  for (const match of body.replace(CODE, '').matchAll(CLOSING_REFERENCE)) {
    if (match[1] === undefined || match[1].toLowerCase() === repo.toLowerCase()) numbers.add(Number(match[2]))
  }
  return [...numbers].sort((a, b) => a - b)
}
