// @vitest-environment jsdom
// docketship#5174: "+N MORE" on the /v2 Stalled panel lists the other stalled epics in the panel; it no longer links to the Priority page.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HomeV2 } from '../../../src/page/v2/home-v2.js'
import type { WhyHubRow } from '../../../src/page/attention-api.js'
import type { OrderView } from '../../../src/page/priority-types.js'
import { v2Order, v2Priority, v2Props } from '../../helpers/home-v2-props.js'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

const EPICS = 9

/** Nine epics, each with one story that waits on a red PR, so nine rows stall and two sit past the seven the panel shows. */
function manyStalled(): { order: OrderView; rows: WhyHubRow[] } {
  const epicKeys = Array.from({ length: EPICS }, (_, i) => `acme/app#${i + 1}`)
  const storyKey = (i: number): string => `acme/app#${i + 11}`
  const order: OrderView = {
    ...v2Order,
    order: { repo: 'acme/app', version: 1, epics: epicKeys.map((epic, i) => ({ epic, stories: [storyKey(i)] })) },
    epics: Object.fromEntries(epicKeys.map((epic, i) => [epic, { number: i + 1, title: `EPIC: Epic ${i + 1}: words`, url: `https://github.com/acme/app/issues/${i + 1}`, phase: 'build', closed: [] }])),
    stories: Object.fromEntries(epicKeys.map((epic, i) => [storyKey(i), { number: i + 11, title: `story ${i + 1}`, url: `https://github.com/acme/app/issues/${i + 11}`, labels: [], epic, blockedBy: [], state: 'ready', note: null }])),
  }
  const rows = epicKeys.flatMap((_, i) => [
    { key: `story:${storyKey(i)}`, threadUrl: null, state: { kind: 'waiting', facts: { kind: 'in-review', prs: [{ repo: 'acme/app', number: 91 + i }] } }, presentation: { actions: [] } },
    { key: `pr:acme/app#${91 + i}`, threadUrl: null, state: { kind: 'waiting', facts: { kind: 'red', why: ['checks'], failing: [{ name: 'test-app', line: null }] } }, presentation: { actions: [{ op: 'rerun-checks' }, { op: 'discuss' }, { op: 'reply' }] } },
  ]) as unknown as WhyHubRow[]
  return { order, rows }
}

function home(): void {
  const { order, rows } = manyStalled()
  render(<HomeV2 {...v2Props({ priority: v2Priority(order), loadRows: async () => rows })} />)
}

const panel = (): HTMLElement => screen.getByTestId('v2-stalled')
const rowsShown = (): HTMLElement[] => within(panel()).queryAllByTestId('v2-stalled-row')

describe('+N MORE on the Stalled panel', () => {
  it('shows seven rows and a +2 MORE press that is a button, not a link to the Priority page', async () => {
    home()
    await waitFor(() => expect(rowsShown()).toHaveLength(7))
    expect(within(panel()).getByRole('button', { name: /\+2 MORE/ })).toBeTruthy()
    expect(within(panel()).queryByRole('link', { name: /MORE/ })).toBeNull()
  })

  it('a press shows all nine rows, each with its cause tag and its buttons', async () => {
    home()
    await waitFor(() => expect(rowsShown()).toHaveLength(7))
    fireEvent.click(within(panel()).getByRole('button', { name: /\+2 MORE/ }))
    await waitFor(() => expect(rowsShown()).toHaveLength(EPICS))
    for (const row of rowsShown()) {
      expect(within(row).getByTestId('v2-stalled-meta').textContent).toContain('CI RED')
      expect(within(row).getAllByRole('button').map((b) => b.textContent)).toEqual(['Retry CI', 'Discuss'])
    }
  })

  it('a second press closes the list back to seven rows', async () => {
    home()
    await waitFor(() => expect(rowsShown()).toHaveLength(7))
    const press = within(panel()).getByRole('button', { name: /\+2 MORE/ })
    fireEvent.click(press)
    await waitFor(() => expect(rowsShown()).toHaveLength(EPICS))
    expect(press.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(within(panel()).getByRole('button', { name: /SHOW FEWER/ }))
    await waitFor(() => expect(rowsShown()).toHaveLength(7))
  })
})
