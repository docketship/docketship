import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cardContractProblems } from '../../../src/core/card-contract.js'
import { cardLintProblems } from '../../../src/core/card-lint.js'
import { renderNeedsCardText } from '../../../src/core/card-plain-text.js'
import { OWNER_WAIT, type Ending, type Facts, type RowState, type Wait } from '../../../src/core/model.js'
import { setOwner, type Owner } from '../../../src/core/owner.js'
import { parkedBullets } from '../../../src/core/parked-bullets.js'
import { parseParkedQuestion } from '../../../src/core/parked-options.js'
import { claudeRecommendsLine, writtenRecommendation } from '../../../src/core/recommendation-line.js'
import { buildRow, OWNER_NAME, type CardShape } from '../../fixtures/cards/shapes.js'

// docketship#224: a card's meaning survives a change of markup, casing, list encoding and section order. A seeded random walk applies those
// changes to five canonical thread messages and asserts the card holds the same contract, lint, task flag and option count every time.
// Names are synthetic (Alex Rivera); the owner wait uses OWNER_WAIT.
const FIXTURE_OWNER: Owner = { login: 'alex', name: OWNER_NAME }
let previousOwner: Owner
beforeAll(() => {
  previousOwner = setOwner(FIXTURE_OWNER)
})
afterAll(() => {
  setOwner(previousOwner)
})

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Rand = () => number
const pick = <T>(rand: Rand, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!

type Wrap = 'plain' | 'tick' | 'bold' | 'boldOutside' | 'escape' | 'quote'
type Casing = 'normal' | 'upper' | 'lower'
type Encoding = 'letters' | 'upperLetters' | 'tickLetters' | 'parens' | 'dotLines' | 'letterLines' | 'bullets'
type Order = 'recFirst' | 'recLast' | 'recParagraph'

interface Perturbation { wrap: Wrap; casing: Casing; encoding: Encoding; order: Order; tags: number }

const WRAPS: readonly Wrap[] = ['plain', 'tick', 'bold', 'boldOutside', 'escape', 'quote']
const CASINGS: readonly Casing[] = ['normal', 'upper', 'lower']
const ENCODINGS: readonly Encoding[] = ['letters', 'upperLetters', 'tickLetters', 'parens', 'dotLines', 'letterLines', 'bullets']
const ORDERS: readonly Order[] = ['recFirst', 'recLast', 'recParagraph']
const TAGS = ['spend', 'architecture', 'irreversible', 'executive'] as const

/** A marker such as `Claude recommends:` written under one wrapper and casing. `quote` and `escape` act on a whole line elsewhere. */
function marker(text: string, wrap: Wrap, casing: Casing): string {
  const cased = casing === 'upper' ? text.toUpperCase() : casing === 'lower' ? text.toLowerCase() : text
  switch (wrap) {
    case 'tick': return `\`${cased}\``
    case 'bold': return `**${cased}**`
    case 'boldOutside': return `**${cased.replace(/:$/, '')}**:`
    case 'escape': return `\\${cased}`
    default: return cased
  }
}

const tagLead = (rand: Rand, count: number): string => {
  if (count === 0) return ''
  const picked = Array.from({ length: count }, () => pick(rand, TAGS))
  return `Owner-only: ${[...new Set(picked)].join('. ')}. `
}

interface Fork {
  question: string
  context: string
  options: string[]
  recommendedIndex: number
  because: string
}

const FORK2: Fork = { question: 'Which retry limit should the sender use?', context: 'Three retries drop events during the ten-minute provider outages.', options: ['keep three retries', 'raise the limit to five with backoff'], recommendedIndex: 1, because: 'outages last up to ten minutes' }
const FORK3: Fork = { question: 'Which storage tier should hold the archive?', context: 'The archive grows by two gigabytes a week.', options: ['keep it in hot storage', 'move it to cold storage after thirty days', 'delete it after ninety days'], recommendedIndex: 1, because: 'cold storage costs a tenth of hot storage' }
const FORK5: Fork = { question: 'Which database should hold the audit log?', context: 'The audit log is append-only and read once a quarter.', options: ['the existing Postgres instance', 'a separate object store'], recommendedIndex: 0, because: 'one fewer system to run' }

const markerOf = (i: number, encoding: Encoding): string => {
  switch (encoding) {
    case 'upperLetters': return `(${String.fromCharCode(65 + i)})`
    case 'parens': return `${i + 1})`
    case 'dotLines': return `${i + 1}.`
    default: return `(${String.fromCharCode(97 + i)})`
  }
}

/** The lines of one parked bullet (`## Parked` item) for a fork under one perturbation. The first line is the bullet; the rest are its continuation lines. */
function forkBullet(rand: Rand, fork: Fork, p: Perturbation, minTags: number): string[] {
  const tags = tagLead(rand, Math.max(p.tags, minTags))
  const optionsHead = marker('Options:', p.wrap === 'quote' ? 'plain' : p.wrap, p.casing)
  const rec = `${marker('Claude recommends:', p.wrap === 'quote' ? 'plain' : p.wrap, p.casing)} ${fork.options[fork.recommendedIndex]}. ${fork.because}.`
  const lead = `${tags}${fork.question} ${fork.context}`
  const label = (i: number): string => {
    const m = markerOf(i, p.encoding)
    return p.encoding === 'tickLetters' ? `\`${m}\`` : m
  }
  const joined = fork.options.map((o, i) => `${label(i)} ${o}`)
  let lines: string[]
  if (p.encoding === 'dotLines' || p.encoding === 'letterLines') {
    const numbered = fork.options.map((o, i) => `${p.encoding === 'dotLines' ? `${i + 1}.` : `(${String.fromCharCode(97 + i)})`} ${o}`)
    lines = [lead, `  ${optionsHead}`, ...numbered.map((l) => `  ${l}`)]
  } else if (p.encoding === 'bullets') {
    lines = [lead, `  ${optionsHead}`, ...fork.options.map((o) => `  - ${o}`)]
  } else {
    lines = [`${lead} ${optionsHead} ${joined.join('; ')}.`]
  }
  if (p.order === 'recFirst') lines = [lines[0]!.replace(lead, `${lead} ${rec}`), ...lines.slice(1)]
  else if (p.order === 'recParagraph') lines = [...lines, `  ${marker('Claude recommends:', p.wrap === 'quote' ? 'plain' : p.wrap, p.casing)}`, `  ${fork.options[fork.recommendedIndex]}. ${fork.because}.`]
  else lines = [...lines, `  ${rec}`]
  if (p.wrap === 'quote') lines = lines.map((l, i) => (i === 0 ? l : l.replace(/^(\s*)/, '$1> ')))
  return lines
}

const needsOwner = (detail: string): Facts => ({ kind: 'needs-owner', need: 'answer', detail })
const ownerWait = (text: string, rec?: string): Ending => ({ kind: 'waiting-on', pr: null, text, wait: { kind: OWNER_WAIT } as Wait, ...(rec === undefined ? {} : { recommendation: rec, claudeLine: true as const }) })
const ended = (ending: Ending, facts: Facts = { kind: 'ready' }): RowState => ({ kind: 'busy', work: { kind: 'ended', thread: { threadId: 'dk.abc.1' }, ending, draining: false }, facts })

interface Trial { name: string; intent: number; isTask: boolean; optionCount: number | null; recommends: string | null; state: RowState }

/** The ask a parked bullet carries once `parkedBullets` joins its lines, as the producer reads it from an issue body. */
function parkedAsk(lines: string[]): string {
  const body = ['## Parked', `- ${lines[0]!}`, ...lines.slice(1)].join('\n')
  const bullets = parkedBullets(body)
  const bullet = bullets?.[0]
  return bullet === undefined ? lines.join(' ') : (bullet.detail ?? bullet.text)
}

const UNLISTED_VERBS = ['provision', 'decommission', 'calibrate', 'whitelist', 'backfill', 'reconcile', 'register', 'pin'] as const

function buildTrial(intent: number, rand: Rand, p: Perturbation): Trial {
  if (intent === 0 || intent === 1 || intent === 4) {
    const fork = intent === 0 ? FORK2 : intent === 1 ? FORK3 : FORK5
    const lines = forkBullet(rand, fork, p, intent === 4 ? 2 : 0)
    const ask = parkedAsk(lines)
    const state: RowState = rand() < 0.5 ? ended({ kind: 'question', text: ask, parked: true }, needsOwner(ask)) : { kind: 'idle', facts: needsOwner(ask), t3: 'ok' }
    return { name: `fork${intent}`, intent, isTask: false, optionCount: fork.options.length, recommends: fork.options[fork.recommendedIndex]!.split(' ').slice(0, 2).join(' '), state }
  }
  if (intent === 2) {
    const verb = pick(rand, UNLISTED_VERBS)
    const thing = { provision: 'the staging S3 bucket in the console', decommission: 'the legacy runner', calibrate: 'the load balancer weights', whitelist: 'the egress IP', backfill: 'the missing account ids', reconcile: 'the ledger totals', register: 'the webhook endpoint', pin: 'the base image digest' }[verb]
    const casedVerb = p.casing === 'upper' ? verb.toUpperCase() : verb
    const waiting = marker('WAITING ON OWNER:', p.wrap === 'quote' ? 'plain' : p.wrap, p.casing)
    const step = `${tagLead(rand, p.tags)}${waiting} ${casedVerb} ${thing} (Claude can reach only the local host)`
    const recText = `${marker('Claude recommends:', p.wrap === 'quote' ? 'plain' : p.wrap, p.casing)} do it now. The step takes two minutes.`
    const rec = writtenRecommendation(recText) ?? undefined
    return { name: `task-${verb}`, intent, isTask: true, optionCount: null, recommends: 'do it now', state: ended(ownerWait(step, rec)) }
  }
  const name = p.casing === 'upper' ? OWNER_NAME.toUpperCase() : OWNER_NAME
  const question = `${tagLead(rand, p.tags)}${p.casing === 'upper' ? 'CAN' : 'Can'} ${name} ${p.casing === 'upper' ? 'PASTE THE STAGING WEBHOOK SIGNING TOKEN?' : 'paste the staging webhook signing token?'}`
  return { name: 'secret', intent, isTask: false, optionCount: null, recommends: null, state: ended(ownerWait(question)) }
}

const TRIALS = 336

describe('docketship#224: one card, many encodings', () => {
  it('runs at least 320 seeded trials', () => {
    expect(TRIALS).toBeGreaterThanOrEqual(320)
  })

  it('reads a Claude recommends line under any marker wrapper and casing, and still needs the colon', () => {
    for (const text of ['Claude recommends: do it. Reason.', 'CLAUDE RECOMMENDS: do it. Reason.', '**Claude recommends:** do it. Reason.', '**Claude recommends**: do it. Reason.', '`Claude recommends:` do it. Reason.', '\\Claude recommends: do it. Reason.', '**Claude recommends:**\ndo it. Reason.']) {
      expect(claudeRecommendsLine(text), text).toBe('do it. Reason.')
      expect(writtenRecommendation(text), text).toBe('do it. Reason.')
    }
    expect(claudeRecommendsLine('Claude recommends doing it. Reason.')).toBeNull()
    expect(claudeRecommendsLine('**Claude recommends** doing it. Reason.')).toBeNull()
  })

  const rand = mulberry32(0xdecafbad)
  const seen = new Map<number, number>()
  for (let n = 0; n < TRIALS; n++) {
    const intent = n % 5
    const p: Perturbation = { wrap: pick(rand, WRAPS), casing: pick(rand, CASINGS), encoding: pick(rand, ENCODINGS), order: pick(rand, ORDERS), tags: Math.floor(rand() * 4) }
    const trial = buildTrial(intent, rand, p)
    seen.set(trial.intent, (seen.get(trial.intent) ?? 0) + 1)
    it(`trial ${n} ${trial.name} ${JSON.stringify(p)}`, () => {
      const shape: CardShape = { slug: `trial-${n}`, state: trial.state, hasThread: true }
      const row = buildRow(shape, n)
      const d = row.presentation.decision!
      expect(d, 'a needs-you card with a decision').toBeDefined()
      expect(cardContractProblems(d, row.presentation.actions)).toEqual([])
      expect(cardLintProblems(d, { ownerNames: [OWNER_NAME], hasThread: true })).toEqual([])
      expect(Boolean(d.task)).toBe(trial.isTask)
      if (trial.optionCount !== null) {
        const options = d.questions?.[0]?.options ?? []
        expect(options.length).toBe(trial.optionCount)
        for (const o of options) {
          expect(o.label.startsWith('`')).toBe(false)
          expect(o.label).not.toMatch(/^(?:\([a-zA-Z]\)|\d+[.)]|-)\s/)
        }
        expect(d.questions?.[0]?.question ?? '').not.toMatch(/\b(?:spend|architecture|irreversible|executive)\.\s/)
      }
      // The thread's own recommendation reaches the card in some field, whatever markup or case it was written in.
      if (trial.recommends !== null) expect(JSON.stringify([d.recommendation, d.questions, d.why, d.task]).toLowerCase()).toContain(trial.recommends.toLowerCase())
      const rendered = renderNeedsCardText(row, { ownerNames: [OWNER_NAME] })
      expect(rendered).not.toMatch(/alex|rivera/i)
      expect(JSON.stringify([d.question, d.why, d.recommendation, d.task, d.options.map((o) => [o.label, o.outcome]), d.questions])).not.toMatch(/alex|rivera/i)
    })
  }

  it('covers each of the five intents at least 60 times', () => {
    expect([...seen.keys()].sort()).toEqual([0, 1, 2, 3, 4])
    for (const count of seen.values()) expect(count).toBeGreaterThanOrEqual(60)
  })
})

// docketship#235: the same walk, on text that only looks like a choice. A parked bullet whose list is a run of procedure (`Steps once you have both:`, `Commands:`) or a message that reports an edit
// with a quoted `Claude recommends ...` must not turn into choice buttons or a recommendation.
describe('docketship#235: negative look-alikes of a choice', () => {
  const NEGATIVE_TRIALS = 56
  const HEADERS = ['Steps once you have both:', 'Steps:', 'To run it:', 'Commands:'] as const
  type ListShape = 'dot' | 'paren' | 'bullet'
  const LISTS: readonly ListShape[] = ['dot', 'paren', 'bullet']
  const STEPS = ['Add TOKEN=... to the env file', 'export PROFILE=live && pnpm sync', 'Compare the totals']
  const QUESTIONS = ['Can OWNER paste the live token and profile name?', 'Will OWNER supply the live token and the profile name?'] as const

  const stepLine = (shape: ListShape, step: string, i: number): string => `  ${shape === 'dot' ? `${i + 1}.` : shape === 'paren' ? `${i + 1})` : '-'} ${step}`

  /** A parked bullet: the question and context, a procedure header under one wrapper and casing, the steps as a list, and the thread's recommendation. */
  function stepsBullet(rand: Rand, p: Perturbation, header: string, shape: ListShape, question: string): string[] {
    const wrap: Wrap = p.wrap === 'quote' ? 'plain' : p.wrap
    const tags = tagLead(rand, p.tags)
    const q = question.replace('OWNER', p.casing === 'upper' ? OWNER_NAME.toUpperCase() : OWNER_NAME)
    const rec = `${marker('Claude recommends:', wrap, p.casing)} do it now. The three steps take ten minutes.`
    const lines = [`${tags}${q} The staging sync needs both before it runs.`, `  ${marker(header, wrap, p.casing)}`, ...STEPS.map((step, i) => stepLine(shape, step, i)), `  ${rec}`]
    return p.wrap === 'quote' ? lines.map((l, i) => (i === 0 ? l : l.replace(/^(\s*)/, '$1> '))) : lines
  }

  const rand = mulberry32(0x5eed235)
  const seen = new Set<string>()
  for (let n = 0; n < NEGATIVE_TRIALS; n++) {
    const p: Perturbation = { wrap: pick(rand, WRAPS), casing: pick(rand, CASINGS), encoding: 'letters', order: 'recLast', tags: Math.floor(rand() * 4) }
    const header = HEADERS[n % HEADERS.length]!
    const shape = LISTS[Math.floor(n / HEADERS.length) % LISTS.length]!
    const question = pick(rand, QUESTIONS)
    const lines = stepsBullet(rand, p, header, shape, question)
    seen.add(`${header}|${shape}`)
    it(`steps trial ${n} ${header} ${shape} ${JSON.stringify(p)}`, () => {
      const ask = parkedAsk(lines)
      const state: RowState = rand() < 0.5 ? ended({ kind: 'question', text: ask, parked: true }, needsOwner(ask)) : { kind: 'idle', facts: needsOwner(ask), t3: 'ok' }
      const row = buildRow({ slug: `steps-${n}`, state, hasThread: true }, n)
      const d = row.presentation.decision!
      expect(d, 'a needs-you card with a decision').toBeDefined()
      expect(d.questions, 'a procedure list is no set of choices').toBeUndefined()
      expect(cardContractProblems(d, row.presentation.actions)).toEqual([])
      expect(cardLintProblems(d, { ownerNames: [OWNER_NAME], hasThread: true })).toEqual([])
      expect(renderNeedsCardText(row, { ownerNames: [OWNER_NAME] })).not.toMatch(/alex|rivera/i)
    })
  }

  it('walks every header with every list shape', () => {
    expect(seen.size).toBe(HEADERS.length * LISTS.length)
    expect(NEGATIVE_TRIALS).toBeGreaterThanOrEqual(48)
  })

  it('still reads a lettered or Options-labelled list as choices', () => {
    for (const text of [
      'Which retry limit should the sender use?\n  Options:\n  1. keep three retries\n  2. raise the limit to five with backoff',
      'Which retry limit should the sender use?\n  Options:\n  - keep three retries\n  - raise the limit to five with backoff',
      'Which retry limit should the sender use?\n  (a) keep three retries\n  (b) raise the limit to five with backoff',
      'Which retry limit should the sender use?\n  1. keep three retries\n  2. raise the limit to five with backoff',
    ]) expect(parseParkedQuestion(text)?.options.map((o) => o.label), text).toEqual(['keep three retries', 'raise the limit to five with backoff'])
    for (const text of [
      'Run this once you have both:\n  1. Add the token\n  2. Run the sync',
      'Which retry limit should the sender use? Evidence:\n  1. keep three retries\n  2. raise the limit to five with backoff',
      'Use the retry limit that the sender holds today.\n  1. keep three retries\n  2. raise the limit to five with backoff',
    ]) expect(parseParkedQuestion(text), text).toBeNull()
  })

  const REPORTS = ['The open questions bullet now reads', 'The sentence reads:', 'The bullet says', 'The edit now reads:', 'The note reads'] as const
  const QUOTES: ReadonlyArray<readonly [string, string]> = [['"', '"'], ['\u201c', '\u201d'], ["'", "'"]]
  const QUOTED = ['Claude recommends option A, because it is cheaper.', 'Claude recommends you run both commands first.', "Claude's default: option A, because it is cheaper."]
  for (let n = 0; n < 48; n++) {
    const report = REPORTS[n % REPORTS.length]!
    const [open, close] = QUOTES[Math.floor(n / REPORTS.length) % QUOTES.length]!
    const quoted = QUOTED[n % QUOTED.length]!
    const message = `- **What changed:** ${report} ${open}${quoted}${close}\n- **Why:** the first draft named no option.`
    it(`report trial ${n}: ${report} ${open}${quoted.slice(0, 24)}`, () => {
      expect(writtenRecommendation(message)).toBeNull()
    })
  }
})
