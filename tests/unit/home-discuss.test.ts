// docketship#5038: the words a home click or a panel's Discuss button sends as a thread's first message, and the hover text that says which of the two a click will do.
import { describe, expect, it } from 'vitest'
import { hoverText, itemBrief, panelBrief } from '../helpers/home-discuss.ts'

const AT = '2026-12-01T09:30:00.000Z'

describe('itemBrief', () => {
  it('names the item first, then the values the home showed, then when', () => {
    const brief = itemBrief('Alpha-2', 'Hot 3.4/core · 99% CPU', AT)
    expect(brief.split('\n')[0]).toBe('Alpha-2: Hot 3.4/core · 99% CPU')
    expect(brief).toContain(`shown on the picker home at ${AT}`)
  })
})

describe('panelBrief', () => {
  it('names the panel on the first line and carries the shown text whole', () => {
    const brief = panelBrief('System health', 'Alpha Hot 2.3/core · 18% CPU · 25% mem free Beta OK 0.5/core', AT)
    expect(brief.split('\n')[0]).toBe('System health panel')
    expect(brief).toContain('Alpha Hot 2.3/core · 18% CPU · 25% mem free Beta OK 0.5/core')
    expect(brief).toContain(`shown on the picker home at ${AT}`)
  })
})

describe('hoverText', () => {
  it('says a click opens the story\'s thread when the item has one', () => {
    expect(hoverText({ story: '#4469' })).toBe("opens story #4469's thread")
  })

  it('says a click starts a thread when the item has none', () => {
    expect(hoverText(null)).toBe('starts a thread')
  })
})
