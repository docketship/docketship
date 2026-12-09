// A polled read that sleeps while its tab is hidden. A hidden tab shows nobody a result, so its ticks send no request; the first tick after the tab shows again
// runs at once when an interval tick was skipped, so the page is fresh when the user returns.

const hidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden'

/** Calls `tick` every `intervalMs` while the tab is visible. Returns the stop function, which clears the interval and the `visibilitychange` listener. */
export function startVisiblePoll(tick: () => void, intervalMs: number): () => void {
  let skipped = false
  const timer = setInterval(() => {
    if (hidden()) skipped = true
    else tick()
  }, intervalMs)
  const onChange = (): void => {
    if (!skipped || hidden()) return
    skipped = false
    tick()
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onChange)
  return () => {
    clearInterval(timer)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onChange)
  }
}
