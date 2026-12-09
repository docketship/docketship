// Row lifecycle (reqts/row-lifecycle.md §5.3): the `GOAL:` line a Start thread ends its first reply with. Pure.

/** PICKER-11: the marker a thread puts at the start of a reply line to hand its Done-when to `/goal`. */
export const GOAL_MARKER = 'GOAL:'

/**
 * PICKER-11: the condition a reply hands to `/goal`: the text after `GOAL:` on the last line that
 * starts with it, through the end of the reply, trimmed. An empty condition is no match.
 */
export function parseGoalLine(reply: string): string | null {
  const lines = reply.replace(/\r\n/g, '\n').split('\n')
  for (let index = lines.length - 1; index >= 0; index--) {
    // A model may wrap the marker in markdown: `GOAL: x`, **GOAL:** x, > GOAL: x, - GOAL: x.
    const wrapper = /^[\s`*>]*(?:-\s+[\s`*>]*)?/.exec(lines[index] ?? '')?.[0] ?? ''
    const line = (lines[index] ?? '').slice(wrapper.length)
    if (!line.startsWith(GOAL_MARKER)) continue
    let first = line.slice(GOAL_MARKER.length)
    const bold = wrapper.includes('**')
    const tick = wrapper.includes('`')
    // The closing half of a wrapper that opened before the marker.
    if (bold) first = first.replace(/^\*\*/, '')
    if (tick) first = first.replace(/^`/, '')
    let condition = [first, ...lines.slice(index + 1)].join('\n').trim()
    if (bold && condition.endsWith('**')) condition = condition.slice(0, -2).trim()
    if (tick && condition.endsWith('`')) condition = condition.slice(0, -1).trim()
    return condition === '' ? null : condition
  }
  return null
}
