const SUMMARY_HEADER = /==\s*summary/i
// An indented line inside the block is one report line (`pass ...`, `FAIL ...`, `env-differs ...`); a result word also counts unindented.
const SUMMARY_RESULT = /^(?:\s+\S|\s*(?:pass|fail|skip|ok)\b)/i
const URL = /https?:\/\/[^\s)>"]+/gi

/** docketship#1685: a PR body without the `scripts/test.sh` summary block (`== summary` and the indented report lines after it, `env-differs` included) and without URLs, so a `merge_hold.hold` pattern matches the author's words and not the hygiene report or a link's query string. */
export function holdMatchText(body: string): string {
  const kept: string[] = []
  let inSummary = false
  for (const line of body.split('\n')) {
    if (SUMMARY_HEADER.test(line)) inSummary = true
    else if (inSummary && SUMMARY_RESULT.test(line)) continue
    else {
      inSummary = false
      kept.push(line)
    }
  }
  return kept.join('\n').replace(URL, ' ')
}
