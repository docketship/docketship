// @vitest-environment jsdom
// reqts/v2-setup.md: /v2/setup draws the eight setup sections in the v2 look and wires each button to the hub's existing setup calls.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HubSetupView } from '../../src/page/hub-setup-types.js'
import type { SetupData } from '../../src/page/setup-types.js'
import { SetupV2, type SetupV2Props } from '../../src/page/v2/setup-v2.js'
import type { SetupV2Sample } from '../../src/page/v2/setup-v2-model.js'
import { hubView, PROVIDERS, repoNames, stepsData, TABLE } from '../fixtures/v2-setup.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)

interface Opts {
  hub?: HubSetupView
  steps?: SetupData
  saved?: boolean
  overridden?: boolean
  hubOnly?: boolean
  sample?: SetupV2Sample
}

function apis(o: Opts = {}) {
  const hub = {
    setup: vi.fn(async () => o.hub ?? hubView()),
    limits: vi.fn(async () => ({
      limits: o.saved === true ? { machine: { maxThreads: 4, autostartsPerHour: 20 } } : {},
      forMachine: 'Studio',
      effective: { machineMaxThreads: 4, totalMaxThreads: null, machineAutostartsPerHour: 20, totalAutostartsPerHour: null, autostartPausedAt: null, reserveSlots: 2 },
      usage: { running: 0, autostartsLastHour: 0 },
      peer: { url: null, state: 'none' as const },
      problems: [],
      file: 'x',
    })),
    storyBudget: vi.fn(async () => ({ limits: { launches: 8, turns: 50, hours: 72 }, defaults: { launches: 8, turns: 50, hours: 72 }, overridden: false, problems: [] })),
    modelSelect: vi.fn(async () => ({ threshold: 70, overridden: o.overridden === true, table: TABLE, providers: PROVIDERS })),
    saveLimits: vi.fn(async () => undefined as never),
    saveStoryBudget: vi.fn(async () => undefined as never),
    resetStoryBudget: vi.fn(async () => undefined),
    saveModelSelect: vi.fn(async () => ({ warnings: [] })),
    setupPair: vi.fn(async (hubUrl: string) => ({ code: 'dsp1.abc', expiresAt: '2026-12-02T15:05:00', command: `npx docketship join dsp1.abc (${hubUrl})` })),
    revokeMachine: vi.fn(async () => undefined),
    setupGo: vi.fn(async () => undefined),
  }
  const steps = {
    load: vi.fn(async () => o.steps ?? stepsData()),
    applyRepos: vi.fn(async () => undefined),
    applyRepoSetup: vi.fn(async () => ({ results: [{ repo: 'example-owner/vitest-result-cache', ok: true, labelCreated: true, epicUrl: 'https://github.com/example-owner/vitest-result-cache/issues/1' }] })),
    declineApp: vi.fn(async () => undefined),
    untrack: vi.fn(async () => undefined),
    signIn: vi.fn(async () => ({ verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234' })),
    openFirstView: vi.fn(async () => ({ view: 'needs-me' as const, url: '/needs' })),
  }
  const navigate = vi.fn()
  const copy = vi.fn()
  return { hub, steps, navigate, copy }
}

async function mount(o: Opts = {}) {
  const a = apis(o)
  const props: SetupV2Props = { hub: a.hub as unknown as SetupV2Props['hub'], steps: a.steps, navigate: a.navigate, copy: a.copy, hubUrl: 'https://hub.example.test:8977', storage: memoryStorage(), ...(o.hubOnly === undefined ? {} : { hubOnly: o.hubOnly }), ...(o.sample === undefined ? {} : { sample: o.sample }) }
  render(<SetupV2 {...props} />)
  await screen.findByRole('group', { name: 'Who' })
  return a
}

const step = (name: string): HTMLElement => screen.getByRole('group', { name })
const READY_STEPS = stepsData({ repos: { status: 'done', summary: '2 repos tracked.' }, 'repo-setup': { status: 'done', summary: 'Epic label in place on both repos.' }, events: { status: 'done', summary: 'Events reach the hub for every tracked repo.' } })

describe('/v2/setup shell (reqts/v2-setup.md)', () => {
  it('draws the header, the status line and the eight steps with their tags', async () => {
    await mount()
    expect(screen.getByText('FIRST-RUN SETUP')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('SETTING UP2 of 8 steps done · 5 to do · 0 blocked · 1 waiting')
    const tags = screen.getAllByTestId('v2-setup-tag').map((t) => t.textContent)
    expect(tags).toEqual(['DONE', 'DONE', 'TO DO', 'TO DO', 'TO DO', 'TO DO', 'TO DO', 'WAITING'])
    expect(screen.getByTestId('v2-setup-count').textContent).toBe('2 / 8 DONE')
    expect(screen.getAllByTestId('v2-setup-bar-seg')).toHaveLength(8)
    expect(screen.getByRole('group', { name: 'Theme' })).toBeTruthy()
  })

  it('reads READY with 7 steps done', async () => {
    await mount({ saved: true, overridden: true, steps: READY_STEPS })
    expect(screen.getByRole('status').textContent).toBe('READY7 of 8 steps done · open Needs me to start')
  })
})

describe('/v2/setup read failure and liveness', () => {
  const props = (a: ReturnType<typeof apis>): SetupV2Props => ({ hub: a.hub as unknown as SetupV2Props['hub'], steps: a.steps, navigate: a.navigate, copy: a.copy, hubUrl: 'https://hub.example.test:8977', storage: memoryStorage() })

  it('offers Retry setup read and a Home link when the first read fails, and Retry reads again', async () => {
    const a = apis()
    a.hub.setup.mockRejectedValueOnce(new Error('hub offline'))
    render(<SetupV2 {...props(a)} />)
    const retry = await screen.findByRole('button', { name: 'Retry setup read' })
    expect(screen.getAllByText('hub offline').length).toBeGreaterThan(0)
    expect(screen.getAllByRole('link', { name: 'Home' }).map((l) => l.getAttribute('href'))).toEqual(['/', '/'])
    fireEvent.click(retry)
    expect(await screen.findByRole('group', { name: 'Who' })).toBeTruthy()
    expect(a.hub.setup).toHaveBeenCalledTimes(2)
  })

  it('says the hub has not answered after 20 s and keeps the same Retry', async () => {
    vi.useFakeTimers()
    try {
      const a = apis()
      a.hub.setup.mockImplementationOnce(() => new Promise<never>(() => undefined))
      render(<SetupV2 {...props(a)} />)
      expect(screen.queryByText('The hub has not answered the setup read in 20 s.')).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(screen.getByText('The hub has not answered the setup read in 20 s.')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Retry setup read' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(screen.getByRole('group', { name: 'Who' })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('section 1, Who', () => {
  it('signed in: names the login and Re-check reads the hub again', async () => {
    const a = await mount()
    const who = step('Who')
    expect(who.textContent).toContain('Signed in to GitHub as example-owner')
    expect(who.textContent).not.toContain('owner of')
    fireEvent.click(within(who).getByRole('button', { name: 'Re-check' }))
    await waitFor(() => expect(a.hub.setup).toHaveBeenCalledTimes(2))
    expect(a.steps.load).toHaveBeenCalledTimes(2)
  })

  it('shows sample repo and scope figures only when fixture data gives them, labeled (sample)', async () => {
    await mount({ sample: { who: { repos: 180, orgs: 11, scopes: ['repo', 'read:org', 'workflow', 'gist'] } } })
    const who = step('Who')
    expect(who.textContent).toContain('owner of 180 repos and member of 11 organizations (sample)')
    expect(who.textContent).toContain('repo · read:org · workflow · gist (sample)')
  })

  it('not signed in: names the hub machine and copies gh auth login', async () => {
    const a = await mount({ hub: hubView({ github: { ok: false, login: null, problem: 'x' } }), steps: stepsData({ who: { status: 'gap', gap: { kind: 'not-signed-in' } } }) })
    const who = step('Who')
    expect(who.textContent).toContain('GitHub is not signed in on STUDIO, the machine that runs the hub.')
    fireEvent.click(within(who).getByRole('button', { name: 'Copy' }))
    expect(a.copy).toHaveBeenCalledWith('gh auth login')
  })

  it('missing a scope: BLOCKED with gh auth refresh -s workflow', async () => {
    const a = await mount({ steps: stepsData({ who: { status: 'gap', gap: { kind: 'missing-scope', scope: 'workflow' } } }) })
    const who = step('Who')
    expect(within(who).getByTestId('v2-setup-tag').textContent).toBe('BLOCKED')
    expect(who.textContent).toContain('the token lacks the workflow scope')
    fireEvent.click(within(who).getByRole('button', { name: 'Copy' }))
    expect(a.copy).toHaveBeenCalledWith('gh auth refresh -s workflow')
  })
})

describe('section 2, This machine', () => {
  it('lists the hub machine first with Revoke, and Issue a code pairs another machine', async () => {
    const a = await mount({ hub: hubView({ machines: [{ id: 'j', label: 'Laptop', connected: true }, { id: 'm', label: 'Studio', connected: true }] }) })
    const sec = step('This machine')
    const rows = within(sec).getAllByTestId('v2-setup-machine')
    expect(rows.map((r) => r.textContent?.slice(0, 6))).toEqual(['STUDIO', 'LAPTOP'])
    expect(rows[0]!.textContent).toContain('THIS MACHINE · HUB')
    fireEvent.click(within(rows[1]!).getByRole('button', { name: 'Revoke' }))
    expect(a.hub.revokeMachine).not.toHaveBeenCalled()
    fireEvent.click(within(rows[1]!).getByRole('button', { name: 'Confirm revoke' }))
    await waitFor(() => expect(a.hub.revokeMachine).toHaveBeenCalledWith('j'))
    fireEvent.click(within(sec).getByRole('button', { name: 'Add another machine' }))
    const field = within(sec).getByRole('textbox', { name: 'Hub address the other machine opens' }) as HTMLInputElement
    expect(field.value).toBe('https://hub.example.test:8977')
    fireEvent.click(within(sec).getByRole('button', { name: 'Issue a code' }))
    await waitFor(() => expect(a.hub.setupPair).toHaveBeenCalledWith('https://hub.example.test:8977'))
    expect(await within(sec).findByText(/npx docketship join dsp1\.abc/)).toBeTruthy()
    expect(sec.textContent).toContain('EXPIRES AT 15:05')
  })

  it('with no agent asks for npx docketship setup', async () => {
    const a = await mount({ hub: hubView({ machines: [] }) })
    const sec = step('This machine')
    expect(sec.textContent).toContain('no agent has reported yet')
    fireEvent.click(within(sec).getByRole('button', { name: 'Copy' }))
    expect(a.copy).toHaveBeenCalledWith('npx docketship setup')
  })

  it('hub-only (state D): the hub row reads HUB ONLY · NO AGENT and pairing comes first', async () => {
    const a = await mount({ hub: hubView({ machines: [] }), hubOnly: true })
    const sec = step('Machines')
    expect(sec.textContent).toContain('HUB ONLY · NO AGENT')
    expect(sec.textContent).toContain('RUNS ON EACH T3 MACHINE')
    fireEvent.click(within(sec).getByRole('button', { name: 'Issue a code' }))
    await waitFor(() => expect(a.hub.setupPair).toHaveBeenCalledWith('https://hub.example.test:8977'))
    expect(await within(sec).findByRole('button', { name: 'New code' })).toBeTruthy()
  })

  // docketship#5197: a hub installed with `setup --hub-only` reports `hubOnly: true` in its setup-page view, and the page draws state D from it with no prop.
  it('hub-only from the hub view: state D renders when the hub reports hubOnly true', async () => {
    await mount({ hub: hubView({ machines: [], hubOnly: true }) })
    const sec = step('Machines')
    expect(sec.textContent).toContain('HUB ONLY · NO AGENT')
    expect(within(sec).getByRole('button', { name: 'Issue a code' })).toBeTruthy()
  })
})

describe('section 3, Limits', () => {
  it('opens on the preset the values match and saves a picked preset', async () => {
    const a = await mount()
    const sec = step('Limits')
    expect(within(sec).getByRole('radio', { name: /Standard/ }).getAttribute('aria-checked')).toBe('true')
    expect(sec.textContent).toContain('EACH STORY MAY USE 8 LAUNCHES, 50 TURNS AND 72 HOURS, THEN PARKS FOR A DECISION')
    fireEvent.click(within(sec).getByRole('radio', { name: /Light/ }))
    await waitFor(() => expect(a.hub.saveLimits).toHaveBeenCalledWith({ machine: { maxThreads: 2, autostartsPerHour: 10 } }))
    expect(a.hub.saveStoryBudget).toHaveBeenCalledWith({ launches: 4, turns: 25, hours: 24 })
  })

  it('Advanced limits shows five fields; a changed number reads Custom with CHANGED and Reset', async () => {
    await mount()
    const sec = step('Limits')
    fireEvent.click(within(sec).getByRole('button', { name: 'Advanced limits' }))
    const threads = within(sec).getByLabelText('Stories at once on Studio') as HTMLInputElement
    expect(within(sec).getAllByRole('spinbutton')).toHaveLength(5)
    fireEvent.change(threads, { target: { value: '6' } })
    expect(sec.textContent).toContain('Custom: 6 at once, 20 starts an hour.')
    expect(sec.textContent).toContain('DEFAULT 4 · CHANGED')
    const reset = within(sec).getAllByRole('button', { name: 'Reset' })
    expect(reset.map((b) => (b as HTMLButtonElement).disabled)).toEqual([false, true, true, true, true])
  })
})

describe('section 4, Models', () => {
  it('gives each cell a model menu of its lane provider\'s models and an effort menu, and saves a pick', async () => {
    const a = await mount()
    const sec = step('Models')
    const model = within(sec).getByRole('combobox', { name: 'menial, Claude lane model' }) as HTMLSelectElement
    expect([...model.options].map((o) => o.value)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'])
    expect(model.value).toBe('claude-sonnet-5-5')
    const or = within(sec).getByRole('combobox', { name: 'menial, OpenRouter lane model' }) as HTMLSelectElement
    expect([...or.options].map((o) => o.value)).toEqual(['deepseek-v4-flash-latest', 'glm-flash-latest', 'gpt-x · codex'])
    const effort = within(sec).getByRole('combobox', { name: 'deep, OpenRouter lane effort' }) as HTMLSelectElement
    expect([...effort.options].map((o) => o.value)).toEqual(['medium', 'high'])
    expect(within(sec).getAllByRole('combobox')).toHaveLength(16)
    expect(sec.textContent).toContain('REPLACED')
    fireEvent.change(model, { target: { value: 'claude-haiku-5-5' } })
    await waitFor(() => expect(a.hub.saveModelSelect).toHaveBeenCalledTimes(1))
    const saved = (a.hub.saveModelSelect.mock.calls[0] as unknown as [{ threshold: number; table: typeof TABLE }])[0]
    expect(saved.threshold).toBe(70)
    expect(saved.table.menial.claude).toEqual({ instanceId: 'claudeAgent', model: 'claude-haiku-5-5', options: [{ id: 'effort', value: 'low' }] })
  })

  it('with no provider shows the BLOCKED line and Re-check', async () => {
    await mount({ hub: hubView({ models: { table: TABLE, changed: [], providers: 0 } }) })
    const sec = step('Models')
    expect(within(sec).getByTestId('v2-setup-tag').textContent).toBe('BLOCKED')
    expect(sec.textContent).toContain('T3 on Studio reports no signed-in provider')
    expect(within(sec).getByRole('button', { name: 'Re-check' })).toBeTruthy()
  })
})

describe('section 5, Repos', () => {
  it('shows 8 of 300 repos; a search narrows by name, an owner chip filters, and a chosen chip removes', async () => {
    const a = await mount({ hub: hubView({ repos: repoNames(300).map((repo) => ({ repo, watching: false, inRegistry: false })) }) })
    const sec = step('Repos')
    expect(within(sec).getAllByTestId('v2-setup-repo')).toHaveLength(8)
    expect(sec.textContent).toContain('8 OF 300 SHOWN')
    // The repos step's candidate starts chosen.
    expect(within(sec).getByRole('button', { name: 'Remove example-owner/vitest-result-cache' })).toBeTruthy()
    fireEvent.change(within(sec).getByRole('searchbox', { name: 'Search repos' }), { target: { value: 'beckwith' } })
    expect(within(sec).getAllByTestId('v2-setup-repo').map((r) => r.textContent)).toEqual(['example-owner/beckwithbarrow'])
    fireEvent.click(within(sec).getByRole('checkbox', { name: 'example-owner/beckwithbarrow' }))
    fireEvent.change(within(sec).getByRole('searchbox', { name: 'Search repos' }), { target: { value: '' } })
    fireEvent.click(within(within(sec).getByRole('group', { name: 'Owner' })).getByRole('button', { name: 'acme-org' }))
    const acme = within(sec).getAllByTestId('v2-setup-repo').map((r) => r.textContent ?? '')
    expect(acme.length).toBeGreaterThan(0)
    expect(acme.every((r) => r.startsWith('acme-org/'))).toBe(true)
    fireEvent.click(within(sec).getByRole('button', { name: 'Remove example-owner/vitest-result-cache' }))
    expect(within(sec).queryByRole('button', { name: 'Remove example-owner/vitest-result-cache' })).toBeNull()
    fireEvent.click(within(sec).getByRole('button', { name: 'Track 1 repo' }))
    await waitFor(() => expect(a.steps.applyRepos).toHaveBeenCalledWith(['example-owner/beckwithbarrow']))
  })

  it('Track tracks the repos on the machine, then tells the hub with setup-page:go so autostart:repos and setup:completed-at are written (docketship#5278)', async () => {
    const order: string[] = []
    const a = apis()
    a.steps.applyRepos.mockImplementation(async () => { order.push('applyRepos') })
    a.hub.setupGo.mockImplementation(async () => { order.push('setupGo') })
    render(<SetupV2 hub={a.hub as unknown as SetupV2Props['hub']} steps={a.steps} navigate={a.navigate} copy={a.copy} hubUrl="https://hub.example.test:8977" storage={memoryStorage()} />)
    await screen.findByRole('group', { name: 'Who' })
    const sec = step('Repos')
    fireEvent.click(within(sec).getByRole('button', { name: 'Track 1 repo' }))
    await waitFor(() => expect(a.hub.setupGo).toHaveBeenCalledWith(['example-owner/vitest-result-cache']))
    expect(order).toEqual(['applyRepos', 'setupGo'])
  })

  it('Track shows the hub\'s answer and does not reload as done when setup-page:go fails', async () => {
    const a = apis()
    a.hub.setupGo.mockRejectedValue(new Error('neither the registry nor your GitHub repos list acme/x'))
    render(<SetupV2 hub={a.hub as unknown as SetupV2Props['hub']} steps={a.steps} navigate={a.navigate} copy={a.copy} hubUrl="https://hub.example.test:8977" storage={memoryStorage()} />)
    await screen.findByRole('group', { name: 'Who' })
    fireEvent.click(within(step('Repos')).getByRole('button', { name: 'Track 1 repo' }))
    await waitFor(() => expect(within(step('Repos')).getByText(/neither the registry nor your GitHub repos list/)).toBeTruthy())
  })

  it('keeps Track off when none is chosen, and Show 25 more adds rows', async () => {
    await mount({ steps: stepsData({ repos: { status: 'gap', gap: { candidates: [] } } }) })
    const sec = step('Repos')
    expect((within(sec).getByRole('button', { name: 'Track 0 repos' }) as HTMLButtonElement).disabled).toBe(true)
    expect(sec.textContent).toContain('None yet. Search below and check a repo.')
    fireEvent.click(within(sec).getByRole('button', { name: 'Show 25 more' }))
    expect(within(sec).getAllByTestId('v2-setup-repo')).toHaveLength(33)
  })
})

describe('section 6, Repo setup', () => {
  it('Apply sends the label and the first epic each row asks for', async () => {
    const a = await mount()
    const sec = step('Repo setup')
    expect(sec.textContent).toContain('epic label in place')
    const fields = within(sec).getAllByRole('textbox', { name: 'Done-when for the first epic' })
    fireEvent.change(fields[0]!, { target: { value: 'A second run with no changed inputs skips every test file' } })
    expect(sec.textContent).toContain('CREATES 1 LABEL AND 1 EPIC ON VITEST-RESULT-CACHE · THE FIRST EPIC IS OPTIONAL')
    fireEvent.click(within(sec).getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(a.steps.applyRepoSetup).toHaveBeenCalledWith([{ repo: 'example-owner/vitest-result-cache', label: true, epic: { doneWhen: 'A second run with no changed inputs skips every test file' } }]))
    expect(await within(sec).findByRole('link', { name: 'vitest-result-cache#1' })).toBeTruthy()
  })
})

describe('disabled setup buttons say why', () => {
  it('Apply names what to pick while no change is planned, and drops the hint once a first epic is described', async () => {
    await mount()
    const sec = step('Repo setup')
    expect(within(sec).queryByText('Pick at least one change above to apply.')).toBeNull()
    fireEvent.click(within(sec).getByRole('checkbox', { name: 'Create epic label' }))
    expect((within(sec).getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(sec).getByText('Pick at least one change above to apply.')).toBeTruthy()
    fireEvent.change(within(sec).getAllByRole('textbox', { name: 'Done-when for the first epic' })[0]!, { target: { value: 'A second run skips every test file' } })
    expect(within(sec).queryByText('Pick at least one change above to apply.')).toBeNull()
  })

  it('Poll the tracked repos points to the Repos step when no repo is tracked', async () => {
    await mount({ steps: stepsData({ events: { status: 'gap', gap: { repos: [] } } }) })
    const sec = step('Events')
    expect((within(sec).getByRole('button', { name: /^Poll the/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(sec).getByText('Track a repo in the Repos step first.')).toBeTruthy()
  })
})

describe('section 7, Events', () => {
  it('no App: Poll the tracked repos records each as keep-polling', async () => {
    const a = await mount()
    const sec = step('Events')
    expect(sec.textContent).toContain('GitHub App')
    fireEvent.click(within(sec).getByRole('button', { name: 'Poll the 2 tracked repos' }))
    await waitFor(() => expect(a.steps.declineApp).toHaveBeenCalledTimes(2))
    expect(a.steps.declineApp).toHaveBeenCalledWith('docketship/docketship')
  })

  // docketship#5156: a hub with no App polls through the gh login, and the Polling card says so.
  it('the Polling card reads NO APP and names the gh login once the hub reports no App', async () => {
    await mount({ hub: hubView({ githubApp: false }) })
    const card = within(step('Events')).getByTestId('v2-setup-polling-card')
    expect(card.textContent).toMatch(/^PollingNO APP/)
    expect(card.textContent).toContain('through the gh login on the hub machine (example-owner)')
    expect(card.textContent).not.toContain('installation token')
  })

  it('the Polling card names gh auth login when the hub\'s gh login is signed out', async () => {
    await mount({ hub: hubView({ githubApp: false, github: { ok: false, login: null, problem: 'gh is not signed in on the hub machine; run gh auth login there' } }) })
    const card = within(step('Events')).getByTestId('v2-setup-polling-card')
    expect(card.textContent).toContain('NO APP')
    expect(within(card).getByRole('alert').textContent).toBe('gh is not signed in on the hub machine; run gh auth login there')
  })

  it('the Polling card names the App\'s installation token when the hub has an App', async () => {
    await mount({ hub: hubView({ githubApp: true }) })
    const card = within(step('Events')).getByTestId('v2-setup-polling-card')
    expect(card.textContent).toMatch(/^PollingNO RELAY/)
    expect(card.textContent).toContain('installation token')
    expect(card.textContent).not.toContain('NO APP')
  })

  it('App path: an installed repo shows events live, and Keep polling records the other', async () => {
    const a = await mount({ steps: stepsData({ events: { status: 'gap', gap: { repos: [{ repo: 'example-owner/vitest-result-cache', tier: 1 }, { repo: 'docketship/docketship', tier: 3, reason: 'the docketship org has no install' }] } } }) })
    const sec = step('Events')
    expect(sec.textContent).toContain('App installed · events live')
    expect(within(sec).getByTestId('v2-setup-events-count').textContent).toBe('1 OF 2')
    expect(sec.textContent).toContain('Relay up; it carries events for 1 repo.')
    fireEvent.click(within(sec).getByRole('button', { name: 'Keep polling' }))
    await waitFor(() => expect(a.steps.declineApp).toHaveBeenCalledWith('docketship/docketship'))
  })

  it('App path with no repo on the relay yet: Sign in starts the relay sign-in and shows its code', async () => {
    const a = await mount()
    const sec = step('Events')
    fireEvent.click(within(sec).getByRole('button', { name: 'Register the App' }))
    expect(within(sec).getAllByRole('button', { name: 'Keep polling' })).toHaveLength(2)
    fireEvent.click(within(sec).getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(a.steps.signIn).toHaveBeenCalledTimes(1))
    expect(await within(sec).findByText('ABCD-1234')).toBeTruthy()
  })
})

describe('section 8, First view', () => {
  it('Open Needs me is off until steps 1 to 7 are done', async () => {
    await mount()
    const sec = step('First view')
    expect((within(sec).getByRole('button', { name: 'Open Needs me →' }) as HTMLButtonElement).disabled).toBe(true)
    expect(sec.textContent).toContain('Opens once')
  })

  it('at 7 done, Open Needs me makes Needs me the first view and opens it', async () => {
    const a = await mount({ saved: true, overridden: true, steps: READY_STEPS })
    const sec = step('First view')
    expect(within(sec).getByTestId('v2-setup-tag').textContent).toBe('YOUR MOVE')
    const open = within(sec).getByRole('button', { name: 'Open Needs me →' }) as HTMLButtonElement
    expect(open.disabled).toBe(false)
    fireEvent.click(open)
    await waitFor(() => expect(a.steps.openFirstView).toHaveBeenCalledTimes(1))
    expect(a.navigate).toHaveBeenCalledWith('/needs')
  })
})


// docketship#5464: the dead ends, unbounded polls and the whole-page crash on one failing read.
const ROOT = (a: ReturnType<typeof apis>, over: Partial<SetupV2Props> = {}): SetupV2Props => ({ hub: a.hub as unknown as SetupV2Props['hub'], steps: a.steps, navigate: a.navigate, copy: a.copy, hubUrl: 'https://hub.example.test:8977', storage: memoryStorage(), ...over })
const settleTimers = async (ms: number): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
const EVENTS_REPOS = [{ repo: 'example-owner/vitest-result-cache', tier: 3 as const, reason: 'no install' }, { repo: 'docketship/docketship', tier: 3 as const, reason: 'the docketship org has no install' }]
const eventsSteps = (repos: Array<{ repo: string; tier: 1 | 3; reason?: string }> = EVENTS_REPOS, rest: Parameters<typeof stepsData>[1] = {}): SetupData => stepsData({ events: { status: 'gap', gap: { repos } } }, rest)

describe('section 3, Limits keeps its place while it saves (docketship#5464)', () => {
  it('a blur that saves reloads in place: Advanced limits stays open and the field keeps its focus; 0.5 hours passes validation', async () => {
    const a = await mount()
    const sec = step('Limits')
    fireEvent.click(within(sec).getByRole('button', { name: 'Advanced limits' }))
    const hours = within(sec).getByLabelText('Hours per story') as HTMLInputElement
    expect(hours.min).toBe('0.1')
    hours.focus()
    fireEvent.change(hours, { target: { value: '0.5' } })
    fireEvent.blur(hours)
    await waitFor(() => expect(a.hub.saveStoryBudget).toHaveBeenCalledWith({ launches: 8, turns: 50, hours: 0.5 }))
    await waitFor(() => expect(a.hub.limits).toHaveBeenCalledTimes(2))
    expect(within(sec).getByRole('button', { name: 'Hide advanced limits' })).toBeTruthy()
    expect(within(sec).getByLabelText('Hours per story')).toBe(hours)
    expect(document.activeElement).toBe(hours)
    expect(within(sec).queryByText(/Each limit is a whole number/)).toBeNull()
  })

  it('a blur on a field nobody changed saves nothing', async () => {
    const a = await mount()
    const sec = step('Limits')
    fireEvent.click(within(sec).getByRole('button', { name: 'Advanced limits' }))
    fireEvent.blur(within(sec).getByLabelText('Turns per story'))
    await act(async () => { await Promise.resolve() })
    expect(a.hub.saveLimits).not.toHaveBeenCalled()
    expect(a.hub.saveStoryBudget).not.toHaveBeenCalled()
    expect(a.hub.resetStoryBudget).not.toHaveBeenCalled()
  })

  it('an unlimited (null) starts-per-hour cap stays null when only another field changes', async () => {
    const a = apis()
    a.hub.limits.mockImplementation(async () => ({ limits: { machine: { maxThreads: 4 } } as never, forMachine: 'Studio', effective: { machineMaxThreads: 4, totalMaxThreads: null, machineAutostartsPerHour: null as unknown as number, totalAutostartsPerHour: null, autostartPausedAt: null, reserveSlots: 2 }, usage: { running: 0, autostartsLastHour: 0 }, peer: { url: null, state: 'none' as const }, problems: [], file: 'x' }))
    render(<SetupV2 {...ROOT(a)} />)
    await screen.findByRole('group', { name: 'Who' })
    const sec = step('Limits')
    fireEvent.click(within(sec).getByRole('button', { name: 'Advanced limits' }))
    const threads = within(sec).getByLabelText('Stories at once on Studio')
    fireEvent.change(threads, { target: { value: '6' } })
    fireEvent.blur(threads)
    await waitFor(() => expect(a.hub.saveLimits).toHaveBeenCalledWith({ machine: { maxThreads: 6 } }))
  })

  it('a failed second save reloads and says the machine limits saved and the story limits did not', async () => {
    const a = await mount()
    a.hub.saveStoryBudget.mockRejectedValueOnce(new Error('budget write failed'))
    const sec = step('Limits')
    fireEvent.click(within(sec).getByRole('radio', { name: /Light/ }))
    await waitFor(() => expect(within(sec).getByRole('alert').textContent).toBe('The machine limits saved. The story limits did not: budget write failed'))
    expect(a.hub.saveLimits).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(a.hub.limits).toHaveBeenCalledTimes(2))
  })

  it('a failed first save says nothing saved and still reloads', async () => {
    const a = await mount()
    a.hub.saveLimits.mockRejectedValueOnce(new Error('disk full'))
    const sec = step('Limits')
    fireEvent.click(within(sec).getByRole('radio', { name: /Light/ }))
    await waitFor(() => expect(within(sec).getByRole('alert').textContent).toBe('Nothing saved: disk full'))
    expect(a.hub.saveStoryBudget).not.toHaveBeenCalled()
    await waitFor(() => expect(a.hub.limits).toHaveBeenCalledTimes(2))
  })
})

describe('section 7, Events sign-in and install (docketship#5464)', () => {
  const openApp = async (): Promise<HTMLElement> => {
    const sec = step('Events')
    fireEvent.click(within(sec).getByRole('button', { name: 'Register the App' }))
    return sec
  }

  it('separates the relay sign-in from the repo install: the sign-in row reads UP once the sign-in ends while no repo has events live', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    try {
      const a = apis({ steps: eventsSteps() })
      render(<SetupV2 {...ROOT(a)} />)
      await settleTimers(0)
      const sec = await openApp()
      expect(within(sec).getByTestId('v2-setup-relay-state').textContent).toBe('TO DO')
      a.steps.load.mockImplementation(async () => eventsSteps(EVENTS_REPOS, { signIn: { pending: true, error: null } }))
      fireEvent.click(within(sec).getByRole('button', { name: 'Sign in' }))
      await settleTimers(0)
      expect(within(sec).getByText('ABCD-1234')).toBeTruthy()
      a.steps.load.mockImplementation(async () => eventsSteps(EVENTS_REPOS, { signIn: { pending: false, error: null } }))
      await settleTimers(4_000)
      expect(within(step('Events')).getByTestId('v2-setup-relay-state').textContent).toBe('UP')
      expect(within(step('Events')).getByTestId('v2-setup-events-count').textContent).toBe('0 OF 2')
      const calls = a.steps.load.mock.calls.length
      await settleTimers(60_000)
      expect(a.steps.load.mock.calls.length).toBe(calls)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops the device-code poll when the code expires and says so', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    try {
      const a = apis({ steps: eventsSteps() })
      render(<SetupV2 {...ROOT(a)} />)
      await settleTimers(0)
      const sec = await openApp()
      a.steps.load.mockImplementation(async () => eventsSteps(EVENTS_REPOS, { signIn: { pending: true, error: null } }))
      fireEvent.click(within(sec).getByRole('button', { name: 'Sign in' }))
      await settleTimers(0)
      await settleTimers(15 * 60_000 + 8_000)
      expect(within(step('Events')).getByText('The code expired. Press Sign in for a new one.')).toBeTruthy()
      const calls = a.steps.load.mock.calls.length
      await settleTimers(60_000)
      expect(a.steps.load.mock.calls.length).toBe(calls)
    } finally {
      vi.useRealTimers()
    }
  })

  it('the poll never remounts the Limits step: an open Advanced limits stays open while a code waits', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    try {
      const a = apis({ steps: eventsSteps() })
      render(<SetupV2 {...ROOT(a)} />)
      await settleTimers(0)
      fireEvent.click(within(step('Limits')).getByRole('button', { name: 'Advanced limits' }))
      const sec = await openApp()
      a.steps.load.mockImplementation(async () => eventsSteps(EVENTS_REPOS, { signIn: { pending: true, error: null } }))
      fireEvent.click(within(sec).getByRole('button', { name: 'Sign in' }))
      await settleTimers(20_000)
      expect(within(step('Limits')).getByRole('button', { name: 'Hide advanced limits' })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a failed sign-in ends the poll and shows the hub\'s error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    try {
      const a = apis({ steps: eventsSteps() })
      render(<SetupV2 {...ROOT(a)} />)
      await settleTimers(0)
      const sec = await openApp()
      a.steps.load.mockImplementation(async () => eventsSteps(EVENTS_REPOS, { signIn: { pending: false, error: 'the relay denied the code' } }))
      fireEvent.click(within(sec).getByRole('button', { name: 'Sign in' }))
      await settleTimers(0)
      await settleTimers(4_000)
      expect(within(step('Events')).getByText('the relay denied the code')).toBeTruthy()
      expect(within(step('Events')).getByTestId('v2-setup-relay-state').textContent).toBe('TO DO')
    } finally {
      vi.useRealTimers()
    }
  })

  it('links each repo without events to GitHub\'s install page for its owner', async () => {
    await mount({ steps: eventsSteps() })
    const sec = await openApp()
    expect(within(sec).getByRole('link', { name: 'Install the App for example-owner/vitest-result-cache' }).getAttribute('href')).toBe('https://github.com/settings/installations')
    expect(within(sec).getByRole('link', { name: 'Install the App for docketship/docketship' }).getAttribute('href')).toBe('https://github.com/organizations/docketship/settings/installations')
  })

  it('Switch to Polling keeps every repo without events on polling and leaves live repos alone', async () => {
    const a = await mount({ steps: eventsSteps([{ repo: 'example-owner/vitest-result-cache', tier: 1 }, { repo: 'docketship/docketship', tier: 3, reason: 'no install' }]) })
    const sec = step('Events')
    fireEvent.click(within(sec).getByRole('button', { name: 'Switch to Polling' }))
    await waitFor(() => expect(a.steps.declineApp).toHaveBeenCalledTimes(1))
    expect(a.steps.declineApp).toHaveBeenCalledWith('docketship/docketship')
  })

  it('Re-check, a return to the tab and a window focus each read the hub again', async () => {
    const a = await mount({ steps: eventsSteps([{ repo: 'example-owner/vitest-result-cache', tier: 1 }, { repo: 'docketship/docketship', tier: 3, reason: 'no install' }]) })
    const sec = step('Events')
    expect(a.hub.setup).toHaveBeenCalledTimes(1)
    fireEvent.click(within(sec).getByRole('button', { name: 'Re-check' }))
    await waitFor(() => expect(a.hub.setup).toHaveBeenCalledTimes(2))
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await waitFor(() => expect(a.hub.setup).toHaveBeenCalledTimes(3))
    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(a.hub.setup).toHaveBeenCalledTimes(4))
  })

  it('Poll the tracked repos records every repo it can and names the one that failed', async () => {
    const a = await mount()
    a.steps.declineApp.mockRejectedValueOnce(new Error('registry locked'))
    const sec = step('Events')
    fireEvent.click(within(sec).getByRole('button', { name: 'Poll the 2 tracked repos' }))
    await waitFor(() => expect(a.steps.declineApp).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(within(sec).getByRole('alert').textContent).toBe('example-owner/vitest-result-cache: registry locked'))
    await waitFor(() => expect(a.hub.setup).toHaveBeenCalledTimes(2))
  })
})

describe('section 2, This machine waits and confirms (docketship#5464)', () => {
  it('polls for the agent on a bound, stops once it connects, and Re-check reads at once', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    try {
      const a = apis({ hub: hubView({ machines: [] }) })
      render(<SetupV2 {...ROOT(a)} />)
      await settleTimers(0)
      expect(a.hub.setup).toHaveBeenCalledTimes(1)
      await settleTimers(5_000)
      expect(a.hub.setup).toHaveBeenCalledTimes(2)
      fireEvent.click(within(step('This machine')).getByRole('button', { name: 'Re-check' }))
      await settleTimers(0)
      expect(a.hub.setup).toHaveBeenCalledTimes(3)
      a.hub.setup.mockImplementation(async () => hubView())
      await settleTimers(5_000)
      expect(within(step('This machine')).getByTestId('v2-setup-tag').textContent).toBe('DONE')
      const calls = a.hub.setup.mock.calls.length
      await settleTimers(60_000)
      expect(a.hub.setup.mock.calls.length).toBe(calls)
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives up after 5 minutes with no agent and says so; Re-check starts the wait again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    try {
      const a = apis({ hub: hubView({ machines: [] }) })
      render(<SetupV2 {...ROOT(a)} />)
      await settleTimers(0)
      await settleTimers(5 * 60_000)
      expect(within(step('This machine')).getByText('Stopped checking after 5 minutes. Press Re-check to look again.')).toBeTruthy()
      const calls = a.hub.setup.mock.calls.length
      await settleTimers(60_000)
      expect(a.hub.setup.mock.calls.length).toBe(calls)
      fireEvent.click(within(step('This machine')).getByRole('button', { name: 'Re-check' }))
      await settleTimers(5_000)
      expect(a.hub.setup.mock.calls.length).toBeGreaterThan(calls + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('hub-only mode has a Hub address field and Issue a code sends what it holds', async () => {
    const a = await mount({ hub: hubView({ machines: [] }), hubOnly: true })
    const sec = step('Machines')
    const field = within(sec).getByRole('textbox', { name: 'Hub address the other machine opens' }) as HTMLInputElement
    expect(field.value).toBe('https://hub.example.test:8977')
    fireEvent.change(field, { target: { value: 'https://studio.tailnet.test:8977' } })
    fireEvent.click(within(sec).getByRole('button', { name: 'Issue a code' }))
    await waitFor(() => expect(a.hub.setupPair).toHaveBeenCalledWith('https://studio.tailnet.test:8977'))
  })

  it('Revoke asks first: Cancel keeps the machine and Confirm revoke calls the hub', async () => {
    const a = await mount({ hub: hubView({ machines: [{ id: 'j', label: 'Laptop', connected: true }, { id: 'm', label: 'Studio', connected: true }] }) })
    const row = within(step('This machine')).getAllByTestId('v2-setup-machine')[1]!
    fireEvent.click(within(row).getByRole('button', { name: 'Revoke' }))
    expect(row.textContent).toContain('Revoke Laptop? It stops starting stories until it pairs again.')
    fireEvent.click(within(row).getByRole('button', { name: 'Cancel' }))
    expect(within(row).getByRole('button', { name: 'Revoke' })).toBeTruthy()
    expect(a.hub.revokeMachine).not.toHaveBeenCalled()
    fireEvent.click(within(row).getByRole('button', { name: 'Revoke' }))
    fireEvent.click(within(row).getByRole('button', { name: 'Confirm revoke' }))
    await waitFor(() => expect(a.hub.revokeMachine).toHaveBeenCalledWith('j'))
  })

  it('Copy reads Copied ✓ on success', async () => {
    const a = await mount({ hub: hubView({ machines: [] }) })
    fireEvent.click(within(step('This machine')).getByRole('button', { name: 'Copy' }))
    expect(a.copy).toHaveBeenCalledWith('npx docketship setup')
    expect(await within(step('This machine')).findByText('Copied ✓')).toBeTruthy()
  })

  it('Copy shows the error when the clipboard refuses and a long pairing command expands to its full text', async () => {
    const a = await mount({ hub: hubView({ machines: [{ id: 'm', label: 'Studio', connected: true }] }) })
    const code = `dsp1.${'x'.repeat(40)}`
    const command = `npx docketship join ${code} (https://hub.example.test:8977)`
    a.hub.setupPair.mockResolvedValueOnce({ code, expiresAt: '2026-12-02T15:05:00', command })
    a.copy.mockImplementation(() => { throw new Error('clipboard blocked') })
    const sec = step('This machine')
    fireEvent.click(within(sec).getByRole('button', { name: 'Add another machine' }))
    fireEvent.click(within(sec).getByRole('button', { name: 'Issue a code' }))
    const summary = await within(sec).findByText('Show the full command')
    expect(summary.closest('details')?.textContent).toContain(command)
    fireEvent.click(within(sec).getByRole('button', { name: 'Copy' }))
    expect((await within(sec).findByRole('alert')).textContent).toBe('clipboard blocked')
  })
})

describe('the page survives one failing read (docketship#5464)', () => {
  it('modelSelect failing degrades only Models: an inline error and Retry, and the other steps stay usable', async () => {
    const a = apis()
    a.hub.modelSelect.mockRejectedValueOnce(new Error('T3 is down'))
    render(<SetupV2 {...ROOT(a)} />)
    await screen.findByRole('group', { name: 'Who' })
    const models = step('Models')
    expect(within(models).getByRole('alert').textContent).toBe('Could not read models: T3 is down')
    expect(within(models).getByTestId('v2-setup-tag').textContent).toBe('WAITING')
    expect(within(step('Limits')).getByRole('radio', { name: /Standard/ })).toBeTruthy()
    expect(within(step('Repos')).getByRole('button', { name: 'Track 1 repo' })).toBeTruthy()
    fireEvent.click(within(models).getByRole('button', { name: 'Retry models read' }))
    expect(await within(step('Models')).findByRole('combobox', { name: 'menial, Claude lane model' })).toBeTruthy()
  })

  it('steps.load failing degrades Repos, Repo setup and Events: each says so and offers Retry', async () => {
    const a = apis()
    a.steps.load.mockRejectedValueOnce(new Error('detection timed out'))
    render(<SetupV2 {...ROOT(a)} />)
    await screen.findByRole('group', { name: 'Who' })
    for (const name of ['Repos', 'Repo setup', 'Events']) {
      expect(within(step(name)).getByRole('alert').textContent).toBe('Could not read setup detection: detection timed out')
    }
    expect(within(step('Limits')).getByRole('radio', { name: /Standard/ })).toBeTruthy()
    expect(within(step('Models')).getByRole('combobox', { name: 'menial, Claude lane model' })).toBeTruthy()
    fireEvent.click(within(step('Repos')).getByRole('button', { name: 'Retry detection' }))
    expect(await within(step('Repos')).findByRole('button', { name: 'Track 1 repo' })).toBeTruthy()
    expect(within(step('Events')).queryByRole('alert')).toBeNull()
  })

  it('limits failing degrades Limits only', async () => {
    const a = apis()
    a.hub.limits.mockRejectedValueOnce(new Error('limits file locked'))
    render(<SetupV2 {...ROOT(a)} />)
    await screen.findByRole('group', { name: 'Who' })
    expect(within(step('Limits')).getByRole('alert').textContent).toBe('Could not read limits: limits file locked')
    expect(within(step('Models')).getByRole('combobox', { name: 'menial, Claude lane model' })).toBeTruthy()
    fireEvent.click(within(step('Limits')).getByRole('button', { name: 'Retry limits read' }))
    expect(await within(step('Limits')).findByRole('radio', { name: /Standard/ })).toBeTruthy()
  })
})

describe('Setup actions show busy feedback (docketship#5464)', () => {
  it('Track reads Tracking… and is off while the hub works', async () => {
    const a = await mount()
    let release: () => void = () => undefined
    a.steps.applyRepos.mockImplementation(() => new Promise<undefined>((resolve) => { release = () => resolve(undefined) }))
    const sec = step('Repos')
    fireEvent.click(within(sec).getByRole('button', { name: 'Track 1 repo' }))
    const busy = await within(sec).findByRole('button', { name: 'Tracking…' })
    expect((busy as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { release(); await Promise.resolve() })
    await waitFor(() => expect(a.hub.setupGo).toHaveBeenCalled())
  })

  it('Sign in reads Signing in… while the hub starts the sign-in', async () => {
    const a = await mount({ steps: eventsSteps() })
    let release: () => void = () => undefined
    a.steps.signIn.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ verificationUri: 'https://github.com/login/device', userCode: 'WXYZ-9876' }) }))
    const sec = step('Events')
    fireEvent.click(within(sec).getByRole('button', { name: 'Register the App' }))
    fireEvent.click(within(sec).getByRole('button', { name: 'Sign in' }))
    expect(await within(sec).findByRole('button', { name: 'Signing in…' })).toBeTruthy()
    await act(async () => { release(); await Promise.resolve() })
    expect(await within(sec).findByText('WXYZ-9876')).toBeTruthy()
  })

  it('Issue a code reads Issuing… while the hub makes the code', async () => {
    const a = await mount({ hub: hubView({ machines: [] }), hubOnly: true })
    let release: () => void = () => undefined
    a.hub.setupPair.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ code: 'dsp1.abc', expiresAt: '2026-12-02T15:05:00', command: 'npx docketship join dsp1.abc' }) }))
    const sec = step('Machines')
    fireEvent.click(within(sec).getByRole('button', { name: 'Issue a code' }))
    expect(await within(sec).findByRole('button', { name: 'Issuing…' })).toBeTruthy()
    await act(async () => { release(); await Promise.resolve() })
    expect(await within(sec).findByRole('button', { name: 'New code' })).toBeTruthy()
  })

  it('a model pick reads Saving… then Saved ✓', async () => {
    const a = await mount()
    let release: () => void = () => undefined
    a.hub.saveModelSelect.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ warnings: [] }) }))
    const sec = step('Models')
    fireEvent.change(within(sec).getByRole('combobox', { name: 'menial, Claude lane model' }), { target: { value: 'claude-haiku-5-5' } })
    expect(await within(sec).findByText('Saving…')).toBeTruthy()
    await act(async () => { release(); await Promise.resolve() })
    expect(await within(sec).findByText('Saved ✓')).toBeTruthy()
  })
})

describe('Repos and summaries read live data (docketship#5464)', () => {
  it('a candidate that arrives on a later read joins the chosen repos', async () => {
    const a = await mount({ steps: stepsData({ repos: { status: 'gap', gap: { candidates: [] } } }) })
    const sec = step('Repos')
    expect(sec.textContent).toContain('None yet. Search below and check a repo.')
    a.steps.load.mockImplementation(async () => stepsData())
    fireEvent.click(within(step('Who')).getByRole('button', { name: 'Re-check' }))
    expect(await within(step('Repos')).findByRole('button', { name: 'Remove example-owner/vitest-result-cache' })).toBeTruthy()
  })

  it('Models counts its cells and the replaced ones', async () => {
    await mount()
    expect(step('Models').textContent).toContain('8 CELLS SET ACROSS 4 TIERS · 1 REPLACED')
  })

  it('First view summarizes the live account, machines, models and tracked repos', async () => {
    await mount({ saved: true, overridden: true, steps: stepsData({ repos: { status: 'done', summary: '2 repos tracked.' }, 'repo-setup': { status: 'done', summary: 'Epic label in place on both repos.' }, events: { status: 'done', summary: 'Events reach the hub for every tracked repo.' } }, { tiers: { 'example-owner/vitest-result-cache': 1, 'docketship/docketship': 3 } }) })
    const text = step('First view').textContent ?? ''
    expect(text).toContain('example-owner, GitHub signed in')
    expect(text).toContain('4 tiers on claudeAgent and opencode, the OpenRouter lane opens at 70%')
    expect(text).toContain('2 repos')
    expect(text).not.toContain('all scopes in place')
  })
})

describe('page chrome (docketship#5464)', () => {
  it('the header links back to Home and Settings', async () => {
    await mount()
    const banner = within(screen.getByRole('banner'))
    expect(banner.getByRole('link', { name: 'Home' }).getAttribute('href')).toBe('/')
    expect(banner.getByRole('link', { name: 'Settings' }).getAttribute('href')).toBe('/settings')
  })

  it('the repo search shows a focus ring on its label (the input drops its own outline)', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/page/v2/setup-v2.css'), 'utf8')
    expect(css).toMatch(/\.v2s-search:focus-within\s*\{[^}]*outline:\s*2px solid/)
  })
})
