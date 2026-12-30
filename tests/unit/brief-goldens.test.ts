import { readdirSync, readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { setOwner, type Owner } from '../../src/core/owner.js'
import { threadMessage } from '../../src/templates/context-bundle.js'
import { COMMANDS } from '../../src/cli/commands.js'
import { discussMessage, firstMessage } from '../../src/templates/briefs.js'
import { renderRule, ruleVars } from '../../src/templates/templates.js'
import { BARE_PROFILE, FULL_PROFILE } from '../../src/core/provider-profile.js'
import { DISCUSS_CASES, ROWS, THREAD_CASES } from '../fixtures/brief/rows.js'
import { BUILDERS } from '../helpers/rendered-briefs.js'

// docketship#1431: the goldens hold `[[contract]]` and `[[work-rules]]` where the partials render, so an edit to `_contract.md` or
// `_work-rules.md` rewrites the partial's own golden and the full-render golden, not all 16 brief goldens.
const state = vi.hoisted(() => ({ stub: true }))

// docketship#3293: the goldens render for a fixture owner, so no golden names the person who wrote the repo.
const FIXTURE_OWNER: Owner = { login: 'ada', name: 'Ada' }
let previousOwner: Owner
beforeAll(() => {
  previousOwner = setOwner(FIXTURE_OWNER)
})
afterAll(() => {
  setOwner(previousOwner)
})

vi.mock('../../src/templates/templates.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/templates/templates.js')>()
  return { ...actual, ruleVars: (...args: Parameters<typeof actual.ruleVars>) => (state.stub ? { workRules: '[[work-rules]]', contract: '[[contract]]' } : actual.ruleVars(...args)) }
})

const withRealPartials = <T>(render: () => T): T => {
  state.stub = false
  try {
    return render()
  } finally {
    state.stub = true
  }
}

describe('BRIEF-1: action messages render from template files', () => {
  for (const [name, row] of Object.entries(ROWS)) {
    it(`${name} renders the golden message byte for byte, with the partials as stub tokens`, async () => {
      const action = name.split('-')[0] as keyof typeof BUILDERS
      await expect(BUILDERS[action](row)).toMatchFileSnapshot(`../fixtures/brief/golden/${name}.txt`)
    })
  }
  for (const [name, [row, history]] of Object.entries(THREAD_CASES)) {
    it(`${name} renders the golden Thread on this message byte for byte, with the partials as stub tokens`, async () => {
      await expect(threadMessage(row, history)).toMatchFileSnapshot(`../fixtures/brief/golden/${name}.txt`)
    })
  }
  // docketship#3266: the Discuss in T3 brief.
  for (const [name, [row, history]] of Object.entries(DISCUSS_CASES)) {
    it(`${name} renders the golden discussion message byte for byte`, async () => {
      await expect(discussMessage(row, history)).toMatchFileSnapshot(`../fixtures/brief/golden/${name}.txt`)
    })
  }
})

describe('docketship#1431: each partial keeps one golden and one full render proves the composition', () => {
  it('the contract partial renders its own golden', async () => {
    await expect(withRealPartials(() => ruleVars().contract)).toMatchFileSnapshot('../fixtures/brief/golden/partial-contract.txt')
  })
  it('the work rules partial renders its own golden', async () => {
    await expect(withRealPartials(() => ruleVars().workRules)).toMatchFileSnapshot('../fixtures/brief/golden/partial-work-rules.txt')
  })
  it('the Start brief renders in full, with both partials spliced in', async () => {
    await expect(withRealPartials(() => firstMessage(ROWS['start-issue']))).toMatchFileSnapshot('../fixtures/brief/golden/full-start-issue.txt')
  })
  // docketship#3189: a thread that parks writes a `## For the owner` brief for the card the owner reads, so the Start brief's contract requires it.
  // docketship#4271: the block's text moved to rules/parking-brief.md; the Start brief points to it for the triggers that need it.
  it('the Start brief points to the rule that requires a `## For the owner` block with its five parts before every WAITING ON OWNER ending', () => {
    expect(withRealPartials(() => firstMessage(ROWS['start-issue']))).toContain('ending on `WAITING ON OWNER:`, a `## Parked` entry or a merge hold: rules/parking-brief.md')
    const full = renderRule('parking-brief')
    expect(full).toContain('## For the owner')
    for (const part of ['- `- What:`', '- `- Why owner:`', '- `- Evidence:`', '- `- Recommendation:`', '- `- Options:`']) expect(full).toContain(part)
    expect(full).toContain('brief post')
    expect(full).toContain('--pr')
  })
  // docketship#3189: a review thread's report is stored as the row's brief marker, on the PR for a PR row and on the issue for a story row.
  it('a review of a PR tells the thread to store its findings as the PR brief with brief post --pr', () => {
    const pr = { ...ROWS['review-issue'], kind: 'pr', prUrl: 'https://github.com/example-owner/docketship/pull/130', holdReason: 'touches infra/**' }
    const text = BUILDERS.review(pr as unknown as Parameters<typeof BUILDERS.review>[0])
    expect(text).toContain('docketship brief post <owner/repo> <number> --pr --file <path>')
  })
  it('a review of a story tells the thread to store its findings as the issue brief', () => {
    expect(BUILDERS.review(ROWS['review-issue'])).toContain('docketship brief post example-owner/docketship 103 --file <path>')
  })
  it('docketship#3454: the parking-brief rule carries the rule that the Recommendation opens with the option marked (Recommended)', () => {
    const full = renderRule('parking-brief')
    expect(full).toContain("The Recommendation's first words are one option's label, word for word, and that option's label ends `(Recommended)`")
    expect(full).toContain('`brief post` refuses a brief whose Options give fewer than 2 options, mark no option `(Recommended)`')
  })
  // docketship#4010: topology.md "GitHub access": a thread reads through the hub's `docketship gh get`, writes as the App through `gh`, and never sets `GH_TOKEN` by hand.
  it('docketship#4010: the work rules name the hub read and token verbs exactly as the command table spells them', () => {
    const rules = readFileSync(new URL('../../src/templates/_work-rules.md', import.meta.url), 'utf8')
    const read = COMMANDS.find((entry) => entry.name === 'gh')
    const token = COMMANDS.find((entry) => entry.name === 'gh-token')
    expect(read?.usage).toMatch(/^gh get <owner\/repo> /)
    expect(token?.usage).toMatch(/^gh-token <owner\/repo>/)
    expect(rules).toContain('GitHub access')
    expect(read?.usage).toContain('checks <n>')
    expect(rules).toContain('`{{ghGet}} <owner/repo> issues|issue <n>|pulls|pull <n>|checks <n>`')
    expect(rules).not.toContain('no checks verb')
    expect(rules).not.toContain('read checks with `gh`')
    expect(rules).toContain('`app_token=$({{ghToken}} <owner/repo>) && [ -n "$app_token" ] && GH_TOKEN="$app_token" gh ...`')
    expect(rules).toContain('a thread never sets `GH_TOKEN` to any other value by hand')
  })
  it.each(readdirSync(new URL('../fixtures/brief/golden/', import.meta.url)).filter((name) => name.endsWith('.txt')))('docketship#4010: the %s golden carries the GitHub access rule whenever it holds the Red checks rule', (name) => {
    const golden = readFileSync(new URL(`../fixtures/brief/golden/${name}`, import.meta.url), 'utf8')
    if (golden.includes('Red checks')) expect(golden).toContain('GitHub access')
  })
  it('a stubbed golden holds the stub tokens and none of the partial text', () => {
    const stubbed = firstMessage(ROWS['start-issue'])
    expect(stubbed).toContain('[[contract]]')
    expect(stubbed).toContain('[[work-rules]]')
    expect(stubbed).not.toContain('YOU CAN SETTLE THIS ISSUE NOW')
  })
  // docketship#4270: a failed approach is written down so a resumed thread does not repeat it.
  it.each(['partial-work-rules', 'full-start-issue'])('docketship#4270: the %s golden has a Dead ends rule that names the entry shape and the read before the first edit', (name) => {
    const golden = readFileSync(new URL(`../fixtures/brief/golden/${name}.txt`, import.meta.url), 'utf8')
    expect(golden).toContain('- Dead ends:')
    expect(golden).toContain('`## Dead ends`')
    expect(golden).toContain('`- <approach>: expected <X>, saw <Y>`')
    expect(golden).toMatch(/resumed thread reads `## Dead ends` before its first edit/)
  })
  // docketship#412: the three shipping rules sit in the work rules, so every brief that carries them reaches a thread without a rules-file read.
  it.each(['partial-work-rules', 'full-start-issue'])('docketship#412: the %s golden carries the Ship steps rule inline and no pointer to rules/shipping.md', (name) => {
    const golden = readFileSync(new URL(`../fixtures/brief/golden/${name}.txt`, import.meta.url), 'utf8')
    expect(golden).toContain('- Ship steps: a check, `git commit` and `git push` each run in their own command')
    expect(golden).toContain('`| tail`, `| head` and `| grep` return the last command\'s status')
    expect(golden).toContain('Right before a push to a branch with a PR, run `')
    expect(golden).not.toContain('rules/shipping.md')
  })
  // docketship#3456: rebasing a thread's own branch is a default permission, and the one conflict it cannot keep both sides of goes to `## Parked`.
  // docketship#4271: the Rebasing rule moved to rules/rebasing.md, which the Start brief points to; the contract keeps the do-it paragraph that says the same.
  const rebaseText = (text: string) => {
    expect(text).toContain('`git push --force-with-lease`')
    expect(text).toMatch(/resolv\w+ (?:its|the) conflicts/)
    expect(text).toContain('drop one side\'s behavior goes under `## Parked` with both versions')
    expect(text).toContain('Never force-push `develop` or `main`')
  }
  it('the rebasing rule permits rebasing without a question and parks a conflict that drops one side', () => {
    rebaseText(renderRule('rebasing'))
    expect(withRealPartials(() => firstMessage(ROWS['start-issue']))).toContain('a rebase or a conflict: rules/rebasing.md')
  })
  it.each(['partial-contract', 'full-start-issue'])('the %s golden permits rebasing without a question and parks a conflict that drops one side', (name) => {
    rebaseText(readFileSync(new URL(`../fixtures/brief/golden/${name}.txt`, import.meta.url), 'utf8'))
  })
})

// docketship#4271: #1429 closed on a 10,000-byte Done-when with no size assertion, and the brief grew back to 35 KB. The cap holds for every profile and both launch modes.
describe('docketship#4271: the full start brief renders under 15,000 bytes', () => {
  const PROFILES = { full: FULL_PROFILE, bare: BARE_PROFILE }
  for (const [profileName, profile] of Object.entries(PROFILES)) {
    for (const autostart of [false, true]) {
      it(`the ${profileName} profile, autostart ${autostart}: Buffer.byteLength of the real-partials render is under 15000`, () => {
        const text = withRealPartials(() => firstMessage(ROWS['start-issue'], [], [], { ...(autostart ? { autostart: true as const } : {}), profile }))
        expect(Buffer.byteLength(text)).toBeLessThan(15_000)
      })
    }
  }
})
