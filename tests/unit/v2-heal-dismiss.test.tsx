// @vitest-environment jsdom
// docketship#5467: the self-heal list in the Rows status line closes on Escape and on a click outside it, as the frame's menus do.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HealV2 } from '../../src/page/v2/heal-v2.js'
import { healFixture } from '../helpers/heal-fixture.js'
import './../helpers/test-owner.js'

beforeEach(() => {
  const el = document.createElement('script')
  el.id = 'picker-hub-config'
  el.type = 'application/json'
  el.textContent = JSON.stringify({ url: 'https://hub.example.test', token: 't0k' })
  document.body.append(el)
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(healFixture), { status: 200 }))
})
afterEach(() => {
  cleanup()
  document.getElementById('picker-hub-config')?.remove()
  vi.unstubAllGlobals()
})

const openList = async (): Promise<void> => {
  render(<><button type="button">elsewhere</button><HealV2 /></>)
  fireEvent.click(await screen.findByRole('button', { name: /self-heals/i }))
  expect(screen.getByRole('list', { name: /self-heals/i })).toBeTruthy()
}

describe('HealV2 dismiss (#5467)', () => {
  it('closes the list on Escape', async () => {
    await openList()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('list', { name: /self-heals/i })).toBeNull()
  })

  it('closes the list on a click outside it', async () => {
    await openList()
    fireEvent.click(screen.getByRole('button', { name: 'elsewhere' }))
    expect(screen.queryByRole('list', { name: /self-heals/i })).toBeNull()
  })

  it('keeps the list open on a click inside it', async () => {
    await openList()
    fireEvent.click(screen.getByRole('list', { name: /self-heals/i }))
    expect(screen.getByRole('list', { name: /self-heals/i })).toBeTruthy()
  })
})
