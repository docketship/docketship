// reqts/frame-loader.md: binds the loader to the browser. The build writes this bundle inside index.html, so `/` is one request that needs nothing else to start.
import { startLoader } from './loader.js'

function stored<T>(read: () => T, otherwise: T): T {
  try {
    return read()
  } catch (_) {
    return otherwise
  }
}

window.frameDrawn = startLoader({
  now: () => new window.Date().getTime(),
  later: (run, ms) => void window.setTimeout(run, ms),
  version: (done) => {
    var request = new XMLHttpRequest()
    request.open('GET', '/version')
    request.timeout = 10000
    request.onload = () => {
      // The kiosk cookie is gone: `/` answers the page that asks for it.
      if (request.status === 401) return window.location.reload()
      done(stored(() => (JSON.parse(request.responseText) as { bundle?: string }).bundle || null, null))
    }
    request.onerror = request.ontimeout = () => done(null)
    request.send()
  },
  load: (id, failed) => {
    var style = document.createElement('link')
    style.rel = 'stylesheet'
    style.href = '/b/' + id + '/app.css'
    var script = document.createElement('script')
    script.src = '/b/' + id + '/app.js'
    var once = false
    style.onerror = script.onerror = () => {
      if (!once) failed()
      once = true
    }
    document.head.appendChild(style)
    document.body.appendChild(script)
  },
  get: (key) => stored(() => window.localStorage.getItem(key), null),
  set: (key, value) => stored(() => (value === null ? window.localStorage.removeItem(key) : window.localStorage.setItem(key, value)), undefined),
  reload: () => window.location.reload(),
  waiting: (words) => {
    var app = document.getElementById('app')
    if (app !== null) app.textContent = words
  },
})
