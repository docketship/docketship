import { afterEach, describe, expect, it, vi } from 'vitest'
import { pageHtml } from '../../src/page/html.js'
import { ALPHA_VERSION } from '../../src/version.js'

describe('pageHtml', () => {
  it('titles the all-projects page when project is null', () => {
    expect(pageHtml(null)).toContain('<title>docketship</title>')
  })

  it('titles a single-project page with the project path', () => {
    expect(pageHtml('/p')).toContain('<title>/p · docketship</title>')
  })

  it('escapes an HTML-bearing project path in the title', () => {
    expect(pageHtml('<img src=x>')).not.toContain('<img src=x>')
  })

  // #1165 stamped `git describe` output (it starts with `v`) and left a literal `v` in the template: the badge read `vv0.20.0+1`.
  describe('the badge text', () => {
    afterEach(() => {
      vi.unstubAllGlobals()
      vi.resetModules()
    })

    async function badgeText(stamped?: string): Promise<string> {
      if (stamped !== undefined) vi.stubGlobal('__PICKER_VERSION__', stamped)
      vi.resetModules()
      const { pageHtml: freshPageHtml } = await import('../../src/page/html.js')
      const match = /<div id="picker-source"[^>]*>([^<]*)<\/div>/.exec(freshPageHtml(null, null, 'abc1234'))
      return match?.[1] ?? ''
    }

    it('names docketship, the package version, the stamped tag as the build wrote it, and the build id', async () => {
      expect(await badgeText('v0.20.0+1')).toBe(`docketship ${ALPHA_VERSION} · v0.20.0+1 · abc1234`)
    })

    it('shows an unstamped build as dev', async () => {
      expect(await badgeText()).toBe(`docketship ${ALPHA_VERSION} · dev · abc1234`)
    })

    // #3304: the hub page footer carries the package version.
    it('contains the package version', async () => {
      const text = await badgeText('v0.20.0+1')
      expect(text).toContain(ALPHA_VERSION)
    })
  })

  it('carries the build id as data-build-id on the badge, escaped (LIVE-RELOAD #79)', () => {
    expect(pageHtml(null, null, 'abc1234')).toMatch(/<div id="picker-source"[^>]* data-build-id="abc1234"/)
    expect(pageHtml(null, null, '"><x')).not.toContain('"><x')
  })

  it('links both stylesheets and carries no inline <style> tag', () => {
    const html = pageHtml('/p')
    expect(html).toContain('<link rel="stylesheet" href="/page.css?v=dev">')
    expect(html).toContain('<link rel="stylesheet" href="/layout.css">')
    expect(html).not.toContain('<style>')
  })
})
