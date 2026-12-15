// REGEX-240: the source lines a block node covers, so a reader that rewrites or quotes a body line (`normalizeIssueBody`, the Done-when item rows) finds that line from the node.
// Held outside the nodes (a WeakMap keyed by node) so a node stays plain data that `toEqual` compares by its fields alone.
import type { MarkdownNode } from './ast.ts'

/** The 1-based first and last source line of a block node. A list that follows a label paragraph (`Done when:`) starts at the label's line. */
export interface Position {
  line: number
  end: number
}

const positions = new WeakMap<object, Position>()

export function place<T extends MarkdownNode>(node: T, line: number, end: number): T {
  positions.set(node, { line, end })
  return node
}

/** The source lines of a block node, a list item or a checkbox; undefined for an inline node and for a node a caller built by hand. */
export function positionOf(node: MarkdownNode): Position | undefined {
  return positions.get(node)
}
