// reqts/v2-setup.md: the model behind /v2/setup turns the hub's setup reads into the eight sections' states, their tags and the status line.
import { describe, expect, it } from 'vitest'
import { ownersOf, presetOf, repoRows, setupV2Model, statusText, type SetupV2Model } from '../../src/page/v2/setup-v2-model.js'
import { hubView, PROVIDERS, readyInput, repoNames, setupInput, stepsData } from '../fixtures/v2-setup.js'

const tags = (m: SetupV2Model): string[] => m.sections.map((s) => s.tag)
const section = (m: SetupV2Model, id: string) => m.sections.find((s) => s.id === id)!

describe('setupV2Model sections (reqts/v2-setup.md)', () => {
  it('reads every section in its state A from the mockups\' data', () => {
    const m = setupV2Model(setupInput())
    expect(m.sections.map((s) => [s.n, s.title])).toEqual([[1, 'Who'], [2, 'This machine'], [3, 'Limits'], [4, 'Models'], [5, 'Repos'], [6, 'Repo setup'], [7, 'Events'], [8, 'First view']])
    expect(tags(m)).toEqual(['DONE', 'DONE', 'TO DO', 'TO DO', 'TO DO', 'TO DO', 'TO DO', 'WAITING'])
    expect(m.sections.map((s) => s.runsIn)).toEqual(['RUNS IN THE CLI', 'RUNS IN THE CLI', 'RUNS ON THIS PAGE', 'RUNS ON THIS PAGE', 'RUNS ON THIS PAGE', 'RUNS ON THIS PAGE', 'RUNS ON THIS PAGE', 'RUNS ON THIS PAGE'])
    expect(m.who).toEqual({ kind: 'signed-in', login: 'example-owner', hubName: 'Studio' })
    expect(m.machine.kind).toBe('connected')
    expect(m.limits.preset).toBe('standard')
    expect(m.models.kind).toBe('table')
    expect(m.repos.kind).toBe('pick')
    expect(m.repoSetup.kind).toBe('rows')
    expect(m.events.kind).toBe('choose')
    expect(m.firstView).toEqual({ kind: 'waiting', missing: ['limits', 'models', 'repos', 'repo-setup', 'events'] })
  })

  it('Who: not signed in is TO DO with gh auth login; a missing scope is BLOCKED with gh auth refresh', () => {
    const out = setupV2Model(setupInput({ hub: hubView({ github: { ok: false, login: null, problem: 'not signed in' } }), steps: stepsData({ who: { status: 'gap', gap: { kind: 'not-signed-in' } } }) }))
    expect(section(out, 'who')).toMatchObject({ tag: 'TO DO', state: 'B' })
    expect(out.who).toMatchObject({ kind: 'not-signed-in', command: 'gh auth login', hubName: 'Studio' })
    const scope = setupV2Model(setupInput({ steps: stepsData({ who: { status: 'gap', gap: { kind: 'missing-scope', scope: 'workflow' } } }) }))
    expect(section(scope, 'who')).toMatchObject({ tag: 'BLOCKED', state: 'C' })
    expect(scope.who).toMatchObject({ kind: 'missing-scope', scope: 'workflow', command: 'gh auth refresh -s workflow', login: 'example-owner' })
  })

  it('This machine: the hub machine row comes first; no agent is TO DO; a hub-only install is state D', () => {
    const two = setupV2Model(setupInput({ hub: hubView({ machines: [{ id: 'j', label: 'Laptop', connected: true }, { id: 'm', label: 'Studio', connected: true }] }) }))
    expect(two.machine.rows.map((r) => [r.label, r.hub])).toEqual([['Studio', true], ['Laptop', false]])
    const none = setupV2Model(setupInput({ hub: hubView({ machines: [] }) }))
    expect(section(none, 'machine')).toMatchObject({ tag: 'TO DO', state: 'C' })
    const hubOnly = setupV2Model(setupInput({ hub: hubView({ machines: [] }), hubOnly: true }))
    expect(section(hubOnly, 'machine')).toMatchObject({ tag: 'TO DO', state: 'D', title: 'Machines', runsIn: 'RUNS ON EACH T3 MACHINE' })
    expect(hubOnly.machine.kind).toBe('hub-only')
    expect(section(hubOnly, 'models')).toMatchObject({ tag: 'BLOCKED' })
    expect(hubOnly.models.kind).toBe('hub-only')
  })

  it('Limits: the values name a preset or Custom, and a saved machine limit is DONE', () => {
    expect(presetOf({ threads: 2, perHour: 10, launches: 4, turns: 25, hours: 24 })).toBe('light')
    expect(presetOf({ threads: 4, perHour: 20, launches: 8, turns: 50, hours: 72 })).toBe('standard')
    expect(presetOf({ threads: 8, perHour: 40, launches: 16, turns: 100, hours: 168 })).toBe('busy')
    expect(presetOf({ threads: 6, perHour: 20, launches: 8, turns: 50, hours: 72 })).toBe('custom')
    const saved = setupV2Model(setupInput({ limits: { hubMachine: 'Studio', saved: true, values: { threads: 6, perHour: 20, launches: 8, turns: 50, hours: 72 } } }))
    expect(section(saved, 'limits').tag).toBe('DONE')
    expect(saved.limits.preset).toBe('custom')
  })

  it('Models: no provider is BLOCKED; each cell offers only its lane provider\'s models; a replaced cell is flagged', () => {
    const none = setupV2Model(setupInput({ models: { threshold: 70, overridden: false, providers: [] }, hub: hubView({ models: { table: hubView().models.table, changed: [], providers: 0 } }) }))
    expect(section(none, 'models')).toMatchObject({ tag: 'BLOCKED', state: 'B' })
    const m = setupV2Model(setupInput())
    const deep = m.models.rows.find((r) => r.tier === 'deep')!
    expect(deep.cells.claude.models).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'])
    expect(deep.cells.openrouter.models).toEqual(['deepseek-v4-flash-latest', 'glm-flash-latest', 'gpt-x · codex'])
    expect(deep.cells.openrouter).toMatchObject({ replaced: true, model: 'gpt-x · codex', effort: 'medium', efforts: ['medium', 'high'] })
    expect(deep.cells.claude.replaced).toBe(false)
    expect(m.models.rows.map((r) => r.tier)).toEqual(['menial', 'daily-coding', 'daily-general', 'deep'])
    expect(section(setupV2Model(setupInput({ models: { threshold: 70, overridden: true, providers: PROVIDERS } })), 'models').tag).toBe('DONE')
  })

  it('Repos: 300 repos show 8 rows, a search narrows by name, an owner filters, and owners count their repos', () => {
    const all = repoNames(300)
    expect(repoRows(all, { q: '', owner: 'all', limit: 8 })).toHaveLength(8)
    expect(repoRows(all, { q: 'vitest', owner: 'all', limit: 8 })).toEqual(['example-owner/vitest-result-cache'])
    expect(repoRows(all, { q: '', owner: 'acme-org', limit: 8 }).every((r) => r.startsWith('acme-org/'))).toBe(true)
    const owners = ownersOf(all, 'example-owner')
    expect(owners[0]).toEqual({ owner: 'example-owner', count: all.filter((r) => r.startsWith('example-owner/')).length })
    expect(owners.map((o) => o.owner)).toContain('docketship')
    const listing = setupV2Model(setupInput({ sample: { listing: [{ owner: 'example-owner', count: 180, state: 'done' }, { owner: 'docketship', count: null, state: 'listing' }] } }))
    expect(section(listing, 'repos')).toMatchObject({ tag: 'LISTING', state: 'A' })
  })

  it('Repo setup and Events: blocked detection is BLOCKED with its reason; a tier 1 repo puts Events on the App path', () => {
    const blocked = setupV2Model(setupInput({ steps: stepsData({ 'repo-setup': { status: 'blocked', reason: 'No repo is tracked yet.' }, events: { status: 'blocked', reason: 'No tracked repo has its epic label yet.' } }) }))
    expect(section(blocked, 'repo-setup')).toMatchObject({ tag: 'BLOCKED' })
    expect(blocked.repoSetup).toMatchObject({ kind: 'blocked', reason: 'No repo is tracked yet.' })
    expect(section(blocked, 'events')).toMatchObject({ tag: 'BLOCKED' })
    const app = setupV2Model(setupInput({ steps: stepsData({ events: { status: 'gap', gap: { repos: [{ repo: 'example-owner/vitest-result-cache', tier: 1 }, { repo: 'docketship/docketship', tier: 3, reason: 'polling' }] } } }) }))
    expect(app.events).toMatchObject({ kind: 'app', live: 1, total: 2 })
    expect(section(app, 'events').state).toBe('B')
  })
})

describe('the status line and First view', () => {
  it('counts done, to do, blocked and waiting steps', () => {
    const m = setupV2Model(setupInput())
    expect(m.status).toEqual({ done: 2, todo: 5, blocked: 0, waiting: 1, ready: false })
    expect(statusText(m.status)).toBe('2 of 8 steps done · 5 to do · 0 blocked · 1 waiting')
    expect(m.bar).toEqual(['done', 'done', 'todo', 'todo', 'todo', 'todo', 'todo', 'off'])
  })

  it('reads READY at 7 done, and First view becomes YOUR MOVE', () => {
    const m = setupV2Model(readyInput())
    expect(tags(m)).toEqual(['DONE', 'DONE', 'DONE', 'DONE', 'DONE', 'DONE', 'DONE', 'YOUR MOVE'])
    expect(m.status).toEqual({ done: 7, todo: 1, blocked: 0, waiting: 0, ready: true })
    expect(statusText(m.status)).toBe('7 of 8 steps done · open Needs me to start')
    expect(m.firstView).toEqual({ kind: 'ready', missing: [] })
  })
})

describe('setupV2Model with a read that failed (docketship#5464)', () => {
  it('reads Limits and Models as WAITING and keeps them out of the first view\'s done list when their reads failed', () => {
    const m = setupV2Model({ ...setupInput(), unread: ['limits', 'models'] })
    expect(section(m, 'limits').tag).toBe('WAITING')
    expect(section(m, 'models').tag).toBe('WAITING')
    expect(m.firstView.missing).toEqual(expect.arrayContaining(['limits', 'models']))
  })

  it('a ready hub with an unread Models read is not ready', () => {
    const m = setupV2Model({ ...readyInput(), unread: ['models'] })
    expect(m.status.ready).toBe(false)
    expect(m.firstView.missing).toEqual(['models'])
  })
})

describe('repoRows loose search (docketship#5466)', () => {
  const all = ['acme/docket-ship', 'acme/auth-login', 'acme/vitest-result-cache', 'example-owner/picker']

  it('matches across case and punctuation', () => {
    expect(repoRows(all, { q: 'docket ship', owner: 'all', limit: 8 })).toEqual(['acme/docket-ship'])
    expect(repoRows(all, { q: 'AUTH-LOGIN', owner: 'all', limit: 8 })).toEqual(['acme/auth-login'])
    expect(repoRows(all, { q: 'authlogin', owner: 'all', limit: 8 })).toEqual(['acme/auth-login'])
  })

  it('tolerates a one-letter typo', () => {
    expect(repoRows(all, { q: 'pikcer', owner: 'all', limit: 8 })).toEqual(['example-owner/picker'])
    expect(repoRows(all, { q: 'vitset', owner: 'all', limit: 8 })).toEqual(['acme/vitest-result-cache'])
  })

  it('still narrows by owner and matches nothing for an unrelated query', () => {
    expect(repoRows(all, { q: 'picker', owner: 'acme', limit: 8 })).toEqual([])
    expect(repoRows(all, { q: 'pineapple', owner: 'all', limit: 8 })).toEqual([])
  })
})
