// Setup for the `components` vitest project (#811). That project runs with isolate: false, so a worker's jsdom document outlives a test
// file; a mount left in <body> by one file (theme-match-header.test.tsx saw two "Theme" comboboxes) would reach the next file.
// A file starts on an empty body and every test ends by unmounting and emptying it.
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'
import { forgetReads } from '../../src/page/v2/read-cache.js'
import { holdRepoSwitches } from '../../src/page/repo-switches.js'
import { installTestOwner } from './test-owner.js'

declare global {
  // The window's own innerWidth descriptor, read once per worker before any test file runs.
  var __componentsSetupInnerWidth: { held: PropertyDescriptor | undefined } | undefined
}

const emptyBody = (): void => {
  if (typeof document !== 'undefined') document.body.replaceChildren()
}

// docketship#5146: priority-view.test.tsx set a 390 window in beforeEach and kept it, so the next file in the worker rendered the /v2
// home's phone band and lost the By repo table's closed-per-day title. Every test ends on the worker's first innerWidth.
const restoreWidth = (): void => {
  if (typeof window === 'undefined') return
  globalThis.__componentsSetupInnerWidth ??= { held: Object.getOwnPropertyDescriptor(window, 'innerWidth') }
  const { held } = globalThis.__componentsSetupInnerWidth
  if (held === undefined) Reflect.deleteProperty(window, 'innerWidth')
  else Object.defineProperty(window, 'innerWidth', held)
}

// docketship#5530: main.test.tsx left the URL at `/v2/rows?repo=Example-Org/example-app`, and NeedsV2 narrows its cards by `?repo=` (and by the
// `picker.repos` filter in localStorage), so the next file in the worker drew no card. Every test ends on `/` with empty storage.
const resetPageState = (): void => {
  if (typeof window === 'undefined') return
  window.history.replaceState(null, '', '/')
  window.localStorage.clear()
  window.sessionStorage.clear()
  holdRepoSwitches(null)
}

// reqts/page-read-cache.md: every test starts with an empty page read cache, in memory and in storage.
forgetReads()
emptyBody()
restoreWidth()
resetPageState()
installTestOwner()
afterEach(() => {
  forgetReads()
  cleanup()
  emptyBody()
  restoreWidth()
  resetPageState()
  installTestOwner()
})
