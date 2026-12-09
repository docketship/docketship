// docketship#2904: the elements reqts/frame-dashboard-v2.md requires on the wall frame, checked by tests/unit/frame-page.test.tsx, which the design loop's frame guard runs.
// A failed check returns a line that starts `required element <selector>`; src/adapters/design-loop.ts copies such lines into a reverted round's reason.

/** Only elements named in reqts/frame-dashboard-v2.md belong here; the check judges no taste. `.topbar .heartbeat` is the status band's heartbeat dot (reqts/frame-dashboard-v2.md, "Screen", the band). */
const REQUIRED_SELECTORS: readonly string[] = ['.topbar .heartbeat']

/** Why `el` cannot be seen, or null: its own computed style, then each ancestor's display and opacity. jsdom has no layout, so a zero width or height is read from the computed style. */
function hiddenReason(el: Element): string | null {
  for (let node: Element | null = el; node !== null; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (style.display === 'none') return 'display: none'
    if (style.opacity === '0') return 'opacity: 0'
    if (node === el) {
      if (style.visibility === 'hidden' || style.visibility === 'collapse') return `visibility: ${style.visibility}`
      for (const side of ['width', 'height'] as const) if (parseFloat(style[side]) === 0) return `${side}: ${style[side]}`
    }
  }
  return null
}

/** One line per required element that `root` lacks or hides; empty when every one is present and visible. */
export function requiredElementProblems(root: ParentNode): string[] {
  const problems: string[] = []
  for (const selector of REQUIRED_SELECTORS) {
    const el = root.querySelector(selector)
    if (el === null) {
      problems.push(`required element ${selector} is missing from the page`)
      continue
    }
    const why = hiddenReason(el)
    if (why !== null) problems.push(`required element ${selector} is hidden (${why})`)
  }
  return problems
}
