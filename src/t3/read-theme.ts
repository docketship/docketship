import { cdpSession, mainWindowSocketUrl, socketOpened, type DevtoolsDeps } from './devtools.js'

import { errorMessage } from '../util/errors.js'
export type ReadThemeDeps = DevtoolsDeps

/** T3's renderer writes the selected theme id here while it runs (`themePalette.ts` in the t3code repo). */
const THEME_EXPRESSION = 'document.documentElement.dataset.themeId'

/**
 * Issue #161: the theme id on `<html data-theme-id>` of T3's main window, read over T3's DevTools
 * port. `null` when the port is closed, the evaluate fails, or the value is not a
 * non-empty string; the reason goes to `deps.log`. Whether the id names a palette is the page's call.
 */
export async function readT3Theme(deps: ReadThemeDeps): Promise<string | null> {
  let wsUrl: string
  try {
    wsUrl = mainWindowSocketUrl(await deps.fetchJson(`http://127.0.0.1:${deps.port}/json/list`), deps.port)
  } catch (error) {
    deps.log(`read-theme: stage=discover ${errorMessage(error)}`)
    return null
  }
  const socket = deps.openSocket(wsUrl)
  try {
    try {
      await socketOpened(socket)
    } catch (error) {
      deps.log(`read-theme: stage=connect ${errorMessage(error)}`)
      return null
    }
    try {
      const evaluated = await cdpSession(socket)('Runtime.evaluate', { expression: THEME_EXPRESSION, returnByValue: true })
      const value = evaluated.result?.value
      return typeof value === 'string' && value !== '' ? value : null
    } catch (error) {
      deps.log(`read-theme: stage=evaluate ${errorMessage(error)}`)
      return null
    }
  } finally {
    socket.close()
  }
}
