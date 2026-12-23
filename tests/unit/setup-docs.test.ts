// @vitest-environment jsdom
// docketship#5216: README.md, docs/getting-started.md and docs/tutorial.md walk the eight sections `/v2/setup` renders (reqts/v2-setup.md), by the names the page shows.
import { cleanup, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SetupV2, type SetupV2Props } from '../../src/page/v2/setup-v2.js'
import { hubView, PROVIDERS, stepsData, TABLE } from '../fixtures/v2-setup.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)

const root = join(import.meta.dirname, '..', '..')
const DOCS = ['README.md', 'docs/getting-started.md', 'docs/tutorial.md'] as const

/** The step titles `/v2/setup` renders, in page order: each step is a `role="group"` whose label is its title. */
async function renderedSections(hubOnly: boolean): Promise<string[]> {
  const hub = {
    setup: vi.fn(async () => hubView()),
    limits: vi.fn(async () => ({
      limits: {},
      forMachine: 'Studio',
      effective: { machineMaxThreads: 4, totalMaxThreads: null, machineAutostartsPerHour: 20, totalAutostartsPerHour: null, autostartPausedAt: null, reserveSlots: 2 },
      usage: { running: 0, autostartsLastHour: 0 },
      peer: { url: null, state: 'none' as const },
      problems: [],
      file: 'x',
    })),
    storyBudget: vi.fn(async () => ({ limits: { launches: 8, turns: 50, hours: 72 }, defaults: { launches: 8, turns: 50, hours: 72 }, overridden: false, problems: [] })),
    modelSelect: vi.fn(async () => ({ threshold: 70, overridden: false, table: TABLE, providers: PROVIDERS })),
    saveLimits: vi.fn(),
    saveStoryBudget: vi.fn(),
    resetStoryBudget: vi.fn(),
    serverStop: vi.fn(),
    saveServerStop: vi.fn(),
    statusReview: vi.fn(),
    saveStatusReview: vi.fn(),
    saveModelSelect: vi.fn(),
    setupPair: vi.fn(),
    revokeMachine: vi.fn(),
  }
  const steps = {
    load: vi.fn(async () => stepsData()),
    applyRepos: vi.fn(),
    applyRepoSetup: vi.fn(),
    declineApp: vi.fn(),
    untrack: vi.fn(),
    signIn: vi.fn(),
    openFirstView: vi.fn(),
  }
  const props: SetupV2Props = { hub: hub as unknown as SetupV2Props['hub'], steps: steps as unknown as SetupV2Props['steps'], navigate: vi.fn(), copy: vi.fn(), hubUrl: 'https://hub.example.test:8977', storage: memoryStorage(), ...(hubOnly ? { hubOnly: true } : {}) }
  render(createElement(SetupV2, props))
  await screen.findByRole('group', { name: 'Who' })
  const titles = screen.getAllByRole('group').filter((el) => el.hasAttribute('data-step')).map((el) => el.getAttribute('aria-label') ?? '')
  cleanup()
  return titles
}

const read = (file: string): string => readFileSync(join(root, file), 'utf8')

describe('the setup walk in README.md, docs/getting-started.md and docs/tutorial.md (docketship#5216)', () => {
  it('/v2/setup renders the eight sections of reqts/v2-setup.md in this order', async () => {
    expect(await renderedSections(false)).toEqual(['Who', 'This machine', 'Limits', 'Models', 'Repos', 'Repo setup', 'Events', 'First view'])
  })

  it.each(DOCS)('%s names all eight section names, in page order, in one "eight sections" sentence', async (file) => {
    const titles = await renderedSections(false)
    const sentence = read(file).split('\n').find((line) => /\beight sections\b/.test(line))
    expect(sentence, `a line in ${file} with "eight sections"`).toBeDefined()
    let from = 0
    for (const title of titles) {
      const at = (sentence as string).indexOf(`**${title}**`, from)
      expect(at, `**${title}** after offset ${from} in the "eight sections" line of ${file}`).toBeGreaterThanOrEqual(0)
      from = at + title.length
    }
  })

  it.each(DOCS)('%s names a section as "the <Name> section" only when /v2/setup renders that name', async (file) => {
    const rendered = new Set([...(await renderedSections(false)), ...(await renderedSections(true))])
    const named = [...read(file).matchAll(/the \*\*([^*]+)\*\* section/g)].map((m) => m[1] as string)
    expect(named.length).toBeGreaterThan(0)
    expect(named.filter((name) => !rendered.has(name))).toEqual([])
  })

  it.each(DOCS)('%s names no control the v1 setup page had and /v2/setup does not', (file) => {
    expect(read(file)).not.toMatch(/\b(Add a machine|First run card)\b|\bpress(?:ing)? Go\b|\bthe Go (?:button|card)\b/)
  })
})
