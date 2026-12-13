// #166: a story's `## Overlap` section holds one line for each story the `story related` lookup returned: `supersedes #N`, `extends #N`, or `distinct from #N: <reason>`.
// Pure text: this file reads a body and a candidate list, and judges nothing about whether a line is right.

type OverlapVerb = 'supersedes' | 'extends' | 'distinct from'

export interface OverlapLine {
  verb: OverlapVerb
  number: number
}

/** A story or PR the `story related` lookup returned. */
export interface RelatedCandidate {
  number: number
  title: string
  /** True for a PR line (`PR #N "title": changes <path>`). */
  pr: boolean
  /** Why the lookup returned it (`same epic #1`, `cites src/cli.ts`, `changes src/cli.ts`). */
  reason: string
}

const HEADING = /^#{2,}\s*Overlap\b.*$/im
const NEXT_HEADING = /^#{1,6}\s+\S/m
const LINE = /^\s*[-*]\s+(supersedes|extends|distinct from)\s+#(\d+)\b\s*(?::\s*(.*))?$/i

/** The text under the body's `## Overlap` heading, up to the next heading; empty when the body has none. */
function overlapSection(body: string): string {
  const start = HEADING.exec(body)
  if (start === null) return ''
  const rest = body.slice(start.index + start[0].length)
  const next = NEXT_HEADING.exec(rest)
  return next === null ? rest : rest.slice(0, next.index)
}

/** Every valid line of the `## Overlap` section. A `distinct from` line with no reason is not valid. */
export function parseOverlapLines(body: string): OverlapLine[] {
  const lines: OverlapLine[] = []
  for (const line of overlapSection(body).split(/\r\n|\r|\n/)) {
    const hit = LINE.exec(line)
    if (hit === null) continue
    const verb = (hit[1] ?? '').toLowerCase() as OverlapVerb
    if (verb === 'distinct from' && (hit[3] ?? '').trim() === '') continue
    lines.push({ verb, number: Number(hit[2]) })
  }
  return lines
}

/** The candidates no valid `## Overlap` line names, in lookup order. */
export function candidatesWithoutOverlap(body: string, candidates: readonly RelatedCandidate[]): RelatedCandidate[] {
  const named = new Set(parseOverlapLines(body).map((l) => l.number))
  return candidates.filter((c) => !named.has(c.number))
}

/** The numbers the body's `supersedes` lines name, first-seen order. */
export function supersededNumbers(body: string): number[] {
  return [...new Set(parseOverlapLines(body).filter((l) => l.verb === 'supersedes').map((l) => l.number))]
}

/** One line a refusal or a lint finding prints for a candidate: `#5 "Title" (same epic #1)`. */
const candidateText = (c: RelatedCandidate): string => `${c.pr ? 'PR ' : ''}#${c.number} "${c.title}" (${c.reason})`

/** The message that names every candidate a body leaves without an `## Overlap` line. */
export function missingOverlapMessage(missing: readonly RelatedCandidate[]): string {
  return `the story needs one "## Overlap" line for each related story: \`supersedes #N\`, \`extends #N\` or \`distinct from #N: <reason>\`. No line names: ${missing.map(candidateText).join('; ')}`
}
