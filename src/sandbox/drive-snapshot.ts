// docketship#947: what `docketship drive snapshot` reads off the picker page. `readPage` runs inside the browser through Playwright's
// `page.evaluate`, so it uses only the page's own globals and no import. A test runs the same function over the real `App` in jsdom.

export interface DriveAction {
  /** The button's `data-op` (`start`, `answer`, `open-pr`); `click <row> <action>` matches it or `text`. */
  op: string
  /** The button's label (`Start`, `Open thread (Beta)`). */
  text: string
  disabled: boolean
}

export interface DriveRow {
  /** The row's subject key, the v2 row's `data-key` (`story:acme/widgets#5`). */
  key: string
  /** The id cell (`#5`). */
  id: string
  title: string
  /** The state word of the row (`Ready`, `Running`). */
  state: string
  /** The row's `data-section` (`you:ready`, `nothing:working`). */
  section: string | null
  /** The buttons and links in the row's action cell, in page order. */
  actions: DriveAction[]
}

interface DriveBanner {
  /** The `data-degraded-banner` value (`unreachable`, `rate-limited`), or `alert` for an error with none. */
  kind: string
  text: string
  /** The banner's hover text, which carries the reason each environment gave. */
  title: string
}

/** docketship#2998: one open typed ask on the picker home, as its card shows it. */
export interface DriveAsk {
  /** The card's `data-ask-thread`: the thread that asked. */
  threadId: string
  question: string
  /** The option labels, in card order. */
  options: string[]
  /** The label of the option the card outlines as Claude's pick, or null when none is outlined. */
  pick: string | null
}

export interface DriveSnapshot {
  url: string
  rows: DriveRow[]
  banners: DriveBanner[]
  /** docketship#2998: the ask cards of the home (`/`), which `docketship drive snapshot` reads after the rows. Absent when the snapshot read only `/rows`. */
  asks?: DriveAsk[]
}

/** Reads the rows and banners of the page in the current document. Self-contained: Playwright serialises this function into the page. */
export function readPage(): DriveSnapshot {
  const text = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
  const menuOf = (row: HTMLElement): DriveAction[] => {
    try {
      const parsed: unknown = JSON.parse(row.getAttribute('data-menu-actions') ?? '[]')
      return Array.isArray(parsed) ? parsed.filter((a): a is DriveAction => typeof a === 'object' && a !== null && typeof a.op === 'string' && typeof a.text === 'string') : []
    } catch {
      return []
    }
  }
  const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="v2-row"]')].map((row) => {
    const shown = [...row.querySelectorAll<HTMLElement>('[data-cell="actions"] [data-op]')].map((el) => ({
      op: el.dataset.op ?? '',
      text: el.getAttribute('aria-label') ?? text(el),
      disabled: el instanceof HTMLButtonElement && el.disabled,
    }))
    return {
      key: row.dataset.key ?? '',
      id: text(row.querySelector('[data-cell="id"]')),
      title: text(row.querySelector('[data-cell="title"]')),
      state: text(row.querySelector('[data-cell="state"]')),
      section: row.getAttribute('data-section'),
      actions: [...shown, ...menuOf(row).filter((m) => !shown.some((a) => a.op === m.op))],
    }
  })
  const banners = [...document.querySelectorAll<HTMLElement>('[data-degraded-banner], [role="alert"]')].map((el) => ({
    kind: el.getAttribute('data-degraded-banner') ?? 'alert',
    text: text(el.querySelector(':scope > span') ?? el),
    title: el.getAttribute('title') ?? '',
  }))
  return { url: location.href, rows, banners }
}

/** docketship#2998: reads the ask cards of the page in the current document. Self-contained, like `readPage`: Playwright serialises it into the page. */
export function readAsks(): DriveAsk[] {
  const text = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
  return [...document.querySelectorAll<HTMLElement>('[data-ask-thread]')].map((card) => ({
    threadId: card.dataset.askThread ?? '',
    question: text(card.querySelector('.ask-question')),
    options: [...card.querySelectorAll('.ask-option .ask-option-label')].map((el) => text(el)),
    pick: text(card.querySelector('.ask-option-pick .ask-option-label')) || null,
  }))
}

/** The row `ref` names: its subject key, its id cell (`E1-5`), or a unique number (`#5` or `5`) that ends a key. Null when none or several match. */
export function findRow(rows: readonly DriveRow[], ref: string): DriveRow | null {
  const exact = rows.find((r) => r.key === ref)
  if (exact !== undefined) return exact
  const byId = rows.filter((r) => r.id === ref)
  if (byId.length === 1) return byId[0] ?? null
  const id = ref.startsWith('#') ? ref : `#${ref}`
  const matches = rows.filter((r) => r.id === id || r.key.endsWith(id))
  return matches.length === 1 ? (matches[0] ?? null) : null
}

/** The action whose `op` or label equals `name`, ignoring case. */
export function findAction(row: DriveRow, name: string): DriveAction | null {
  const wanted = name.toLowerCase()
  return row.actions.find((a) => a.op.toLowerCase() === wanted || a.text.toLowerCase() === wanted) ?? null
}
