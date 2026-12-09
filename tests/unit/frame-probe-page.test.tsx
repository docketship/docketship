// @vitest-environment jsdom
// FRAME-1 (#1473): the probe page's script, run in jsdom with the globals a Chrome 44 WebView lacks removed from the `window` it sees.
import { beforeEach, describe, expect, it } from 'vitest'
import { createProbeApp } from '../../src/frame/probe.js'

const FEATURES = ['fetch', 'Promise', 'EventSource', 'canvas 2D', 'requestAnimationFrame', 'flexbox', 'touch events', 'multi-touch count', 'position: sticky']

async function loadProbe(frameWindow: Record<string, unknown>): Promise<string[]> {
  const html = await (await createProbeApp().request('/probe')).text()
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? ''
  document.body.innerHTML = '<ul id="results"></ul>'
  new Function('window', script)(frameWindow)
  return Array.from(document.querySelectorAll('#results li')).map((li) => li.textContent ?? '')
}

describe('the probe page script', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('prints one PASS or FAIL line per feature, naming it, with fetch and Promise passing when present', async () => {
    const lines = await loadProbe({ fetch: () => Promise.resolve() })
    expect(lines).toHaveLength(9)
    lines.forEach((line, i) => {
      expect(line).toMatch(/^(PASS|FAIL) /)
      expect(line).toContain(FEATURES[i])
    })
    expect(lines[0]).toMatch(/^PASS fetch/)
    expect(lines[1]).toMatch(/^PASS Promise/)
  })

  it('prints FAIL for a feature the WebView lacks', async () => {
    const lines = await loadProbe({})
    expect(lines[0]).toMatch(/^FAIL fetch/)
    expect(lines[2]).toMatch(/^FAIL EventSource/)
    expect(lines[4]).toMatch(/^FAIL requestAnimationFrame/)
    expect(lines[6]).toMatch(/^FAIL touch events/)
  })

  it('updates the multi-touch line when two fingers touch', async () => {
    await loadProbe({})
    const touch = new Event('touchstart') as Event & { touches: unknown[] }
    touch.touches = [{}, {}]
    document.dispatchEvent(touch)
    expect(document.querySelectorAll('#results li')[7]?.textContent).toMatch(/^PASS multi-touch count .*seen 2/)
  })
})
