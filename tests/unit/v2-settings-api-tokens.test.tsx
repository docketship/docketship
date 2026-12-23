// @vitest-environment jsdom
// #3373: the Settings "API tokens" card creates, lists and revokes the hub's named API tokens (`POST /api/api-tokens`, `GET /api/api-tokens`, `POST /api/api-tokens/{id}:revoke`, #3300).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HubApiToken, SettingsApi } from '../../src/page/settings-types.js'
import { SettingsV2 } from '../../src/page/v2/settings-v2.js'
import { fakeSettingsApi } from '../helpers/settings-api.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)

const TOKEN_TEXT = 'dsk_' + 'placeholder'.repeat(2)

/** A hub's token list: `create` answers the text once, `list` never holds it, as the routes behave. */
const hubTokens = (seed: HubApiToken[] = []) => {
  const held = [...seed]
  const api: Partial<SettingsApi> = {
    apiTokens: vi.fn(async () => held.map((t) => ({ ...t }))),
    createApiToken: vi.fn(async (name: string, scope: 'read' | 'write') => {
      const view: HubApiToken = { id: `${'a'.repeat(63)}${held.length}`, name, scope, createdAt: '2026-12-03T10:00:00.000Z' }
      held.push(view)
      return { ...view, token: TOKEN_TEXT }
    }),
    revokeApiToken: vi.fn(async (id: string) => {
      const at = held.findIndex((t) => t.id === id)
      if (at >= 0) held.splice(at, 1)
    }),
  }
  return api
}

const mount = (over: Partial<SettingsApi>) => {
  const api = fakeSettingsApi(over)
  const storage = memoryStorage()
  const askWhy = vi.fn(async (_brief: string) => ({ threadId: 'thread-1' }))
  const view = render(<SettingsV2 api={api} askWhy={askWhy} storage={storage} />)
  return { api, storage, view, askWhy }
}

/** Creates one token named `name` through the card's form. */
const createToken = async (panel: HTMLElement, api: Partial<SettingsApi>, name: string, calls: number): Promise<void> => {
  fireEvent.change(within(panel).getByRole('textbox', { name: 'Token name' }), { target: { value: name } })
  // The button reads "Done" for two seconds after a create, so a second create waits for it to read "Create token" again.
  fireEvent.click(await within(panel).findByRole('button', { name: /Create token/ }, { timeout: 3_000 }))
  await waitFor(() => expect(api.createApiToken).toHaveBeenCalledTimes(calls))
}
const card = async (): Promise<HTMLElement> => screen.findByRole('region', { name: 'API tokens' })

describe('Settings API tokens card (#3373)', () => {
  it('creates a write token, shows its text once with the env line, lists it by name and scope, and a reload shows no text', async () => {
    const hub = hubTokens()
    const { api, storage, view } = mount(hub)
    const panel = await card()
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Token name' }), { target: { value: 'ci script' } })
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Token scope' }), { target: { value: 'write' } })
    fireEvent.click(within(panel).getByRole('button', { name: /Create token/ }))
    await waitFor(() => expect(api.createApiToken).toHaveBeenCalledWith('ci script', 'write'))
    expect((await within(panel).findByTestId('v2-new-api-token')).textContent).toContain(`DOCKETSHIP_API_TOKEN=${TOKEN_TEXT}`)
    expect(within(panel).getByText('ci script')).toBeTruthy()
    expect(within(panel).getByText('WRITE')).toBeTruthy()

    view.unmount()
    render(<SettingsV2 api={api} askWhy={vi.fn(async () => ({ threadId: 'thread-2' }))} storage={storage} />)
    const reloaded = await card()
    await within(reloaded).findByText('ci script')
    expect(within(reloaded).getByText('WRITE')).toBeTruthy()
    expect(document.body.textContent).not.toContain(TOKEN_TEXT)
  })

  it('creates a read token when the scope stays on its default', async () => {
    const { api } = mount(hubTokens())
    const panel = await card()
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Token name' }), { target: { value: 'dashboard' } })
    fireEvent.click(within(panel).getByRole('button', { name: /Create token/ }))
    await waitFor(() => expect(api.createApiToken).toHaveBeenCalledWith('dashboard', 'read'))
  })

  it('keeps Create token disabled while the name is blank', async () => {
    const { api } = mount(hubTokens())
    const panel = await card()
    expect(within(panel).getByRole('button', { name: /Create token/ }).hasAttribute('disabled')).toBe(true)
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Token name' }), { target: { value: '   ' } })
    expect(within(panel).getByRole('button', { name: /Create token/ }).hasAttribute('disabled')).toBe(true)
    expect(api.createApiToken).not.toHaveBeenCalled()
  })

  it('revokes a token and the list drops it', async () => {
    const seed: HubApiToken[] = [
      { id: 'b'.repeat(64), name: 'ci script', scope: 'write', createdAt: '2026-12-01T10:00:00.000Z' },
      { id: 'c'.repeat(64), name: 'dashboard', scope: 'read', createdAt: '2026-12-02T10:00:00.000Z' },
    ]
    const { api } = mount(hubTokens(seed))
    const panel = await card()
    await within(panel).findByText('dashboard')
    fireEvent.click(within(panel).getByRole('button', { name: 'Revoke ci script' }))
    await waitFor(() => expect(api.revokeApiToken).toHaveBeenCalledWith('b'.repeat(64)))
    await waitFor(() => expect(within(panel).queryByText('ci script')).toBeNull())
    expect(within(panel).getByText('dashboard')).toBeTruthy()
  })

  it('shows the hub text in red and keeps the list when a create is refused', async () => {
    const hub = hubTokens()
    const { api } = mount({ ...hub, createApiToken: vi.fn(async () => { throw new Error('This route needs a signed-in browser session.') }) })
    const panel = await card()
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Token name' }), { target: { value: 'ci script' } })
    fireEvent.click(within(panel).getByRole('button', { name: /Create token/ }))
    expect((await within(panel).findByRole('alert')).textContent).toContain('needs a signed-in browser session')
    expect(api.apiTokens).toHaveBeenCalledTimes(1)
    expect(within(panel).queryByTestId('v2-new-api-token')).toBeNull()
  })

  it('leaves the card out when the page shell names no hub', async () => {
    mount({ apiTokens: vi.fn(async () => null) })
    await screen.findByRole('region', { name: 'Account and display' })
    await waitFor(() => expect(screen.queryByRole('region', { name: 'API tokens' })).toBeNull())
  })

  it('counts the card in the General section head', async () => {
    mount(hubTokens())
    await card()
    // General with this card, and Autostart (docketship#350)
    expect(screen.getAllByText('7 CARDS').length).toBe(2)
  })
})

describe('Settings API tokens card keeps the new token out of briefs and live regions (#5455)', () => {
  it('sends a Discuss brief that holds the card text but not the token', async () => {
    const { api, askWhy } = mount(hubTokens())
    const panel = await card()
    await createToken(panel, api, 'ci script', 1)
    await within(panel).findByTestId('v2-new-api-token')
    fireEvent.click(within(panel).getByRole('button', { name: /^Discuss the api tokens panel/i }))
    await waitFor(() => expect(askWhy).toHaveBeenCalledTimes(1))
    const brief = askWhy.mock.calls[0]![0]
    expect(brief).not.toContain(TOKEN_TEXT)
    expect(brief).not.toContain('DOCKETSHIP_API_TOKEN=')
    expect(brief).toContain('API tokens')
    expect(brief).toContain('ci script')
  })

  it('announces no token text in any live region, and shows the whole token selectable with a Hide token button', async () => {
    const { api } = mount(hubTokens())
    const panel = await card()
    await createToken(panel, api, 'ci script', 1)
    const block = await within(panel).findByTestId('v2-new-api-token')
    for (const region of panel.querySelectorAll('[role="status"], [aria-live]')) expect(region.textContent).not.toContain(TOKEN_TEXT)
    expect(block.getAttribute('role')).not.toBe('status')
    const code = within(block).getByText(`DOCKETSHIP_API_TOKEN=${TOKEN_TEXT}`)
    expect(code.classList.contains('v2-ell')).toBe(false)
    expect(code.getAttribute('style')).toMatch(/user-select:\s*all/)
    expect(code.hasAttribute('data-sensitive')).toBe(true)
    fireEvent.click(within(block).getByRole('button', { name: 'Hide token' }))
    await waitFor(() => expect(within(panel).queryByTestId('v2-new-api-token')).toBeNull())
    expect(document.body.textContent).not.toContain(TOKEN_TEXT)
  })

  it('keeps the first token on screen when a second is created, each with its own Hide token button', async () => {
    const texts = ['dsk_firstfirstfirst', 'dsk_secondsecondsecond']
    const hub = hubTokens()
    let n = 0
    const create = vi.fn(async (name: string, scope: 'read' | 'write') => ({ id: `${'d'.repeat(63)}${n}`, name, scope, createdAt: '2026-12-03T10:00:00.000Z', token: texts[n++]! }))
    const { api } = mount({ ...hub, createApiToken: create })
    const panel = await card()
    await createToken(panel, api, 'first', 1)
    await within(panel).findByText(`DOCKETSHIP_API_TOKEN=${texts[0]}`)
    await createToken(panel, api, 'second', 2)
    await within(panel).findByText(`DOCKETSHIP_API_TOKEN=${texts[1]}`)
    expect(within(panel).getByText(`DOCKETSHIP_API_TOKEN=${texts[0]}`)).toBeTruthy()
    const hides = within(panel).getAllByRole('button', { name: 'Hide token' })
    expect(hides.length).toBe(2)
    fireEvent.click(hides[0]!)
    await waitFor(() => expect(within(panel).queryByText(`DOCKETSHIP_API_TOKEN=${texts[0]}`)).toBeNull())
    expect(within(panel).getByText(`DOCKETSHIP_API_TOKEN=${texts[1]}`)).toBeTruthy()
  })

  it('drops the shown token when that token is revoked', async () => {
    const { api } = mount(hubTokens())
    const panel = await card()
    await createToken(panel, api, 'ci script', 1)
    await within(panel).findByTestId('v2-new-api-token')
    fireEvent.click(within(panel).getByRole('button', { name: 'Revoke ci script' }))
    await waitFor(() => expect(within(panel).queryByTestId('v2-new-api-token')).toBeNull())
  })
})

describe('Settings Copy buttons without a usable clipboard (#5455)', () => {
  const setClipboard = (value: unknown): void => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value }) }
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  const NO_CLIPBOARD = /clipboard|copy/i

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled)
    setClipboard(undefined)
  })

  for (const [label, value] of [['is undefined', undefined], ['rejects', { writeText: vi.fn(() => Promise.reject(new Error('NotAllowedError'))) }]] as const) {
    it(`shows a fallback message on the API token Copy button when navigator.clipboard ${label}`, async () => {
      process.on('unhandledRejection', onUnhandled)
      setClipboard(value)
      const { api } = mount(hubTokens())
      const panel = await card()
      await createToken(panel, api, 'ci script', 1)
      fireEvent.click(await within(panel).findByRole('button', { name: 'Copy the env line' }))
      const alert = await within(panel).findByRole('alert')
      expect(alert.textContent).toMatch(NO_CLIPBOARD)
      expect(alert.textContent).not.toContain(TOKEN_TEXT)
      expect(alert.textContent).not.toContain('reading')
      expect(unhandled).toEqual([])
    })

    it(`shows a fallback message on the address Copy button when navigator.clipboard ${label}`, async () => {
      setClipboard(value)
      mount(hubTokens())
      const account = await screen.findByRole('region', { name: 'Account and display' })
      fireEvent.click(await within(account).findByRole('button', { name: /^Copy https:\/\/beta\.tailnet\.example/ }))
      expect((await within(account).findByRole('alert')).textContent).toMatch(NO_CLIPBOARD)
    })

    it(`shows a fallback message on the hub.origin Copy button when navigator.clipboard ${label}`, async () => {
      setClipboard(value)
      mount({ ...hubTokens(), passkeys: vi.fn(async () => ({ count: 0, configured: false })) })
      const passkeys = await screen.findByRole('region', { name: 'Passkeys' })
      fireEvent.click(await within(passkeys).findByRole('button', { name: 'Copy the hub.origin setting' }))
      expect((await within(passkeys).findByRole('alert')).textContent).toMatch(NO_CLIPBOARD)
    })
  }
})


describe('Settings API tokens card labels (docketship#5474)', () => {
  it('names the token-name input from the New token title and describes it by the row note', async () => {
    mount(hubTokens())
    const panel = await card()
    const name = await within(panel).findByRole('textbox', { name: 'Token name' })
    // jsdom does not move focus on a label press, so the test reads the label's `control`.
    const title = within(panel).getByText('New token', { selector: 'label' }) as HTMLLabelElement
    expect(title.control).toBe(name)
    expect(document.getElementById(name.getAttribute('aria-describedby') ?? '')?.textContent).toBe('The name says what the token is for.')
  })
})
