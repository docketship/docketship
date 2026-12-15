import type { MarkdownNode } from './ast.ts'

/** The child nodes of a node, in source order. */
export function childrenOf(node: MarkdownNode): MarkdownNode[] {
  switch (node.type) {
    case 'list':
    case 'options':
      return node.items
    case 'text':
    case 'code-span':
    case 'fence':
    case 'other':
      return []
    default:
      return node.children
  }
}

/** Every node under `node` (and `node` itself), depth first in source order. */
export function* walk(node: MarkdownNode): Generator<MarkdownNode> {
  yield node
  for (const child of childrenOf(node)) yield* walk(child)
}

const isInline = (node: MarkdownNode): boolean => node.type === 'text' || node.type === 'code-span' || node.type === 'link'

function textOf(node: MarkdownNode): string {
  switch (node.type) {
    case 'text':
    case 'code-span':
    case 'fence':
      return node.text
    case 'section':
      return [node.title, ...node.children.map(textOf)].join('\n')
    case 'other':
      return ''
    default:
      return plainText(childrenOf(node))
  }
}

/** The text of nodes without markup: inline nodes join directly, block nodes join with a newline. */
export function plainText(nodes: readonly MarkdownNode[]): string {
  return nodes.map(textOf).join(nodes.every(isInline) ? '' : '\n')
}
