import { describe, expect, it } from 'vitest'
import { browserName } from '../../src/page/v2/settings-v2-parts.js'

const MAC = 'Macintosh; Intel Mac OS X 10_15_7'

describe('browserName', () => {
  it('names Chrome by its major version and the OS', () => {
    expect(browserName(`Mozilla/5.0 (${MAC}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36`)).toBe('Chrome 158 on macOS')
  })
  it('names T3 Code by its full version, ahead of the Chrome and Electron tokens it also carries', () => {
    expect(browserName(`Mozilla/5.0 (${MAC}) AppleWebKit/537.36 (KHTML, like Gecko) T3Code/0.1.11 Chrome/146.0.0.0 Electron/41.0.0 Safari/537.36`)).toBe('T3 Code 0.1.11 on macOS')
    // The T3 Code nightly build sends `T3CodeNightly/<version>-nightly.<date>.<build>`.
    expect(browserName(`Mozilla/5.0 (${MAC}) AppleWebKit/537.36 (KHTML, like Gecko) T3CodeNightly/0.1.11-nightly.20261117.4838 Chrome/152.0.7977.169 Electron/44.10.1 Safari/537.36`)).toBe('T3 Code 0.1.11 on macOS')
  })
  it('names Edge, Firefox and Safari, not the Chrome or Safari token they also carry', () => {
    expect(browserName(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.2210.91`)).toBe('Edge 120 on Windows')
    expect(browserName('Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0')).toBe('Firefox 121 on Linux')
    expect(browserName(`Mozilla/5.0 (${MAC}) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15`)).toBe('Safari 17 on macOS')
    expect(browserName('Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1')).toBe('Safari 17 on iOS')
  })
  it('names a command-line client by its product and version', () => {
    expect(browserName('curl/8.7.1')).toBe('curl 8.7.1')
  })
  it('keeps an unrecognised string as it is, and names an empty one', () => {
    expect(browserName('Chrome on Mac')).toBe('Chrome on Mac')
    expect(browserName('')).toBe('Unknown browser')
  })
})
