// #1433: one polling wait for the tests that watch a real timer, file or socket. Thirteen test files each held a private copy.

/** Polls `check` every `pollMs` until it returns true; throws `condition not reached` after `ms`. */
export async function until(check: () => boolean | Promise<boolean>, ms = 10_000, pollMs = 5): Promise<void> {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error('condition not reached')
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

/** `until` for a failure that needs context: the timeout error names `what` and prints `detail()`. */
export async function untilSaw(what: string, done: () => boolean, detail: () => string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; saw: ${detail()}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
