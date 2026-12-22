// reqts/frame-loader.md: the script inside `/` that decides which build of the wall page runs. It shares no code with the page, so a build that crashes on start cannot stop the next one from arriving.
// It asks the frame server for the current version every 15 s and reloads when that is not the one running. A version that draws nothing for 30 s is set aside for 10 min in favour of the last one that drew.
// Chrome 44 WebView: ES5 library methods only.

/** What the loader needs from the browser; `loader-main.ts` binds the real one. */
export interface LoaderEnv {
  now(): number
  later(run: () => void, ms: number): void
  /** Asks the server for the current version; null when it did not answer. */
  version(done: (id: string | null) => void): void
  /** Adds the version's stylesheet and script to the page; `failed` when a file did not arrive. */
  load(id: string, failed: () => void): void
  get(key: string): string | null
  set(key: string, value: string | null): void
  reload(): void
  /** Words for a screen with no page on it yet. */
  waiting(words: string): void
}

var POLL_MS = 15000
var RETRY_MS = 5000
/** How long a version may take to draw. */
var DRAW_MS = 30000
/** How long a version that did not draw is set aside. */
var BAD_MS = 600000
/** The page redraws every 5 s, so this long without one means it stopped. */
var STILL_MS = 120000

var GOOD = 'frame-good'
var BAD = 'frame-bad'
var BAD_AT = 'frame-bad-at'

/** Starts the page. Returns the call the page makes each time it has drawn. */
export function startLoader(env: LoaderEnv): () => void {
  var running: string | null = null
  var drawnAt: number | null = null
  var done = false

  function reload(): void {
    if (done) return
    done = true
    env.reload()
  }

  /** The version to run while the server names `latest`: that one, or the last good one while `latest` is set aside. */
  function pick(latest: string): string {
    var good = env.get(GOOD)
    var setAside = env.get(BAD) === latest && env.now() - Number(env.get(BAD_AT)) < BAD_MS
    return setAside && good !== null ? good : latest
  }

  function run(id: string): void {
    running = id
    env.load(id, () => {
      // The files did not arrive: the server restarted, or it no longer keeps this last good version. Neither says anything about the version itself.
      if (env.get(GOOD) === id) env.set(GOOD, null)
      env.later(reload, RETRY_MS)
    })
    env.later(() => {
      if (drawnAt !== null) return
      env.set(BAD, id)
      env.set(BAD_AT, String(env.now()))
      reload()
    }, DRAW_MS)
    env.later(watch, POLL_MS)
  }

  function watch(): void {
    if (drawnAt !== null && env.now() - drawnAt > STILL_MS) return reload()
    env.version((latest) => {
      if (latest !== null && pick(latest) !== running) return reload()
      env.later(watch, POLL_MS)
    })
  }

  function begin(): void {
    env.version((latest) => {
      if (latest !== null) return run(pick(latest))
      env.waiting('Waiting for the frame server')
      env.later(begin, RETRY_MS)
    })
  }

  begin()
  return () => {
    // A preview id starts with `p`; the server forgets it, so it is never the version to go back to.
    if (drawnAt === null && running !== null && running.charAt(0) !== 'p') {
      env.set(GOOD, running)
      if (env.get(BAD) === running) env.set(BAD, null)
    }
    drawnAt = env.now()
  }
}
