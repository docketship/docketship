// #4272: each work rule that cites an incident names the test, lint or gate that enforces it. Pure: the caller supplies the path check.

const INCIDENT = /#\d+|\b\d{4}-\d{2}-\d{2}\b/
const CHECK_NONE = /Check: none \(([^)]*\S[^)]*)\)/
const CHECK_PATHS = /Check: (`[^`]+`(?:, `[^`]+`)*)/

/** Splits rules text into bullets: a line starting `- ` plus every following line up to the next top-level bullet or a blank line. */
function bullets(text: string): string[] {
  const out: string[] = []
  let current: string[] | undefined
  for (const line of text.split('\n')) {
    if (line.startsWith('- ')) {
      if (current) out.push(current.join('\n'))
      current = [line]
    } else if (line.trim() === '') {
      if (current) out.push(current.join('\n'))
      current = undefined
    } else if (current) current.push(line)
  }
  if (current) out.push(current.join('\n'))
  return out
}

/**
 * One message per bullet that cites an incident (`#<n>` or a `YYYY-MM-DD` date) and has no valid `Check:` clause. A valid clause is
 * `Check: \`<path>\`` (several paths comma-separated, each existing under the repo root) or `Check: none (<why>)`.
 */
export function ruleChecksProblems(text: string, pathExists: (repoPath: string) => boolean): string[] {
  const problems: string[] = []
  for (const bullet of bullets(text)) {
    if (!INCIDENT.test(bullet)) continue
    const name = bullet.slice(2, 60).split('\n')[0]
    if (CHECK_NONE.test(bullet)) continue
    const paths = CHECK_PATHS.exec(bullet)
    if (paths === null) {
      problems.push(`work rule "${name}" cites an incident and has no \`Check:\` clause naming a path or \`none (<why>)\``)
      continue
    }
    for (const quoted of (paths[1] ?? '').split(', ')) {
      const path = quoted.slice(1, -1)
      if (!pathExists(path)) problems.push(`work rule "${name}" names \`Check: ${path}\`, which does not exist`)
    }
  }
  return problems
}
