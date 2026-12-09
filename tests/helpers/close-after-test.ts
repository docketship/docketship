import { afterEach } from 'vitest'

const closers: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

/** Registers `close` to run after the current test, before the temp dirs go. */
export function closeAfterTest(close: () => Promise<void> | void): void {
  closers.push(close)
}
