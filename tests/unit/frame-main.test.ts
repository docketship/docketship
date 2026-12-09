// @vitest-environment jsdom
// #3322 moved the kiosk token into an HttpOnly cookie. The wall frame's WebView is Chromium 44, where `fetch` defaults to credentials 'omit', so a page that
// loaded with the cookie polled /frame.json without it and drew "Kiosk token missing" forever. This file loads the page entry and checks what it sends.
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetModules()
  document.body.replaceChildren()
})

describe('frame page entry (src/frame/page/main.ts)', () => {
  it('polls /frame.json with credentials same-origin, so a Chromium 44 WebView sends the kiosk cookie', async () => {
    document.body.innerHTML = '<div id="app"></div>'
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Promise(() => {})
    })
    window.fetch = globalThis.fetch
    await import('../../src/frame/page/main.js')
    expect(calls.length).toBeGreaterThan(0)
    expect(calls[0]?.url).toBe('/frame.json')
    expect(calls[0]?.init?.credentials).toBe('same-origin')
  })
})
