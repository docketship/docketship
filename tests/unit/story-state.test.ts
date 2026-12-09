// docketship#3142: the one function that names a story's square and its row dot (the epic band and the priority view read the same value), and the reason a blocked or held row shows.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { Disposition } from '../../src/core/model.js'
import { blockerNote, readyNote, storyState, type ReadyGate } from '../../src/core/story-state.js'

const open = { state: 'open' } as const
const closed = { state: 'closed' } as const
const REPO = 'acme/app'
const ctx = { repo: REPO, epics: new Set([`${REPO}#2005`]), prs: new Set([`${REPO}#2439`]) }

describe('storyState', () => {
  it('reads blocked for a row whose facts are blocked or held (or deferred), in-review for in-review, ready for ready', () => {
    expect(storyState(open, false, false, { kind: 'blocked' })).toBe('blocked')
    expect(storyState(open, false, false, { kind: 'held' })).toBe('blocked')
    expect(storyState(open, false, false, { kind: 'deferred' })).toBe('blocked')
    expect(storyState(open, false, false, { kind: 'in-review' })).toBe('in-review')
    expect(storyState(open, false, false, { kind: 'ready' })).toBe('ready')
  })

  it('keeps done, running and needs-you ahead of the facts', () => {
    expect(storyState(closed, false, false, { kind: 'blocked' })).toBe('done')
    expect(storyState(open, true, false, { kind: 'blocked' })).toBe('running')
    expect(storyState(open, true, true, { kind: 'in-review' })).toBe('needs-you')
    expect(storyState(open, false, true, { kind: 'ready' })).toBe('needs-you')
  })

  it('reads ready when the row has no facts', () => {
    expect(storyState(open, false, false, null)).toBe('ready')
  })
})

describe('blockerNote: every blocked or held row names what holds it', () => {
  const blocked = (...refs: string[]): Disposition => ({ kind: 'blocked', refs })

  it('names an open story as #N, an epic as epic #N, an issue with no hub row as #N, and a PR as PR #N', () => {
    expect(blockerNote(blocked(`${REPO}#4`), ctx)).toBe('after #4')
    expect(blockerNote(blocked(`${REPO}#2005`), ctx)).toBe('after epic #2005')
    expect(blockerNote(blocked(`${REPO}#2851`), ctx)).toBe('after #2851')
    expect(blockerNote(blocked(`${REPO}#2439`), ctx)).toBe('after PR #2439')
  })

  it('lists several blockers in order and spells a blocker in another repo in full', () => {
    expect(blockerNote(blocked(`${REPO}#4`, `${REPO}#2005`, 'other/repo#7'), ctx)).toBe('after #4, epic #2005, other/repo#7')
  })

  it('names a held row by its marker text, a deferred row by its date, and the other holds by their cause', () => {
    expect(blockerNote({ kind: 'held', why: { code: 'marker', text: 'waiting for the vendor' } }, ctx)).toBe('held: waiting for the vendor')
    expect(blockerNote({ kind: 'held', why: { code: 'marker', text: '' } }, ctx)).toBe('held')
    expect(blockerNote({ kind: 'deferred', until: '2026-11-13' }, ctx)).toBe('held until 2026-11-13')
    expect(blockerNote({ kind: 'held', why: { code: 'on-hold-label' } }, ctx)).toBe('held: on-hold label')
    expect(blockerNote({ kind: 'held', why: { code: 'external', text: 'label needs-legal' } }, ctx)).toBe('held: label needs-legal')
    expect(blockerNote({ kind: 'held', why: { code: 'data', finding: { code: 'cycle', text: 'blocked in a cycle' } } }, ctx)).toBe('held: blocked in a cycle')
  })

  it('answers null for a row that is neither blocked nor held', () => {
    expect(blockerNote({ kind: 'ready' }, ctx)).toBeNull()
    expect(blockerNote({ kind: 'in-review', prs: [] }, ctx)).toBeNull()
    expect(blockerNote(null, ctx)).toBeNull()
  })
})

describe('the dot colors in band.css', () => {
  const css = readFileSync(new URL('../../src/page/band.css', import.meta.url), 'utf8')
  const theme = readFileSync(new URL('../../src/page/styles.css', import.meta.url), 'utf8')
  const STATES = ['done', 'running', 'needs-you', 'blocked', 'in-review', 'ready'] as const
  const tokenOf = (state: string): string | undefined => new RegExp(`\\.band-square-${state}\\s*\\{[^}]*background:\\s*var\\((--[\\w-]+)\\)`).exec(css)?.[1]

  // docketship#5029: each square class reads a token named for its own state, and the token keeps the palette color docketship#3142 gave that state.
  const SQUARE_TOKENS = {
    done: { token: '--color-square-done', palette: '--color-status-ready' },
    running: { token: '--color-square-running', palette: '--color-status-running' },
    'needs-you': { token: '--color-square-needs-you', palette: '--color-status-blocked' },
    blocked: { token: '--color-square-blocked', palette: '--color-status-held' },
    'in-review': { token: '--color-square-in-review', palette: '--color-status-in-review' },
    ready: { token: '--color-square-ready', palette: '--color-status-idle' },
  } as const satisfies Record<(typeof STATES)[number], { token: string; palette: string }>

  it('maps each state to its own color token', () => {
    const tokens = STATES.map(tokenOf)
    expect(tokens.every((t) => t !== undefined)).toBe(true)
    expect(new Set(tokens).size).toBe(STATES.length)
  })

  it('maps all six states to the token named for that state', () => {
    expect(Object.fromEntries(STATES.map((state) => [state, tokenOf(state)]))).toEqual(
      Object.fromEntries(STATES.map((state) => [state, SQUARE_TOKENS[state].token])),
    )
  })

  it('keeps the palette color each state square had before the rename', () => {
    const block = (selector: string): string => new RegExp(`${selector}\\s*\\{([^}]*)\\}`).exec(theme)?.[1] ?? ''
    for (const state of STATES) {
      const { token, palette } = SQUARE_TOKENS[state]
      expect(new RegExp(`${token}:\\s*var\\(${palette}\\)\\s*;`).test(block(':root')), `${token} in :root`).toBe(true)
    }
  })

  it('resolves each state token to a palette color defined for the dark root and for the light appearance, with a different value in each', () => {
    const block = (selector: string): string => new RegExp(`${selector}\\s*\\{([^}]*)\\}`).exec(theme)?.[1] ?? ''
    const dark = block(':root')
    const light = block("html\\[data-appearance='light'\\]")
    const value = (text: string, token: string): string | undefined => new RegExp(`${token}:\\s*([^;]+);`).exec(text)?.[1]
    for (const state of STATES) {
      const { palette } = SQUARE_TOKENS[state]
      const darkValue = value(dark, palette)
      const lightValue = value(light, palette)
      expect(darkValue, `${palette} in :root`).toBeDefined()
      expect(lightValue, `${palette} in the light appearance`).toBeDefined()
      expect(darkValue, `${palette} dark and light`).not.toBe(lightValue)
    }
  })

  it('draws no square for a waiting state that no longer exists', () => {
    expect(css).not.toContain('band-square-waiting')
  })
})

// docketship#3151: the reason a ready story has not started, from the launch sources autostart reads.
describe('readyNote', () => {
  const open: ReadyGate = { autostart: { labels: ['approved'] }, paused: false, loadHold: false, slotsFull: false, budgetSpent: false }

  it('reads `PR backlog N/M` while the repo has more open story PRs than its cap, after a load hold and before a full slot', () => {
    const backlog = { open: 71, max: 60 }
    expect(readyNote(['story', 'approved'], { ...open, backlog })).toBe('PR backlog 71/60')
    expect(readyNote(['story', 'approved'], { ...open, backlog, slotsFull: true, budgetSpent: true })).toBe('PR backlog 71/60')
    expect(readyNote(['story', 'approved'], { ...open, backlog, loadHold: true })).toBe('load hold')
  })

  it('names a story that autostart would start next with no note', () => {
    expect(readyNote(['story', 'approved'], open)).toBeNull()
  })

  it('reads `autostart off` for a repo with no autostart, whatever the labels', () => {
    expect(readyNote(['story', 'approved'], { ...open, autostart: null })).toBe('autostart off')
  })

  it('reads `not approved` when the policy requires the `approved` label and the story lacks it', () => {
    expect(readyNote(['story'], open)).toBe('not approved')
    expect(readyNote(['story'], { ...open, autostart: { labels: [] } })).toBeNull()
    expect(readyNote(['story'], { ...open, autostart: { labels: ['mechanical'] } })).toBeNull()
  })

  it('reads `slots full`, then `hourly budget spent`, for an approved story', () => {
    expect(readyNote(['approved'], { ...open, slotsFull: true, budgetSpent: true })).toBe('slots full')
    expect(readyNote(['approved'], { ...open, budgetSpent: true })).toBe('hourly budget spent')
  })

  it('reads `autostart paused`, then `load hold`, ahead of a full slot and a spent budget (docketship#3166)', () => {
    const all = { ...open, paused: true, loadHold: true, slotsFull: true, budgetSpent: true }
    expect(readyNote(['approved'], all)).toBe('autostart paused')
    expect(readyNote(['approved'], { ...all, paused: false })).toBe('load hold')
    expect(readyNote(['story'], all)).toBe('not approved')
  })

  it('puts a missing approval and a repo with autostart off ahead of a full slot', () => {
    expect(readyNote(['story'], { ...open, slotsFull: true })).toBe('not approved')
    expect(readyNote(['approved'], { autostart: null, paused: true, loadHold: true, slotsFull: true, budgetSpent: true })).toBe('autostart off')
  })
})
