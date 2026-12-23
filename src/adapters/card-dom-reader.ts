// reqts/needs-card-visual-audit.md: the in-browser read of one Needs-you card, shared by the card-audit CLI and tests/browser/needs-card-visual.test.ts.
// `page.evaluate` serializes the function, so it must stay self-contained: no imports or outer helpers.

/** Runs in the browser: the card's elements in DOM order, each with a role taken from the page's own classes and data attributes. */
export const readCardElements = (): Array<{ text: string; role: string; box: { x: number; y: number; w: number; h: number }; fontSize: number; fontWeight: number; color: string; recommended?: boolean }> => {
  const card = document.querySelector('[data-testid="v2-needs-card"]')
  if (card === null) return []
  const COPY = '[data-run] > div > button.v2-ghost'
  const roles: Array<[string, string]> = [
    ['headline', '.v2-nd-headline'],
    ['header', '[data-insight] > .v2-cap, [data-region="why"] > .v2-cap, [data-region="story"] > .v2-cap, [data-part] > .v2-cap, [data-region="do"] > div:first-child > .v2-cap:first-child, [data-fold] > button, [data-run] > div:first-child'],
    ['body', '[data-insight] > div:not(.v2-cap), [data-region="why"] > .v2-muted, [data-part="why"], [data-no-brief], [data-ac-steps], [data-part="story-what"] > div:not(.v2-cap), [data-part="what"] > div:not(.v2-cap), [data-story], [data-run-gate], [data-run-where], [data-run-changes]'],
    ['recommendation', '[data-rec-box]'],
    ['other', '[data-testid="v2-needs-crumb"], [data-region="ask"] > .v2-cap + div'],
    ['run-block', '[data-run-block]'],
    ['button', `[data-v2-choice], .v2-nd-toggle, [data-region="do"] .v2-ghost, .v2-nd-act-buttons > *, ${COPY}`],
  ]
  const all = Array.from(card.querySelectorAll('*'))
  const skip = (el: Element): boolean => el.closest('.v2-nd-confirm, .v2-nd-flag, .v2-nd-open, .v2-nd-act-label') !== null
  const out: Array<ReturnType<typeof readCardElements>[number] & { el: Element }> = []
  for (const el of all) {
    const hit = roles.find(([, selector]) => el.matches(selector))
    if (hit === undefined) continue
    const role = hit[0]
    // A run block's Copy button is the run's action; its paste-back controls are not choices. A choice nested in another choice counts once.
    if (role === 'button' && (skip(el) || (el.closest('[data-run]') !== null && !el.matches(COPY)) || out.some((o) => o.role === 'button' && o.el.contains(el)))) continue
    const box = el.getBoundingClientRect()
    const text = ((el as HTMLElement).innerText ?? el.textContent ?? '').trim()
    if (text === '' || box.width === 0 || box.height === 0) continue
    const style = getComputedStyle(el)
    const item: (typeof out)[number] = {
      el, text, role, box: { x: box.x + window.scrollX, y: box.y + window.scrollY, w: box.width, h: box.height },
      fontSize: parseFloat(style.fontSize), fontWeight: parseInt(style.fontWeight, 10), color: style.color,
    }
    if (role === 'button') item.recommended = el.matches(COPY) ? el.closest('[data-run]')?.querySelector('[data-run-pick]') != null : el.querySelector('[data-pick]') !== null
    out.push(item)
  }
  return out.map(({ el: _el, ...rest }) => rest)
}
