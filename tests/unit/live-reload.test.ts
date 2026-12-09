// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { loadedBuildId, pageIsBusy } from '../../src/page/live-reload.js'

afterEach(() => {
  document.body.replaceChildren()
})

describe('loadedBuildId (LIVE-RELOAD #79)', () => {
  it('reads data-build-id from the #picker-source badge', () => {
    document.body.innerHTML = '<div id="picker-source" data-build-id="abc1234">docketship picker v0.1.0 · abc1234</div>'
    expect(loadedBuildId(document)).toBe('abc1234')
  })

  it('is null when the page carries no badge', () => {
    expect(loadedBuildId(document)).toBeNull()
  })
})

describe('pageIsBusy (LIVE-RELOAD #79)', () => {
  it('is false on a quiet page', () => {
    document.body.innerHTML = '<button>Do this</button>'
    expect(pageIsBusy(document)).toBe(false)
  })

  it('is true while a text input has focus', () => {
    document.body.innerHTML = '<input type="text">'
    document.querySelector('input')?.focus()
    expect(pageIsBusy(document)).toBe(true)
  })

  it('is true while a textarea has focus', () => {
    document.body.innerHTML = '<textarea></textarea>'
    document.querySelector('textarea')?.focus()
    expect(pageIsBusy(document)).toBe(true)
  })

  it('is false while a checkbox has focus (no text is being typed)', () => {
    document.body.innerHTML = '<input type="checkbox">'
    document.querySelector('input')?.focus()
    expect(pageIsBusy(document)).toBe(false)
  })

  it('is true while a trigger reports an open popup', () => {
    document.body.innerHTML = '<button aria-expanded="true">⋯</button>'
    expect(pageIsBusy(document)).toBe(true)
  })

  it('is true while a base-ui trigger carries data-popup-open', () => {
    document.body.innerHTML = '<button data-popup-open>Project</button>'
    expect(pageIsBusy(document)).toBe(true)
  })

  // #169: a row button's tooltip opens on hover or focus; reading it is not work a reload interrupts.
  it('is false while only a tooltip trigger carries data-popup-open', () => {
    document.body.innerHTML = '<button data-slot="tooltip-trigger" data-popup-open>Snooze</button>'
    expect(pageIsBusy(document)).toBe(false)
  })
})
