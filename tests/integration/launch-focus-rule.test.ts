import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ActionOp } from '../../src/core/model.js'

// docketship#574: a launch brings its thread forward only when James's next step is inside that thread (`thread-on-this`, `answer`).
// Every other launch runs in the background. reqts/row-actions-ux.md §2 and reqts/row-lifecycle.md §5.5 state the rule.
// docketship#2292: the focus itself is tested at the hub's verbs (tests/integration/hub/row-parity-focus.test.ts); this file pins the spec table.
const forward: ActionOp[] = ['thread-on-this', 'answer']
const background: ActionOp[] = ['start', 'start-new', 'retry', 'answer-with-text', 'review', 'define', 'verify', 'unblock', 'fix']

describe('reqts/row-actions-ux.md §2 op table (#574)', () => {
  const column = new Map<string, string>()
  for (const line of readFileSync(join(import.meta.dirname, '../../reqts/row-actions-ux.md'), 'utf8').split('\n')) {
    const cells = line.split('|').map((c) => c.trim())
    if (cells.length === 8 && /^`[a-z-]+`$/.test(cells[1] ?? '')) column.set((cells[1] ?? '').slice(1, -1), cells[6] ?? '')
  }

  it.each(forward)('says %s brings its thread forward', (op) => expect(column.get(op)).toBe('yes'))
  it.each(background)('says %s does not', (op) => expect(column.get(op)).toBe('no'))
  it.each(['open', 'open-pr', 'open-blocker'])('says %s shows its target', (op) => expect(column.get(op)).toBe('yes'))
})
