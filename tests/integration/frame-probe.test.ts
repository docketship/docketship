// FRAME-1 (#1473): the probe page the PF1007L frame (Android 6, Chrome 44 WebView) opens to report which features it supports.
import { transformSync } from 'esbuild'
import { describe, expect, it } from 'vitest'
import { createProbeApp, startProbeServer } from '../../src/frame/probe.js'

function scriptOf(html: string): string {
  const match = /<script>([\s\S]*?)<\/script>/.exec(html)
  if (match === null) throw new Error('the probe page has no inline <script>')
  return match[1] ?? ''
}

describe('GET /probe', () => {
  it('serves an HTML page whose script runs under a Chrome 44 syntax target', async () => {
    const res = await createProbeApp().request('/probe')
    expect(res.headers.get('content-type')).toContain('text/html')
    const script = scriptOf(await res.text())
    expect(script).toContain('fetch')
    // esbuild 0.28.1 rejects `const` and `async` at chrome44, so a modern-syntax edit fails here first.
    expect(() => transformSync(script, { target: 'chrome44', loader: 'js' })).not.toThrow()
  })

  it('rejects modern syntax at the same target (the guard above can fail)', () => {
    expect(() => transformSync('const a = async () => 1', { target: 'chrome44', loader: 'js' })).toThrow()
  })

  it('answers HEAD with the headers and no body, and other paths with 404', async () => {
    const app = createProbeApp()
    const head = await app.request('/probe', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
    expect((await app.request('/elsewhere')).status).toBe(404)
  })

  it('answers over a real socket', async () => {
    const server = await startProbeServer({ port: 0, hostname: '127.0.0.1' })
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/probe`)
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('<title>')
    } finally {
      await server.close()
    }
  })
})

describe('/probe is read-only', () => {
  it.each(['POST', 'PUT', 'DELETE'])('returns 405 for %s', async (method) => {
    const res = await createProbeApp().request('/probe', { method })
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('GET, HEAD')
  })
})
