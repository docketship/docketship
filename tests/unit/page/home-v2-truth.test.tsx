// @vitest-environment jsdom
// docketship#5163 (reqts/home-hierarchy.md, "States" and "Interaction"): every number on the /v2 home says when it is old, every item starts a thread, and a number
// with a definition shows it.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { HomeV2, type HomeV2Props } from '../../../src/page/v2/home-v2.js'
import { v2Attention, v2Env, v2Order, v2Priority, v2Props, v2Rows } from '../../helpers/home-v2-props.js'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const panel = (id: string): HTMLElement => screen.getByTestId(`v2-${id}`)
const STALE = /as of \d\d:\d\d · retrying/

/** A read that answers once and fails ever after. */
function once<T>(value: T): () => Promise<T> {
  let calls = 0
  return async () => {
    calls += 1
    if (calls > 1) throw new Error('hub down')
    return value
  }
}

describe('a failed read after a good one', () => {
  it('keeps the Needs you numbers and adds the `as of` line to that panel', async () => {
    render(<HomeV2 {...v2Props({ loadAttention: once(v2Attention), envPollMs: 20 })} />)
    await waitFor(() => expect(panel('needs-you').textContent).toMatch(STALE))
    expect(panel('needs-you').textContent).toContain('1WAITING')
    expect(panel('needs-you').querySelector('.v2-heat')).not.toBeNull()
  })

  it.each<[string, () => Partial<HomeV2Props>, string[]]>([
    ['order', () => ({ priority: { ...v2Priority(), load: once(v2Order) } }), ['finishing', 'stalled']],
    ['row', () => ({ loadRows: once(v2Rows()) }), ['stalled']],
    ['autostart', () => ({ autostart: { load: once({ paused: false, startsThisHour: 0, perHour: 5, running: 0, ready: 3 }), setPaused: async () => undefined } }), ['fleet']],
    ['merge lane', () => ({ mergeLane: { load: once([]) } }), ['fleet']],
    ['scorecard', () => ({ loadScorecard: once([]) }), ['moving']],
  ])('adds the `as of` line to each panel that shows a failed %s read', async (_name, over, panels) => {
    render(<HomeV2 {...v2Props({ ...over(), envPollMs: 20 })} />)
    await waitFor(() => {
      for (const id of panels) expect(panel(id).textContent, id).toMatch(STALE)
    })
  })
})

describe('the first order read', () => {
  it('prints neither empty line while it has failed, and reads the orders again on the next poll', async () => {
    let calls = 0
    const load = async (): Promise<typeof v2Order> => {
      calls += 1
      if (calls < 4) throw new Error('hub down')
      return v2Order
    }
    render(<HomeV2 {...v2Props({ priority: { ...v2Priority(), load }, envPollMs: 40 })} />)
    await waitFor(() => expect(calls).toBeGreaterThan(0))
    await waitFor(() => expect(within(panel('finishing')).getByTestId('v2-unread').textContent).toBe('acme/app: order not read · retrying'))
    expect(screen.queryByText('No stalled epics')).toBeNull()
    expect(screen.queryByText('No epic at 80% or more')).toBeNull()
    await waitFor(() => expect(screen.getByText('No epic at 80% or more')).toBeTruthy())
    expect(screen.queryByTestId('v2-unread')).toBeNull()
  })

  it('prints neither empty line while the repo list cannot be read', async () => {
    render(<HomeV2 {...v2Props({ priority: { ...v2Priority(), repos: async () => { throw new Error('hub down') } } })} />)
    await waitFor(() => expect(panel('fleet').textContent).toContain('BUSY'))
    expect(screen.queryByText('No stalled epics')).toBeNull()
    expect(screen.queryByText('No epic at 80% or more')).toBeNull()
  })
})

describe('what a failed order read leaves alone', () => {
  const release = { ...v2Env, releases: [{ repo: 'acme/app', blocker: 'staging smoke test has not passed since the last merge' }] }

  it('keeps a held release on Stalled while no order has been read, and reads no epic count', async () => {
    render(<HomeV2 {...v2Props({ loadEnv: async () => release, priority: { ...v2Priority(), load: async () => { throw new Error('hub down') } } })} />)
    expect(await screen.findByRole('button', { name: 'Rerun smoke' })).toBeTruthy()
    expect(within(panel('stalled')).getByTestId('v2-key-number').textContent).toBe('–')
  })

  it('says the order is not read while the repo list cannot be read', async () => {
    render(<HomeV2 {...v2Props({ priority: { ...v2Priority(), repos: async () => { throw new Error('hub down') } } })} />)
    await waitFor(() => expect(within(panel('finishing')).getByTestId('v2-unread').textContent).toBe('Epic order not read · retrying'))
  })

  it('stamps no panel for a repo that has never been read', async () => {
    const priority = { ...v2Priority(), repos: async () => ['acme/app', 'acme/other'], load: async (repo: string) => { if (repo === 'acme/other') throw new Error('403'); return v2Order } }
    render(<HomeV2 {...v2Props({ priority })} />)
    await waitFor(() => expect(within(panel('finishing')).getByTestId('v2-unread').textContent).toBe('acme/other: order not read · retrying'))
    for (const id of ['needs-you', 'finishing', 'stalled']) expect(panel(id).textContent, id).not.toMatch(STALE)
  })

  it('stamps no panel for a failing repo the filter hides', async () => {
    localStorage.setItem('picker.repos', JSON.stringify({ all: false, repos: ['acme/app'] }))
    let calls = 0
    const priority = { ...v2Priority(), repos: async () => ['acme/app', 'acme/other'], load: async (repo: string) => { if (repo === 'acme/other' && (calls += 1) > 1) throw new Error('403'); return v2Order } }
    render(<HomeV2 {...v2Props({ priority, envPollMs: 20 })} />)
    await waitFor(() => expect(calls).toBeGreaterThan(3))
    for (const id of ['needs-you', 'finishing', 'stalled']) expect(panel(id).textContent, id).not.toMatch(STALE)
  })
})

describe('a click on an item', () => {
  const asked = (): { briefs: string[]; askWhy: HomeV2Props['askWhy'] } => {
    const briefs: string[] = []
    return { briefs, askWhy: async (brief) => (briefs.push(brief), { threadId: 't1' }) }
  }

  it('on a machine row starts a thread naming the machine, its CPU and its load', async () => {
    const { briefs, askWhy } = asked()
    render(<HomeV2 {...v2Props({ askWhy })} />)
    const row = await screen.findByRole('button', { name: /^alpha: start a thread/ })
    expect(row.getAttribute('title')).toContain('Click to start a thread about it, with these numbers.')
    fireEvent.click(row)
    expect(briefs[0]).toContain('Machine alpha: 99% CPU busy, load 9 on 4 cores, hot.')
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(briefs).toHaveLength(2)
  })

  it('on a pool row starts a thread naming the pool\'s used share', async () => {
    const { briefs, askWhy } = asked()
    render(<HomeV2 {...v2Props({ askWhy })} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Team 1: start a thread/ }))
    expect(briefs[0]).toContain('Pool Team 1: 40% of its weekly allowance used')
  })
})

describe('a number with a definition', () => {
  it('draws a dotted underline and a tooltip on Capacity\'s margin and Moving\'s PRs landed', async () => {
    render(<HomeV2 {...v2Props({ loadEnv: async () => v2Env })} />)
    const margin = within(panel('capacity')).getByTestId('v2-key-number')
    await waitFor(() => expect(margin.textContent).toMatch(/D$/))
    expect(margin.style.textDecoration).toContain('underline dotted')
    expect(margin.getAttribute('title')).toContain('reset')
    const landed = within(panel('moving')).getByTestId('v2-prs-landed')
    expect(landed.textContent).toBe('25')
    expect(landed.style.textDecoration).toContain('underline dotted')
    expect(landed.getAttribute('title')).toContain('normal is 8 by this time of day')
  })
})
