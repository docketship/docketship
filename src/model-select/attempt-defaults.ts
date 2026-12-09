import { type Category, type Lane, type SelectedModel } from './types.js'

// docketship#4105, reqts/parallel-attempts.md "Models": the Start menu's default fill for N attempts is the story row's Claude-lane model, the same row's OpenRouter-lane model, then the
// next row's two lanes, from the table in reqts/auto-model-select.md. The deep row has none above it, so its next row is daily-coding.

/** The row after `category` for the fill: the next one down, or daily-coding for the deepest. */
function nextRow(category: Category): Category {
  if (category === 'menial') return 'daily-coding'
  if (category === 'deep') return 'daily-coding'
  return 'deep'
}

/** `count` models (2 to 4), each a copy of a table cell, so an edit of one attempt leaves the table alone. */
export function attemptDefaults<M extends SelectedModel>(table: Record<Category, Record<Lane, M>>, category: Category, count: number): M[] {
  const next = nextRow(category)
  const order = [table[category].claude, table[category].openrouter, table[next].claude, table[next].openrouter]
  return order.slice(0, count).map((cell) => structuredClone(cell))
}
