// docketship#4072 (reqts/lessons.md § Curator): the pure half of a settled thread's curator. The model reads a short input and returns a delta (at most three adds and the carried lessons the thread harmed);
// code alone turns the delta into rows. Nothing here reads a clock, the disk or a model.
import { createHash } from 'node:crypto'
import { z } from 'zod'

/** A lesson is one short imperative sentence: 1 to 240 characters on one line. */
const LessonText = z.string().min(1).max(240).refine((text) => !/[\r\n]/.test(text), 'a lesson is one sentence on one line')

const CuratorAddSchema = z.object({
  title: z.string().min(1).max(120),
  text: LessonText,
  /** `owner/repo`, or `*` for a cross-repo lesson. The scope is required: a lesson with no repo has nowhere to be carried. */
  repo: z.string().min(1),
  paths: z.array(z.string().min(1)),
  /** docketship#4223: the id of the shown candidate this add contradicts. Any other value is ignored and the add stays, so no value here fails the reply. */
  supersedes: z.string().nullable().transform((id) => id ?? undefined).optional(),
})
type CuratorAdd = z.infer<typeof CuratorAddSchema>

/** What a curator model call may answer. A reply that fails this schema is treated as a throw: nothing is written. */
export const CuratorReplySchema = z.object({
  add: z.array(CuratorAddSchema).max(3),
  /** Carried lessons the digest shows the thread followed and then corrected. Their counters are #4074's; the curator only names them. */
  harmed: z.array(z.object({ id: z.string().min(1), reason: z.string() })).default([]),
})
export type CuratorReply = z.infer<typeof CuratorReplySchema>

/** What the model reads. It holds no thread id, so two threads with the same digest and facts share one stored reply. */
export interface CuratorInput {
  repo: string
  digest: string
  facts: { reviewComments: string[]; failingChecks: string[] }
  /** The ids and titles of the lessons the thread's brief carried. */
  carried: Array<{ id: string; title: string }>
  /** docketship#4223: the stored lessons that share words with the digest and the PR facts. The model judges contradiction from their text and may name one as an add's `supersedes`. */
  candidates: LessonCandidate[]
}

/** The key of a model call and its stored reply (reqts/lessons.md, Curator step 5): the SHA-256 of the input's JSON with its keys in a fixed order. `candidates` stays out: each insert changes them, and a second thread with the same digest and facts must replay the first reply. */
export function curatorInputHash(input: CuratorInput): string {
  const canonical = { repo: input.repo, digest: input.digest, facts: { reviewComments: input.facts.reviewComments, failingChecks: input.facts.failingChecks }, carried: input.carried.map(({ id, title }) => ({ id, title })) }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

/** The reply with each `supersedes` that names no shown candidate of the add's repo removed. It runs before the reply is stored, so a replay cannot act on an id the model never saw. */
export function keepShownSupersedes(reply: CuratorReply, input: CuratorInput): CuratorReply {
  const shown = new Set(input.candidates.map((candidate) => candidate.id))
  return { ...reply, add: reply.add.map((add) => (add.supersedes !== undefined && add.repo === input.repo && shown.has(add.supersedes) ? add : { ...add, supersedes: undefined })) }
}

/** Whether a thread has anything for the curator to read: a correction or failed call in the digest, a human review comment, or a failing check. */
export function inputIsEmpty(input: Pick<CuratorInput, 'digest' | 'facts'>): boolean {
  return input.digest.trim() === '' && input.facts.reviewComments.length === 0 && input.facts.failingChecks.length === 0
}

const WORD = /[\p{L}\p{N}]+/gu
const words = (text: string): string[] => text.match(WORD) ?? []

/** An FTS5 MATCH expression that finds a row sharing any word with `text`. Every word is quoted, so no word reads as an FTS5 operator. */
export function ftsQuery(text: string): string {
  return [...new Set(words(text))].map((word) => `"${word}"`).join(' OR ')
}

/** Jaccard overlap of the two texts' lowercase word sets, 0 to 1. FTS5 finds the candidates; this scores them, so the score does not move with the size of the table. */
export function similarity(a: string, b: string): number {
  const left = new Set(words(a.toLowerCase()))
  const right = new Set(words(b.toLowerCase()))
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const word of left) if (right.has(word)) shared += 1
  return shared / (left.size + right.size - shared)
}

/** A candidate at or above this score is the same lesson. */
export const DEDUP_SCORE = 0.6

export interface LessonCandidate {
  id: string
  title: string
  text: string
}

/** `supersedes` on a `seen` step is the row the add contradicted: the repeated row `id` is its replacement (docketship#4366). */
type LessonMerge = { kind: 'insert'; add: CuratorAdd } | { kind: 'seen'; id: string; supersedes?: string }

/**
 * reqts/lessons.md, Curator step 4: each add either bumps the `seen` of a same-repo candidate at or above the dedup score, or becomes an insert. `candidatesFor` is the FTS5 lookup. An add that repeats an
 * earlier add of the same reply is dropped. The model never edits a row.
 * docketship#4223: an add that names `supersedes` is not deduped onto the row it replaces, since two opposite sentences can share nearly every word. A row one add replaces is out of the later adds' reach.
 * docketship#4366: an add that is a repeat of a third row bumps that row's `seen` and names the row it contradicts on the step (`supersedes`), so the third row replaces it. A row so replaced is out of the later adds' reach.
 */
export function mergeDeltas(adds: readonly CuratorAdd[], candidatesFor: (add: CuratorAdd) => readonly LessonCandidate[]): LessonMerge[] {
  const merges: LessonMerge[] = []
  const inserted: CuratorAdd[] = []
  const replaced = new Set<string>()
  for (const add of adds) {
    if (inserted.some((earlier) => earlier.repo === add.repo && similarity(earlier.text, add.text) >= DEDUP_SCORE)) continue
    const supersedes = add.supersedes !== undefined && !replaced.has(add.supersedes) ? add.supersedes : undefined
    const hit = candidatesFor(add)
      .filter((candidate) => candidate.id !== supersedes && !replaced.has(candidate.id))
      .map((candidate) => ({ candidate, score: similarity(`${candidate.title} ${candidate.text}`, `${add.title} ${add.text}`), textScore: similarity(candidate.text, add.text) }))
      .filter((scored) => Math.max(scored.score, scored.textScore) >= DEDUP_SCORE)
      .sort((x, y) => Math.max(y.score, y.textScore) - Math.max(x.score, x.textScore) || x.candidate.id.localeCompare(y.candidate.id))[0]
    if (hit !== undefined) {
      if (supersedes !== undefined) replaced.add(supersedes)
      merges.push({ kind: 'seen', id: hit.candidate.id, ...(supersedes === undefined ? {} : { supersedes }) })
      continue
    }
    if (supersedes !== undefined) replaced.add(supersedes)
    inserted.push(add)
    merges.push({ kind: 'insert', add: { ...add, supersedes } })
  }
  return merges
}
