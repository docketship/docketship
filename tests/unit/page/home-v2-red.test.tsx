// @vitest-environment jsdom
// docketship#5163 (reqts/home-hierarchy.md, "Color" rule 1): on the /v2 home red marks only what the owner must act on now.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { AttentionRow } from '../../../src/core/attention.js'
import type { ScorecardDay } from '../../../src/core/scorecard.js'
import type { WhyHubRow } from '../../../src/page/attention-api.js'
import type { OrderView } from '../../../src/page/priority-types.js'
import { HomeV2 } from '../../../src/page/v2/home-v2.js'
import type { RunwayResponse } from '../../../src/usage/runway-response.js'
import { fullPage } from '../../helpers/home-v2-page.js'
import { v2Priority, v2Props } from '../../helpers/home-v2-props.js'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

/** The red token, as a custom property or as its Light value (jsdom writes a hex color as `rgb()`). */
const RED = /--v2-red|#a8261f|rgb\(168, 38, 31\)/i

/** Which entry of the spec's list a red element is, or null when it is none of them. */
function allowed(el: Element): string | null {
  const text = (el.textContent ?? '').trim()
  const panel = el.closest('[data-testid^="v2-"][aria-label]')?.getAttribute('data-testid')
  if (panel === 'v2-needs-you') {
    if (el.closest('.v2-heat') === null) return /^\d+$/.test(text) ? 'needs: do now or over a week' : null
    return /^\d+$/.test(text) ? 'needs: do now total, over-a-week total or hottest cell' : null
  }
  if (panel === 'v2-stalled') return text === 'CI RED' || text === 'CONFLICT' ? 'stalled: cause tag' : null
  if (panel === 'v2-moving') return text.startsWith('▼') ? 'moving: pace below normal' : text === '1' ? 'moving: reverts' : null
  return null
}

describe('red on the /v2 home', () => {
  it('renders only on the elements the spec lists', async () => {
    const data = fullPage(Date.now())
    // A machine with no load reading draws a DOWN row in the emergency band (#5468), inverted ground rather than red, so it adds nothing to the red set.
    data.env.machinesDown = [{ machine: 'gamma', reason: 'agent not connected' }]
    render(
      <HomeV2
        {...v2Props({
          loadEnv: async () => data.env,
          loadRunway: async () => data.runway as RunwayResponse,
          loadScorecard: async () => data.scorecard as ScorecardDay[],
          loadAttention: async () => data.attention as AttentionRow[],
          loadRows: async () => data.rows as WhyHubRow[],
          priority: v2Priority(data.order as OrderView),
        })}
      />,
    )
    await waitFor(() => expect(screen.getAllByTestId('v2-stalled-row').length).toBeGreaterThan(0))
    await waitFor(() => expect(screen.getByTestId('v2-emergency').textContent).toBe('GAMMA DOWN: agent not connected'))
    await waitFor(() => expect(screen.getByTestId('v2-moving').textContent).toContain('of 25 merged'))
    const red = [...screen.getByTestId('v2-root').querySelectorAll('[style], [fill], [stroke]')].filter((el) => RED.test(`${el.getAttribute('style') ?? ''} ${el.getAttribute('fill') ?? ''} ${el.getAttribute('stroke') ?? ''}`))
    // The root declares the theme's custom properties; it draws nothing in red itself.
    const drawn = red.filter((el) => el.getAttribute('data-testid') !== 'v2-root')
    expect(drawn.filter((el) => allowed(el) === null).map((el) => el.outerHTML.slice(0, 120))).toEqual([])
    expect(new Set(drawn.map(allowed))).toEqual(new Set(['needs: do now or over a week', 'needs: do now total, over-a-week total or hottest cell', 'stalled: cause tag', 'moving: pace below normal', 'moving: reverts']))
  })
})
