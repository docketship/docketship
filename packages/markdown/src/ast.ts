// The node tree `parseMarkdown` returns. Block nodes nest by heading depth; inline nodes are text, code spans and links (emphasis is flattened into its children).

export interface TextNode { type: 'text'; text: string }
export interface CodeSpanNode { type: 'code-span'; text: string }
export interface LinkNode { type: 'link'; href: string; title: string | null; children: InlineNode[] }
export type InlineNode = TextNode | CodeSpanNode | LinkNode

export interface ParagraphNode { type: 'paragraph'; children: InlineNode[] }
/** A fenced block (`style: 'fenced'`) or an indented code block (`style: 'indented'`); `info` is the language word after the opening fence. */
export interface FenceNode { type: 'fence'; info: string; text: string; style: 'fenced' | 'indented' }
export interface QuoteNode { type: 'quote'; children: BlockNode[] }
/** A block with no node of its own (HTML, table, rule, link definition): its source text. */
export interface OtherNode { type: 'other'; raw: string }

export interface ListItemNode { type: 'item'; children: BlockNode[] }
/** A `- [ ]` or `- [x]` list item. */
export interface CheckboxNode { type: 'checkbox'; checked: boolean; children: BlockNode[] }
/** `label` is the text of the one-line paragraph that ends in a colon directly before the list (`Steps`), or null. */
export interface ListNode { type: 'list'; ordered: boolean; label: string | null; items: (ListItemNode | CheckboxNode)[] }

export interface OptionNode { type: 'option'; letter: string; children: BlockNode[] }
/** An `Options:` label followed by consecutive `(a)`, `(b)`, ... items, as a list or as one paragraph. */
export interface OptionsNode { type: 'options'; items: OptionNode[] }

/** A heading and everything up to the next heading of the same or a shallower depth. */
export interface SectionNode { type: 'section'; depth: number; title: string; children: BlockNode[] }

export type BlockNode = SectionNode | ParagraphNode | ListNode | OptionsNode | FenceNode | QuoteNode | OtherNode
export interface DocumentNode { type: 'document'; children: BlockNode[] }
export type MarkdownNode = DocumentNode | BlockNode | InlineNode | ListItemNode | CheckboxNode | OptionNode
