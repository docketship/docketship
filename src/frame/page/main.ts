// FRAME-4 (#1470), FRAME-16 (#1730): the dashboard's entry point. #3322: the kiosk token lives in an HttpOnly cookie the first `/?k=<token>` load sets, so this page never reads it. `docketship frame` serves /frame.json from the same origin as this page, and the
// bridge poll behind it runs every 15 s (FRAME_POLL_MS in src/frame/serve.ts), so one request per 15 s sees every new frame.
import { createFramePage } from './page.js'

var POLL_MS = 15000
/** Redraws between polls so "updated N s ago" and the heartbeat track the clock. */
var REPAINT_MS = 5000
/** docketship#5091: the /v2 home's fonts. The link goes in after the first poll starts, so a wall with no internet paints at once in the system fonts the stylesheet falls back to. */
var FONTS_HREF = 'https://fonts.googleapis.com/css?family=Space+Grotesk:400,500,600,700|Space+Mono:400,700&display=swap'
var root = document.getElementById('app')

if (root !== null) {
  var page = createFramePage({
    root,
    now: () => new window.Date(),
    drawn: () => {
      if (window.frameDrawn !== undefined) window.frameDrawn()
    },
    postJson: (path, body) =>
      window.fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((res) =>
        res.json().then(
          (body: unknown) => ({ status: res.status, body: body }),
          () => ({ status: res.status }),
        ),
      ),
    // Chromium 44 (the frame's WebView) defaults fetch to credentials 'omit', which would drop the kiosk cookie from every poll.
    fetchJson: () =>
      window.fetch('/frame.json', { credentials: 'same-origin' }).then((res) => {
        // A plain object, since Chrome 44 lacks Object.assign; the page reads `status` to tell a 401 from a server that is down.
        if (!res.ok) throw { message: 'frame.json answered ' + res.status, status: res.status }
        return res.json()
      }),
  })
  var tick = (): void => {
    page.poll().then(() => {
      window.setTimeout(tick, POLL_MS)
    })
  }
  tick()
  var fonts = document.createElement('link')
  fonts.rel = 'stylesheet'
  fonts.href = FONTS_HREF
  document.head.appendChild(fonts)
  window.setInterval(() => {
    page.repaint()
  }, REPAINT_MS)
}
