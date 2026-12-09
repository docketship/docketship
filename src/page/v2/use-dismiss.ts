import { useEffect, useRef, type RefObject } from 'react'

// docketship#5459: a popup menu on /priority closes on Escape and on a click outside it. The click listener runs in the capture phase, so it
// sees a click before the page's own handlers and before any handler that stops the click. That is how opening one story's ⋯ closes another's,
// and it does not depend on the opening click itself, which has already passed the capture phase by the time the listener exists.

type DismissReason = 'outside' | 'escape'

/** While `open`, calls `dismiss` on Escape (from anywhere in the document) and on a click outside `root`. */
export function useDismiss(open: boolean, root: RefObject<HTMLElement | null>, dismiss: (reason: DismissReason) => void): void {
  const latest = useRef(dismiss)
  latest.current = dismiss
  useEffect(() => {
    if (!open) return undefined
    const onClick = (event: MouseEvent): void => {
      if (root.current?.contains(event.target as Node) !== true) latest.current('outside')
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') latest.current('escape')
    }
    document.addEventListener('click', onClick, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, root])
}
