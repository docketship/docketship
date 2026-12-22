export {}

declare global {
  interface Window {
    /** Set by the loader (`loader-main.ts`); the page calls it each time it has drawn. */
    frameDrawn?: () => void
  }
}
