/**
 * LIVE-RELOAD (#79): an open tab reloads itself when the bridge restarts onto a different build.
 * The bridge names its build id on the page shell (`data-build-id`, `html.ts`) and in a `build`
 * event at the start of every options stream (`app.ts`). The page compares the two; on a
 * mismatch it reloads as soon as nothing is in progress (`pageIsBusy` and the hook's own state).
 */

/** What `usePickerPage` needs to reload: the build this page loaded (`null`: unknown, never reload) and the reload itself. */
export interface LiveReload {
  loadedBuildId: string | null
  reload(): void
}

/** The build id the bridge stamped on this page's shell, or `null` when the shell carries none. */
export function loadedBuildId(doc: Document): string | null {
  return doc.getElementById('picker-source')?.getAttribute('data-build-id') ?? null
}

const NON_TEXT_INPUTS = new Set(['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image'])

/**
 * DOM-visible activity a reload would interrupt: a text field with focus, or a menu/popover/combobox
 * whose trigger reports its popup open (`aria-expanded` is set by base-ui triggers; `data-popup-open` too).
 * An open tooltip does not count (#169): a row button's tooltip opens on focus, so closing a row
 * menu with Escape would otherwise leave the page busy.
 */
export function pageIsBusy(doc: Document): boolean {
  const focused = doc.activeElement
  if (focused instanceof HTMLTextAreaElement) return true
  if (focused instanceof HTMLInputElement && !NON_TEXT_INPUTS.has(focused.type)) return true
  if (focused instanceof HTMLElement && focused.isContentEditable) return true
  return doc.querySelector('[aria-expanded="true"], [data-popup-open]:not([data-slot="tooltip-trigger"])') !== null
}

export interface ReloadGate {
  /** Called with the build id each stream connect announces. A different id marks the page stale. */
  onBuild(buildId: string): void
  /** Reloads if the page is stale and no longer busy. Safe to call at any time; reloads at most once. */
  recheck(): void
}

export function createReloadGate(options: { loadedBuildId: string | null; busy(): boolean; reload(): void }): ReloadGate {
  let stale = false
  let reloaded = false
  const recheck = () => {
    if (!stale || reloaded || options.busy()) return
    reloaded = true
    options.reload()
  }
  return {
    onBuild(buildId) {
      if (options.loadedBuildId === null || buildId === options.loadedBuildId) return
      stale = true
      recheck()
    },
    recheck,
  }
}
