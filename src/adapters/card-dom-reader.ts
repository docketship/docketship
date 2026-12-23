// reqts/needs-card-visual-audit.md: the in-browser read of one Needs-you card, shared by the card-audit CLI and tests/browser/needs-card-visual.test.ts.
// `page.evaluate` serializes the function, so it must stay self-contained: no imports or outer helpers.

/** Runs in the browser: the card's elements in DOM order, each with a role taken from the page's own classes and data attributes. */
export const readCardElements = (): Array<{ text: string; role: string; box: { x: number; y: number; w: number; h: number }; fontSize: number; fontWeight: number; color: string; recommended?: boolean; act?: boolean }> => {
  const card = document.querySelector('[data-testid="v2-needs-card"]')
  if (card === null) return []
  const COPY = '[data-run] > div > button.v2-ghost'
  // The Steps block's send is the only control a no-command run has.
  const RUN_SEND = '[data-run] [data-owner-run-send]'
  const roles: Array<[string, string]> = [
    ['headline', '.v2-nd-headline'],
    ['header', '[data-insight] > .v2-cap, [data-region="why"] > .v2-cap, [data-region="story"] > .v2-cap, [data-part] > .v2-cap, [data-region="do"] > div:first-child > .v2-cap:first-child, [data-fold] > button, [data-run] > div:first-child'],
    ['body', '[data-insight] > div:not(.v2-cap), [data-region="why"] > .v2-muted, [data-part="why"], [data-no-brief], [data-ac-steps], [data-part="story-what"] > div:not(.v2-cap), [data-part="what"] > div:not(.v2-cap), [data-story], [data-run-gate], [data-run-where], [data-run-changes]'],
    ['recommendation', '[data-rec-box]'],
    ['other', '[data-testid="v2-needs-crumb"], [data-region="ask"] > .v2-cap + div'],
    ['run-block', '[data-run-block]'],
    ['button', `[data-v2-choice], .v2-nd-toggle, [data-region="do"] .v2-ghost, .v2-nd-act-buttons > *, ${COPY}, ${RUN_SEND}`],
  ]
  const all = Array.from(card.querySelectorAll('*'))
  const skip = (el: Element): boolean => el.closest('.v2-nd-confirm, .v2-nd-flag, .v2-nd-open, .v2-nd-act-label') !== null
  const out: Array<ReturnType<typeof readCardElements>[number] & { el: Element }> = []
  for (const el of all) {
    const hit = roles.find(([, selector]) => el.matches(selector))
    if (hit === undefined) continue
    const role = hit[0]
    // A run block's Copy button is the run's action; its paste-back controls are not choices. A choice nested in another choice counts once.
    if (role === 'button' && (skip(el) || (el.closest('[data-run]') !== null && !el.matches(COPY) && !el.matches(RUN_SEND)) || out.some((o) => o.role === 'button' && o.el.contains(el)))) continue
    const box = el.getBoundingClientRect()
    const text = ((el as HTMLElement).innerText ?? el.textContent ?? '').trim()
    if (text === '' || box.width === 0 || box.height === 0) continue
    const style = getComputedStyle(el)
    const item: (typeof out)[number] = {
      el, text, role, box: { x: box.x + window.scrollX, y: box.y + window.scrollY, w: box.width, h: box.height },
      fontSize: parseFloat(style.fontSize), fontWeight: parseInt(style.fontWeight, 10), color: style.color,
    }
    // A Copy inside a Steps block's command box takes the pick from the outer Steps heading.
    if (role === 'button') item.recommended = el.matches(COPY) || el.matches(RUN_SEND) ? el.closest('[data-run]')?.parentElement?.closest('[data-run]')?.querySelector(':scope > div > [data-run-pick]') != null || el.closest('[data-run]')?.querySelector('[data-run-pick]') != null : el.querySelector('[data-pick]') !== null
    if (role === 'button' && el.closest('.v2-nd-act-buttons') !== null) item.act = true
    out.push(item)
  }
  return out.map(({ el: _el, ...rest }) => rest)
}

/** Runs in the browser: every visible text run in the card as its line boxes, so V10 can find text drawn on top of other text. */
export const readCardInk = (): Array<{ text: string; box: { x: number; y: number; w: number; h: number } }> => {
  const card = document.querySelector('[data-testid="v2-needs-card"]')
  if (card === null) return []
  const out: Array<{ text: string; box: { x: number; y: number; w: number; h: number } }> = []
  const add = (node: Node): void => {
    const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim()
    const parent = node.parentElement
    if (text === '' || parent === null) return
    const style = getComputedStyle(parent)
    if (style.visibility === 'hidden' || style.opacity === '0') return
    const range = document.createRange()
    range.selectNodeContents(node)
    // One node can report a line twice (the line box and its fragment); keep one rect per line.
    // Text cut off by an ancestor's overflow (an ellipsis crumb) is drawn only inside that ancestor's box.
    let clip = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity }
    for (let a: Element | null = parent; a !== null && a !== card.parentElement; a = a.parentElement) {
      const o = getComputedStyle(a)
      if (o.overflowX === 'visible' && o.overflowY === 'visible') continue
      const b = a.getBoundingClientRect()
      clip = { left: Math.max(clip.left, b.left), top: Math.max(clip.top, b.top), right: Math.min(clip.right, b.right), bottom: Math.min(clip.bottom, b.bottom) }
    }
    const lines: DOMRect[] = []
    for (const raw of Array.from(range.getClientRects())) {
      const left = Math.max(raw.left, clip.left)
      const top = Math.max(raw.top, clip.top)
      const r = new DOMRect(left, top, Math.min(raw.right, clip.right) - left, Math.min(raw.bottom, clip.bottom) - top)
      if (r.width < 1 || r.height < 1 || lines.some((l) => Math.abs(l.y - r.y) < 2 && r.x < l.right && l.x < r.right)) continue
      lines.push(r)
      out.push({ text, box: { x: r.x + window.scrollX, y: r.y + window.scrollY, w: r.width, h: r.height } })
    }
  }
  const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) add(n)
  return out
}
