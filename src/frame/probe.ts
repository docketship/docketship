// FRAME-1 (#1473): `docketship frame-probe` serves one page, GET /probe, that the PF1007L frame (Android 6, Chrome 44 WebView)
// opens to print which web features it supports. The script is ES5 on purpose: tests/integration/frame-probe.test.ts
// runs it through esbuild `--target=chrome44`. The server is read-only (GET and HEAD) and binds the LAN, so it holds no token.
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import type { AddressInfo } from 'node:net'

const DEFAULT_PROBE_PORT = 8975

/** ES5 only: no const, let, arrow functions, template literals or async. Each check returns a detail string, or throws to FAIL. */
const PROBE_SCRIPT = `
var results = document.getElementById('results');
function line(name, ok, detail) {
  var li = document.createElement('li');
  li.textContent = (ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' (' + detail + ')' : '');
  li.className = ok ? 'pass' : 'fail';
  results.appendChild(li);
  return li;
}
function check(name, test) {
  try {
    var detail = test();
    return line(name, detail !== false, typeof detail === 'string' ? detail : '');
  } catch (e) {
    return line(name, false, String(e && e.message || e));
  }
}
check('fetch', function () { return typeof window.fetch === 'function'; });
check('Promise', function () { return typeof Promise === 'function' && typeof Promise.resolve === 'function'; });
check('EventSource', function () { return typeof window.EventSource === 'function'; });
check('canvas 2D', function () {
  var canvas = document.createElement('canvas');
  return !!(canvas.getContext && canvas.getContext('2d'));
});
check('requestAnimationFrame', function () { return typeof window.requestAnimationFrame === 'function'; });
check('flexbox', function () {
  var box = document.createElement('div');
  box.style.display = 'flex';
  return box.style.display === 'flex';
});
check('touch events', function () { return 'ontouchstart' in window; });
var reported = 0;
var seen = 0;
var touchLine = check('multi-touch count', function () {
  reported = navigator.maxTouchPoints || 0;
  return 'maxTouchPoints ' + reported + ', seen 0; put two or more fingers on the screen';
});
function countTouches(event) {
  var n = event.touches ? event.touches.length : 0;
  if (n > seen) seen = n;
  var ok = reported >= 2 || seen >= 2;
  touchLine.textContent = (ok ? 'PASS ' : 'FAIL ') + 'multi-touch count (maxTouchPoints ' + reported + ', seen ' + seen + ')';
  touchLine.className = ok ? 'pass' : 'fail';
}
document.addEventListener('touchstart', countTouches, false);
check('position: sticky', function () {
  var box = document.createElement('div');
  box.style.position = 'sticky';
  if (box.style.position === 'sticky') return true;
  box.style.position = '-webkit-sticky';
  return box.style.position === '-webkit-sticky' ? '-webkit- prefix' : false;
});
`

const PROBE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Frame probe</title>
<style>
body { margin: 24px; background: #111; color: #eee; font: 24px/1.5 sans-serif; }
ul { list-style: none; margin: 0; padding: 0; }
li.pass { color: #7ddc7d; }
li.fail { color: #ff7b7b; }
</style>
</head>
<body>
<h1>Frame probe</h1>
<ul id="results"></ul>
<script>${PROBE_SCRIPT}</script>
</body>
</html>
`

const READ_ONLY = 'GET, HEAD'

export function createProbeApp(): Hono {
  const app = new Hono()
  app.get('/probe', (c) => c.html(PROBE_HTML))
  app.all('/probe', (c) => c.text('method not allowed', 405, { Allow: READ_ONLY }))
  return app
}

interface ProbeServer {
  port: number
  close(): Promise<void>
}

export function startProbeServer(opts: { port: number; hostname: string }): Promise<ProbeServer> {
  return new Promise((resolve) => {
    const server = serve({ fetch: createProbeApp().fetch, port: opts.port, hostname: opts.hostname }, (info: AddressInfo) => {
      resolve({
        port: info.port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

const USAGE = 'usage: docketship frame-probe [--port <n>]\n'

/** The `frame-probe` subcommand: binds 0.0.0.0 so the frame reaches it over the LAN, and runs until killed. */
export async function frameProbeMain(argv: string[], io: { out(text: string): void; err(text: string): void }): Promise<number> {
  const flag = argv.indexOf('--port')
  const raw = flag === -1 ? String(DEFAULT_PROBE_PORT) : argv[flag + 1]
  const port = Number(raw)
  if ((flag === -1 && argv.length > 0) || !Number.isInteger(port) || port < 0 || port > 65535) {
    io.err(USAGE)
    return 2
  }
  const server = await startProbeServer({ port, hostname: '0.0.0.0' })
  io.out(`frame probe on http://0.0.0.0:${server.port}/probe (GET and HEAD only); open it from the frame at http://<this machine's LAN address>:${server.port}/probe\n`)
  await new Promise<void>(() => {})
  return 0
}
