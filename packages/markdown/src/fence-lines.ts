// REGEX-240: the source lines a fenced block covers, for a reader that works a line at a time (the story-outcome fold, `normalizeIssueBody`) and must leave a fence's lines alone.
import type { MarkdownNode } from './ast.ts'
import { positionOf, type Position } from './position.ts'
import { walk } from './walk.ts'

/** The 1-based first and last source line of every fenced block under `node` (backtick or tilde fence), the opening and closing fence lines included, in source order. An indented code block is no fence here. An unclosed fence runs to the end. */
export function fenceRanges(node: MarkdownNode): Position[] {
  const ranges: Position[] = []
  for (const child of walk(node)) {
    const at = child.type === 'fence' && child.style === 'fenced' ? positionOf(child) : undefined
    if (at !== undefined) ranges.push(at)
  }
  return ranges
}

/** Each source line of a fenced block under `node`, opening and closing fence lines included. */
export function fenceLines(node: MarkdownNode): Set<number> {
  const lines = new Set<number>()
  for (const { line, end } of fenceRanges(node)) for (let at = line; at <= end; at++) lines.add(at)
  return lines
}
