// @vitest-environment jsdom
// #2113: the bridge puts the hub's URL and bearer token in the page it serves, and the page client reads them back from the document.
import { describe, expect, it } from 'vitest'
import { readHubConfig } from '../../src/page/hub-reads.js'
import { pageHtml } from '../../src/page/html.js'

const HUB = { url: 'https://alpha.tailnet-example.ts.net:8975', token: 'tok</script><b>' }
const documentOf = (html: string): Document => new DOMParser().parseFromString(html, 'text/html')

describe('the hub config in the page shell (#2113)', () => {
  it('round-trips the url and token, whatever characters the token holds', () => {
    expect(readHubConfig(documentOf(pageHtml(null, null, 'b1', undefined, null, false, HUB)))).toEqual(HUB)
  })

  it('does not let a token close the script element or add markup', () => {
    const doc = documentOf(pageHtml(null, null, 'b1', undefined, null, false, HUB))
    expect(doc.querySelectorAll('b')).toHaveLength(0)
  })

  it('reads null when the bridge has no hub configured', () => {
    expect(readHubConfig(documentOf(pageHtml(null)))).toBeNull()
  })
})

describe('the hub config when the hub serves the page (#2358)', () => {
  it('reads the page origin and no token from a same-origin shell', () => {
    const doc = documentOf(pageHtml(null, null, 'b1', undefined, null, false, 'same-origin'))
    expect(readHubConfig(doc, 'https://alpha.tailnet-example.ts.net:8977')).toEqual({ url: 'https://alpha.tailnet-example.ts.net:8977', token: '' })
  })

  it('writes no token into a same-origin shell', () => {
    expect(pageHtml(null, null, 'b1', undefined, null, false, 'same-origin')).not.toContain('"token"')
  })
})
