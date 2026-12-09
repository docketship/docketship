// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

const sentry = vi.hoisted(() => ({ init: vi.fn(), consoleLoggingIntegration: vi.fn(() => ({})) }))
vi.mock('@sentry/react', () => sentry)

import { initSentry, shellHubServed } from '../../src/page/sentry.js'

beforeEach(() => vi.clearAllMocks())

describe('initSentry', () => {
  it('sends through the hub tunnel when the hub served the page', () => {
    initSentry('https://k@o1.ingest.us.sentry.io/1', 'b1', true)
    expect(sentry.init).toHaveBeenCalledWith(expect.objectContaining({ tunnel: '/sentry-tunnel' }))
  })

  it('sends direct when the page is not hub-served', () => {
    initSentry('https://k@o1.ingest.us.sentry.io/1', 'b1')
    expect(sentry.init.mock.calls[0]?.[0]).not.toHaveProperty('tunnel')
  })
})

describe('shellHubServed', () => {
  const shell = (json: string) => {
    document.body.innerHTML = `<script type="application/json" id="picker-hub-config">${json}</script>`
    return document
  }
  it('reads sameOrigin from the shell config', () => {
    expect(shellHubServed(shell('{"sameOrigin":true}'))).toBe(true)
    expect(shellHubServed(shell('{"url":"http://x","token":"t"}'))).toBe(false)
    expect(shellHubServed(shell('nope'))).toBe(false)
  })
})
