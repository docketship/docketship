import { ownerName } from './owner.js'
// docketship#2759 (epic #2389): the judge panel's pure half. Pure: no I/O, no clock read.

/** docketship#5416: one interface rule a persona also judges. `id` is the rule's number in the interface rules; `check` says what a screenshot must show. */
interface InterfaceRule {
  id: number
  name: string
  check: string
}

/** One judge: who it is and what it needs from a screen, and the interface rules it also judges (none for a persona that only judges its need). */
export interface Persona {
  id: string
  name: string
  need: string
  rules: readonly InterfaceRule[]
}

const RULE_GRACEFUL_DEGRADATION: InterfaceRule = { id: 6, name: 'graceful degradation', check: 'when one data source failed, the rest of the page still shows its data and only the failed part says it failed; no whole-page error for one source' }
const RULE_VACUOUSLY_TRUE: InterfaceRule = { id: 12, name: 'vacuously true', check: 'every summary shows the count it covers ("0 checks ran", "5 of 5"); a zero count never uses the success style' }
const RULE_PROGRESSIVE_DISCLOSURE: InterfaceRule = { id: 7, name: 'progressive disclosure', check: 'the default view shows the few controls most people need and tucks the rest behind a "More" or detail view' }
const RULE_INFORMATION_SCENT: InterfaceRule = { id: 8, name: 'information scent', check: 'every button and label names its result as verb plus object ("Merge PR", "Start story"), never "Submit", "OK" or a category word' }
const RULE_IMPACT_FRAME: InterfaceRule = { id: 3, name: 'impact frame', check: "one style that breaks the page's pattern (inverted band, bold border) appears only for a real emergency, never for routine states" }
const RULE_PERCEIVED_LATENCY: InterfaceRule = { id: 4, name: 'perceived latency', check: 'a loading state shows placeholders shaped like the coming content, never a blank area with a lone spinner' }

/** The five judges, in report order. #2760 and #2761 read their scores by `id`. */
export const PERSONAS: readonly Persona[] = [
  { id: 'james-phone', name: ownerName() + ' on his phone between meetings', need: 'sees in two seconds which rows need him, and can press a button one-handed without a mis-tap', rules: [RULE_GRACEFUL_DEGRADATION] },
  { id: 'wall-display', name: 'a glanceable wall display read from across a room', need: 'reads state from about three metres away: large type, strong contrast, no detail that needs leaning in', rules: [RULE_VACUOUSLY_TRUE] },
  { id: 'new-t3-user', name: 'a new T3 user who has never seen this page', need: 'understands what each row, chip and button means without documentation, and knows the next action', rules: [RULE_PROGRESSIVE_DISCLOSURE, RULE_INFORMATION_SCENT] },
  { id: 'accessibility-reviewer', name: 'an accessibility reviewer', need: 'text contrast of at least 4.5:1, touch targets of at least 44 px, and no meaning carried by colour alone', rules: [] },
  { id: 'visual-designer', name: 'a visual designer', need: 'consistent spacing and type scale, a clear hierarchy, aligned edges and a restrained palette', rules: [RULE_IMPACT_FRAME, RULE_PERCEIVED_LATENCY] },
]

/** A box on the screenshot as fractions of its width and height: `x` and `y` are the top-left corner, all four in 0 to 1. */
interface Region {
  x: number
  y: number
  width: number
  height: number
}

interface Finding {
  region: Region
  note: string
}

/** One persona's reading of one screenshot. */
export interface Verdict {
  /** An integer from 1 (fails the persona's need) to 10 (meets it fully). */
  score: number
  findings: Finding[]
}

/** The brief one persona reads for one screenshot. The screenshot travels as an absolute path the judge command reads. */
export function judgePrompt(persona: Persona, imagePath: string): string {
  const rules = persona.rules.length === 0 ? [] : [
    'Also judge these interface rules. Score them as part of your one score, and give a finding for each rule the screenshot breaks:',
    ...persona.rules.map((r) => `Rule ${r.id}, ${r.name}: ${r.check}`),
    '',
  ]
  return [
    `You are ${persona.name}. You judge a screenshot of a docketship screen (the work picker page or the wall frame dashboard) by one need: ${persona.need}.`,
    '',
    `Read the screenshot at ${imagePath} and judge only what it shows.`,
    '',
    ...rules,
    'Reply with one JSON object and nothing else:',
    '{"score": <integer from 1 to 10>, "findings": [{"region": {"x": <0 to 1>, "y": <0 to 1>, "width": <0 to 1>, "height": <0 to 1>}, "note": "<what is wrong or right there, in one sentence>"}]}',
    '',
    'Scale: 1 fails your need, 5 half meets it, 10 meets it fully.',
    'Each region is a box on the screenshot as fractions of its width and height, with x and y at its top-left corner; x + width and y + height are at most 1.',
    'Give at least one finding and tie every finding to the region it is about. Name the concrete element and what it does wrong.',
  ].join('\n')
}

const isUnit = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
/** Floating-point slack for a box that touches the far edge (0.7 + 0.3). */
const EDGE = 1e-9

function parseFinding(value: unknown, index: number): Finding {
  if (typeof value !== 'object' || value === null) throw new Error(`finding ${index} is not an object`)
  const { region, note } = value as { region?: unknown; note?: unknown }
  if (typeof note !== 'string' || note.trim() === '') throw new Error(`finding ${index} has no note`)
  if (typeof region !== 'object' || region === null) throw new Error(`finding ${index} has no region`)
  const { x, y, width, height } = region as Record<string, unknown>
  if (!isUnit(x) || !isUnit(y) || !isUnit(width) || !isUnit(height)) throw new Error(`finding ${index} has a region value outside 0 to 1`)
  if (width === 0 || height === 0 || x + width > 1 + EDGE || y + height > 1 + EDGE) throw new Error(`finding ${index} has a region off the screenshot`)
  return { region: { x, y, width, height }, note: note.trim() }
}

/** Reads one persona's reply. A reply that is not JSON, has a score outside the integers 1 to 10, or has no finding with a valid region throws; a judge that cannot be read scores nothing. */
export function parseVerdict(raw: string): Verdict {
  const body = /```(?:json)?\s*([\s\S]*?)```/.exec(raw)?.[1] ?? raw
  let parsed: unknown
  try {
    parsed = JSON.parse(body.trim())
  } catch {
    throw new Error('the reply was not JSON')
  }
  if (typeof parsed !== 'object' || parsed === null) throw new Error('the reply was not an object')
  const { score, findings } = parsed as { score?: unknown; findings?: unknown }
  if (typeof score !== 'number' || !Number.isInteger(score) || score < 1 || score > 10) throw new Error('the score was not an integer from 1 to 10')
  if (!Array.isArray(findings) || findings.length === 0) throw new Error('the reply had no findings')
  return { score, findings: findings.map(parseFinding) }
}

interface PersonaScore {
  id: string
  name: string
  score: number
  findings: Finding[]
}

/** The JSON report `docketship design judge` writes for one screenshot. */
export interface ScreenshotReport {
  /** The PNG's file name in the judged directory. */
  screenshot: string
  /** The mean of the five scores, to two decimals. */
  mean: number
  personas: PersonaScore[]
}

export function buildReport(screenshot: string, results: ReadonlyArray<{ persona: Persona; verdict: Verdict }>): ScreenshotReport {
  const total = results.reduce((sum, r) => sum + r.verdict.score, 0)
  return {
    screenshot,
    mean: Math.round((total / results.length) * 100) / 100,
    personas: results.map(({ persona, verdict }) => ({ id: persona.id, name: persona.name, score: verdict.score, findings: verdict.findings })),
  }
}
