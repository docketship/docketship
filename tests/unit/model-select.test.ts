import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { laneFrom, parseSwapList } from '../../src/model-select/lane.js'
import { selectModel } from '../../src/model-select/select.js'
import { tableFor } from '../../src/model-select/table.js'
import { tierFromJev, tierFromTriage } from '../../src/model-select/tier.js'

// #891: stdout of the real `claude-swap list` 0.25.0 (emails and paths redacted), an active account whose live credential belongs to another account.
const REAL_LIST = readFileSync(new URL('../fixtures/claude-swap-list-real.txt', import.meta.url), 'utf8')

const LIST = `Accounts:
  1: a@x [Org] (active)
     ├ 5h:     12%   resets 21:19
     ├ 7d:     78%   resets Oct 24 07:59
     └ Fable:   8%
  2: b@y [Example-org Energy]
     ├ 5h:   0%
     └ 7d:   0%   resets Oct 22 16:00
`

describe('parseSwapList', () => {
  it('reads each account with both its 7d and 5h percents', () => {
    expect(parseSwapList(LIST)).toEqual([
      { name: 'a@x [Org] (active)', sevenDayPercent: 78, sessionPercent: 12 },
      { name: 'b@y [Example-org Energy]', sevenDayPercent: 0, sessionPercent: 0 },
    ])
  })
  // #873: claude-swap writes colour codes when FORCE_COLOR is set; `\b7d:` has no word boundary after `m`, so the 7d line was lost.
  it('reads the 7d percent from a list that carries ANSI colour codes', () => {
    const esc = '\u001b'
    const coloured = [
      `  1: a@x ${esc}[2m[Org]${esc}[0m ${esc}[1;36m(active)${esc}[0m`,
      `     ${esc}[2m├${esc}[0m ${esc}[90m5h:     12%   resets 21:19${esc}[0m`,
      `     ${esc}[2m└${esc}[0m ${esc}[90m7d:     78%   resets Oct 24 07:59${esc}[0m`,
    ].join('\n')
    expect(parseSwapList(coloured)).toEqual([{ name: 'a@x [Org] (active)', sevenDayPercent: 78, sessionPercent: 12 }])
  })
  // #873: an account in a sentinel state (token expired, re-login needed) prints a note and `last seen N% used`, with no 7d row.
  it('reads `last seen N% used` for an account whose block has no 7d row', () => {
    const sentinel = `Accounts:
  1: owner@example.com [owner@example.com's Organization] (active)
     token expired — refresh deferred this pass; retries automatically
     └ last seen 78% used · 12m ago
  2: b@y [Example-org Energy]
     ├ 5h:   0%
     └ 7d:   3%   resets Oct 22 16:00
`
    const accounts = parseSwapList(sentinel)
    expect(accounts[0]).toMatchObject({ sevenDayPercent: 78 })
    expect(laneFrom(accounts, 70)).toMatchObject({ lane: 'openrouter', percents: [78] })
    expect(accounts[1]).toMatchObject({ sevenDayPercent: 3 })
  })
  it('prefers the 7d row over a last-seen note in the same block', () => {
    const both = `  1: a@x [Org] (active)\n     ├ 7d:     40%\n     └ last seen 90% used · 1h ago\n`
    expect(parseSwapList(both)[0]).toMatchObject({ sevenDayPercent: 40 })
  })
  it('returns no accounts for text with no account line', () => {
    expect(parseSwapList('error: not logged in')).toEqual([])
  })
})

describe('laneFrom', () => {
  const acct = (p: number | null, active = false) => ({ name: active ? 'x (active)' : 'x', sevenDayPercent: p })
  it('picks openrouter for the sample list at 70: the active account is at 78', () => {
    expect(laneFrom(parseSwapList(LIST), 70)).toMatchObject({ lane: 'openrouter', percents: [78] })
  })
  it('picks claude when the active account is at 50 and another account is at 95', () => expect(laneFrom([acct(50, true), acct(95)], 70).lane).toBe('claude'))
  it('ignores a non-active account under the threshold', () => expect(laneFrom([acct(95, true), acct(0)], 70).lane).toBe('openrouter'))
  it('picks openrouter when the active account is exactly at the threshold', () => expect(laneFrom([acct(70, true)], 70).lane).toBe('openrouter'))
  // #835: an unknown usage is not an exhausted account, so it keeps the Claude lane.
  it('picks claude with a note when no account is marked (active)', () => {
    const choice = laneFrom([acct(10), acct(20)], 70)
    expect(choice.lane).toBe('claude')
    expect(choice.percents).toEqual([])
    expect(choice.note).toMatch(/no account marked \(active\)/)
  })
  it('picks claude with a note when the active account has no 7d line', () => {
    const choice = laneFrom([acct(null, true), acct(5)], 70)
    expect(choice.lane).toBe('claude')
    expect(choice.percents).toEqual([])
    expect(choice.note).toMatch(/no 7d/)
  })
  it('picks claude with a note when the list has no accounts', () => {
    const choice = laneFrom([], 70)
    expect(choice).toMatchObject({ lane: 'claude', percents: [] })
    expect(choice.note).toMatch(/no account with a 7d percent/)
  })
  it('honors a custom threshold', () => expect(laneFrom([acct(60, true)], 50).lane).toBe('openrouter'))
  // A 5-hour bucket at 100% has no tokens left, whatever the 7-day percent says; the 7-day read alone kept sending Starts to Sonnet.
  it('picks openrouter when the active account is out of 5-hour tokens, even under the 7d threshold', () => {
    const choice = laneFrom([{ name: 'x (active)', sevenDayPercent: 10, sessionPercent: 100 }], 70)
    expect(choice.lane).toBe('openrouter')
    expect(choice.note).toMatch(/5-hour window is at 100%/)
  })
  it('keeps the claude lane while the 5-hour window still has room', () => {
    expect(laneFrom([{ name: 'x (active)', sevenDayPercent: 10, sessionPercent: 99 }], 70).lane).toBe('claude')
  })
  // A sentinel account cannot authenticate at all, so its stale last-seen percent must not keep the Claude lane open.
  it('picks openrouter from a sentinel account even when its last-seen percent is low', () => {
    const choice = laneFrom([{ name: 'x (active)', sevenDayPercent: 5, fromLastSeen: true, sentinel: 're-login needed — refresh token dead' }], 70)
    expect(choice.lane).toBe('openrouter')
    expect(choice.note).toMatch(/cannot launch.*re-login needed/)
  })
})

describe('tierFromTriage', () => {
  it.each([
    ['Triage: Trivial', 'menial'],
    ['Triage: Standard', 'daily'],
    ['text\n**Triage:** Complex\nmore', 'deep'],
    ['- Triage: complex', 'deep'],
    ['no line here', 'daily'],
  ])('%j -> %s', (body, tier) => expect(tierFromTriage(body)).toBe(tier))
})

// The deep tier runs Opus at xhigh; Jev called every large refactor deep, close to 1 pick in 3. The
// question now states the base rate and reserves deep for work whose approach the issue leaves open.
describe('tierFromJev asks for a rare deep tier', () => {
  const ask = (choice: string, status = 200) => {
    const bodies: { state: string; questions: { tier: { instructions: string; criteria: Record<string, string> } } }[] = []
    const fetchFake = (async (_url: unknown, init?: { body?: unknown }) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ answers: { tier: { choice } } }), { status })
    }) as unknown as typeof fetch
    return { bodies, fetchFake }
  }

  it('answers the tier and sends the base rate and the written-steps rule', async () => {
    const { bodies, fetchFake } = ask('daily')
    expect(await tierFromJev({ apiKey: 'k', fetch: fetchFake }, { title: 'T', body: 'B' })).toBe('daily')
    const question = bodies[0]!.questions.tier
    expect(bodies[0]!.state).toContain('Title: T')
    expect(question.instructions).toMatch(/most issues need daily or menial/i)
    expect(question.criteria.deep).toMatch(/written step list is daily/i)
    expect(question.criteria.daily).toMatch(/steps or acceptance criteria are already written/i)
    expect(Object.keys(question.criteria)).toEqual(['menial', 'daily', 'deep'])
  })

  it('throws on a non-200 response or an answer outside the tiers', async () => {
    await expect(tierFromJev({ apiKey: 'k', fetch: ask('deep', 500).fetchFake }, { title: 'T', body: 'B' })).rejects.toThrow(/answered 500/)
    await expect(tierFromJev({ apiKey: 'k', fetch: ask('enormous').fetchFake }, { title: 'T', body: 'B' })).rejects.toThrow(/answered choice/)
  })
})

describe('tableFor', () => {
  it('replaces only the cell the config names', () => {
    const table = tableFor({ table: { deep: { claude: { instanceId: 'claudeAgent', model: 'm' } } } })
    expect(table.deep.claude.model).toBe('m')
    expect(table.deep.openrouter.model).toBe('openrouter/xiaomi/mimo-v2.6-pro')
  })
  it('reads a 7d percent for the active account of the real claude-swap list (#891)', () => {
    const accounts = parseSwapList(REAL_LIST)
    expect(accounts.map((a) => a.sevenDayPercent)).toEqual([88, 2])
    expect(accounts[0]?.name).toMatch(/\(active\)/)
  })
})

// docketship#808: the Claude lane launches on the T3 instance whose claude-swap account has the most 7-day room.
describe('selectModel account instances (#808)', () => {
  const swap = (a: string, b: string) => `Accounts:
  1: a@x [Org] (active)
     └ 7d:   ${a}%   resets Oct 24 07:59
  2: b@y [Example-org Energy]
     └ 7d:   ${b}%   resets Oct 22 16:00
`
  const deps = (list: string, accountInstances?: Record<string, string>) => ({
    env: {},
    fetch: (async () => new Response('', { status: 500 })) as unknown as typeof fetch,
    runSwap: async () => list,
    issueText: async () => ({ title: 't', body: 'Triage: Standard' }),
    ...(accountInstances === undefined ? {} : { accountInstances }),
  })
  const MAP = { 'a@x': 'claudeAgent', 'b@y': 'claudeAgent_example-org' }
  const OVERFLOW = { overflow: true }

  it('launches on the instance mapped to the account under the threshold when the active account is over it', async () => {
    const sel = await selectModel(deps(swap('78', '10'), MAP), { repo: 'o/r', number: 1, title: 't' })
    expect(sel.lane).toBe('claude')
    expect(sel.modelSelection).toEqual({ instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'high' }] })
  })
  it('launches on the account with the most room when both are under the threshold', async () => {
    const sel = await selectModel(deps(swap('30', '5'), MAP), { repo: 'o/r', number: 1, title: 't' })
    expect(sel.modelSelection.instanceId).toBe('claudeAgent_example-org')
  })
  it('takes the OpenRouter lane when every mapped account is at or over the threshold', async () => {
    const sel = await selectModel({ ...deps(swap('78', '90'), MAP), config: OVERFLOW }, { repo: 'o/r', number: 1, title: 't' })
    expect(sel.lane).toBe('openrouter')
  })
  // docketship#1186: overflow is opt-in; with it off, every Claude account being out keeps the pick on Claude and says so.
  it('stays on the claude lane when every mapped account is out and overflow is not enabled', async () => {
    const sel = await selectModel(deps(BOTH_OUT, MAP), { repo: 'o/r', number: 1, title: 't' })
    expect(sel.lane).toBe('claude')
    expect(sel.modelSelection.instanceId).not.toBe('opencode')
    expect(sel.notes.join('\n')).toMatch(/a@x is out \(its 5-hour window is at 100%\)/)
    expect(sel.notes.join('\n')).toMatch(/b@y is out \(re-login needed/)
    expect(sel.notes.join('\n')).toMatch(/overflow is off/)
  })
  // A Run press on a quota-ended row (`rerun`) is a probe: it falls through the Claude accounts on live usage, then to OpenRouter, whatever `overflow` says.
  it('a rerun pick takes the OpenRouter lane when every mapped account is out, with overflow off', async () => {
    const sel = await selectModel(deps(BOTH_OUT, MAP), { repo: 'o/r', number: 1, title: 't', rerun: true })
    expect(sel.lane).toBe('openrouter')
  })
  it('a rerun pick ignores a quota block on the claude lane and takes the account with room', async () => {
    const blockedLanes = () => ({ claude: { until: '2026-10-30T00:00:00.000Z' } })
    const sel = await selectModel({ ...deps(swap('10', '5'), MAP), blockedLanes }, { repo: 'o/r', number: 1, title: 't', rerun: true })
    expect(sel.lane).toBe('claude')
    expect(sel.modelSelection.instanceId).toBe('claudeAgent_example-org')
  })
  it('stays on the claude lane when a quota error blocks it and overflow is not enabled', async () => {
    const blockedLanes = () => ({ claude: { until: '2026-10-30T00:00:00.000Z' } })
    const sel = await selectModel({ ...deps(swap('10', '10'), MAP), blockedLanes }, { repo: 'o/r', number: 1, title: 't' })
    expect(sel.lane).toBe('claude')
    expect(sel.notes.join('\n')).toMatch(/overflow is off/)
  })
  it('a menial pick on the claude lane launches Sonnet on the Example-org account, never opencode', async () => {
    const sel = await selectModel(deps(swap('78', '10'), MAP), { repo: 'o/r', number: 1, title: 't', tier: 'menial' })
    expect(sel.modelSelection).toEqual({ instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'low' }] })
  })
  // The live failure on 2026-10-29: one account at 5h 100%, the other in `re-login needed`; Auto still launched Sonnet.
  const BOTH_OUT = `Accounts:
  1: a@x [Org] (active)
     ├ 5h:    100%   resets 14:19         in 1h 27m
     ├ 7d:     62%   resets 15:59         in 3h 7m
     └ Fable:   0%   resets 16:00         in 3h 7m
  2: b@y [Example-org Energy]
     re-login needed — refresh token dead; log in with Claude Code, then run: cswap add
     └ last seen 88% used · 2d ago
`
  it('takes the OpenRouter lane when every mapped account is out of 5-hour tokens or needs re-login and overflow is enabled', async () => {
    const sel = await selectModel({ ...deps(BOTH_OUT, MAP), config: OVERFLOW }, { repo: 'o/r', number: 1, title: 't' })
    expect(sel.lane).toBe('openrouter')
    expect(sel.modelSelection.instanceId).toBe('opencode')
    expect(sel.notes.join('\n')).toMatch(/a@x is out \(its 5-hour window is at 100%\)/)
    expect(sel.notes.join('\n')).toMatch(/b@y is out \(re-login needed/)
    expect(sel.notes.join('\n')).toMatch(/every claude-swap account is out/)
  })
  it('skips a sentinel account even when its last-seen percent is the lowest, and runs on the live account', async () => {
    const list = `Accounts:
  1: a@x [Org] (active)
     ├ 5h:     20%
     └ 7d:     50%
  2: b@y [Example-org Energy]
     token expired — refresh deferred this pass; retries automatically
     └ last seen 5% used · 12m ago
`
    const sel = await selectModel(deps(list, MAP), { repo: 'o/r', number: 1, title: 't' })
    expect(sel.lane).toBe('claude')
    expect(sel.modelSelection.instanceId).toBe('claudeAgent')
    expect(sel.notes.join('\n')).toMatch(/b@y is out/)
  })
  it('skips and logs a claude-swap account with no mapped T3 instance', async () => {
    const sel = await selectModel({ ...deps(swap('78', '10'), { 'a@x': 'claudeAgent' }), config: OVERFLOW }, { repo: 'o/r', number: 1, title: 't' })
    expect(sel.notes.join('\n')).toMatch(/b@y.*no T3 instance/)
    expect(sel.lane).toBe('openrouter')
  })
  it('a cell naming any-account launches on the account instance with the most room', async () => {
    const config = { table: { daily: { claude: { instanceId: 'any-account', model: 'claude-sonnet-5-5' } } } }
    const sel = await selectModel({ ...deps(swap('30', '5'), MAP), config }, { repo: 'o/r', number: 1, title: 't', tier: 'daily' })
    expect(sel.modelSelection).toEqual({ instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5-5' })
  })
  it('a cell naming any-account takes the first mapped instance, with a note, when claude-swap cannot be read', async () => {
    const config = { table: { daily: { claude: { instanceId: 'any-account', model: 'claude-sonnet-5-5' } } } }
    const failing = { ...deps('', MAP), runSwap: async () => { throw new Error('ENOENT') }, config }
    const sel = await selectModel(failing, { repo: 'o/r', number: 1, title: 't', tier: 'daily' })
    expect(sel.modelSelection.instanceId).toBe('claudeAgent')
    expect(sel.notes.join('\n')).toMatch(/any-account.*claudeAgent/)
  })
  it('keeps the active-account rule when no account maps to an instance', async () => {
    const sel = await selectModel(deps(swap('50', '10')), { repo: 'o/r', number: 1, title: 't' })
    expect(sel.lane).toBe('claude')
    expect(sel.modelSelection.instanceId).toBe('claudeAgent')
  })
})

// #891: 236 "no 7d line" picks on 2026-10-26 had no stdout to diagnose from; the note now carries the start of it.
describe('selectModel no-7d-line note carries the claude-swap stdout (#891)', () => {
  const deps = (list: string) => ({
    env: {},
    fetch: (async () => new Response('', { status: 500 })) as unknown as typeof fetch,
    runSwap: async () => list,
    issueText: async () => ({ title: 't', body: 'Triage: Standard' }),
  })
  const pick = (list: string) => selectModel(deps(list), { repo: 'o/r', number: 1, title: 't' })
  const NO_7D = 'Accounts:\n  1: a@x [Org] (active)\n     some new state line\n'

  it('appends the first 400 characters of stdout to the note', async () => {
    const sel = await pick(NO_7D + 'x'.repeat(600))
    const stdoutNote = sel.notes.find((n) => n.startsWith('claude-swap list stdout began:'))
    expect(stdoutNote).toBeDefined()
    expect(stdoutNote).toContain('some new state line')
    expect(stdoutNote).toContain(JSON.stringify((NO_7D + 'x'.repeat(600)).slice(0, 400)))
    expect(stdoutNote).not.toContain('x'.repeat(401))
  })
  it('adds no stdout note when the active account has a 7d percent', async () => {
    const sel = await pick(LIST)
    expect(sel.notes.some((n) => n.includes('stdout began'))).toBe(false)
  })
  it('adds no stdout note for the real list, whose active account has a last-seen percent', async () => {
    const sel = await pick(REAL_LIST)
    expect(sel.notes.some((n) => n.includes('stdout began'))).toBe(false)
  })
})

// docketship#888: a Fix thread for a red or conflicting PR runs on the daily cell, whatever the story's Triage line says.
describe('selectModel with a fixed tier (docketship#888)', () => {
  const SWAP_OPEN = 'Accounts:\n  1: a@x [Org] (active)\n     └ 7d:   50%   resets Oct 24 07:59\n'
  const fetchFake = vi.fn(async (_url: unknown, _init?: unknown) => new Response('', { status: 500 })) as unknown as typeof fetch
  const issueText = vi.fn(async () => ({ title: 't', body: 'Triage: Complex' }))
  const deps = { env: { TYPESAFE_API_KEY: 'k' }, fetch: fetchFake, runSwap: async () => SWAP_OPEN, issueText }

  it('picks claude-sonnet-5-5 at effort high for a Complex story, and reads neither the issue nor Jev', async () => {
    const sel = await selectModel(deps, { repo: 'o/r', number: 1, title: 't', tier: 'daily' })
    expect(sel.tier).toBe('daily')
    expect(sel.lane).toBe('claude')
    expect(sel.modelSelection).toEqual({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'high' }] })
    expect(issueText).not.toHaveBeenCalled()
    expect(fetchFake).not.toHaveBeenCalled()
  })

  it('without a fixed tier the same Complex story still gets the deep cell', async () => {
    const sel = await selectModel({ ...deps, env: {} }, { repo: 'o/r', number: 1, title: 't' })
    expect(sel.modelSelection.model).toBe('claude-opus-5-5')
  })
})
