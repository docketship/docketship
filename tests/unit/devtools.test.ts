import { describe, expect, it } from 'vitest'
import { mainWindowSocketUrl } from '../../src/t3/devtools.js'

const WS_URL = 'ws://127.0.0.1:9333/devtools/page/MAIN'
const panel = { type: 'page', url: 'http://127.0.0.1:3773/panel', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/PANEL' }
const main = { type: 'page', url: 't3code://app/index.html#/', webSocketDebuggerUrl: WS_URL }

describe('mainWindowSocketUrl', () => {
  it('picks the t3code://app/ page among the targets', () => {
    expect(mainWindowSocketUrl([panel, main], 9333)).toBe(WS_URL)
  })

  it('throws when no target is the main window', () => {
    expect(() => mainWindowSocketUrl([panel], 9333)).toThrow('no t3code://app/ page')
  })

  it.each(['ws://evil.example:9333/devtools/page/MAIN', 'ws://127.0.0.1:1/devtools/page/MAIN', 'not a url'])(
    'rejects a main target whose debugger url is %s',
    (ws) => {
      expect(() => mainWindowSocketUrl([{ ...main, webSocketDebuggerUrl: ws }], 9333)).toThrow('not local to port 9333')
    },
  )

  it('accepts a localhost debugger url on the configured port', () => {
    const ws = 'ws://localhost:9333/devtools/page/M'
    expect(mainWindowSocketUrl([{ ...main, webSocketDebuggerUrl: ws }], 9333)).toBe(ws)
  })
})
