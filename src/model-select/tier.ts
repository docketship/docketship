import { TIERS, type Tier } from './types.js'

/** The `Triage:` line in a story body: Trivial -> menial, Standard -> daily, Complex -> deep, none -> daily. */
export function tierFromTriage(body: string): Tier {
  const match = /^\s*(?:[-*]\s*)?\**Triage:?\**:?\s*\**\s*(Trivial|Standard|Complex)\b/im.exec(body)
  switch (match?.[1]?.toLowerCase()) {
    case 'trivial':
      return 'menial'
    case 'complex':
      return 'deep'
    default:
      return 'daily'
  }
}

export interface JevDeps {
  apiKey: string
  fetch: typeof fetch
  /** Milliseconds before the request is abandoned. */
  timeoutMs?: number
}

const ENDPOINT = 'https://api.typesafe.ai/v1/systemone'

// The deep tier runs Opus at xhigh, so it must stay rare: about 1 pick in 15, not 1 in 3. Jev called
// every large, well-specified refactor deep under the first wording; the criteria now reserve deep for
// work whose approach the issue leaves open, and say plainly that written steps make a big change daily.
const CRITERIA: Record<Tier, string> = {
  menial: 'Mechanical or tiny work: a rename, a typo, a one-line config change, a doc edit, a stub.',
  daily:
    'Ordinary engineering, including large but well-specified work: feature or bug work in known code, multi-file changes, cross-cutting refactors, migrations and test suites whose steps or acceptance criteria are already written.',
  deep: 'Hard work whose approach is not settled: an unclear root cause needing open-ended investigation, a design with real tradeoffs the issue leaves open, or concurrency or migration work with no stated plan. Large, well-specified work with a written step list is daily.',
}

/** The question Jev answers; the base rate is stated so the classifier does not treat every big change as deep. */
const INSTRUCTIONS = 'How much model capability does this software issue need? Most issues need daily or menial; choose deep only when the issue itself leaves the approach open.'

/** TypeSafe Jev's Choice over the three tiers. Throws on a non-200 response or an answer outside the tiers. */
export async function tierFromJev(deps: JevDeps, issue: { title: string; body: string }): Promise<Tier> {
  const res = await deps.fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${deps.apiKey}` },
    body: JSON.stringify({
      model: 'jev-latest',
      state: `Title: ${issue.title}\n\n${issue.body}`,
      questions: { tier: { type: 'choice', instructions: INSTRUCTIONS, criteria: CRITERIA } },
    }),
    signal: AbortSignal.timeout(deps.timeoutMs ?? 10_000),
  })
  if (!res.ok) throw new Error(`TypeSafe answered ${res.status}`)
  const json = (await res.json()) as { answers?: { tier?: { choice?: unknown } } }
  const choice = json.answers?.tier?.choice
  const tier = TIERS.find((t) => t === choice)
  if (tier === undefined) throw new Error(`TypeSafe answered choice ${JSON.stringify(choice)}`)
  return tier
}
