import { z } from 'zod'

// docketship#2349: what a repo's `afterPr: ai-review` waits for. The review standard names a procedure and the finding levels that must be
// resolved before a PR counts as reviewed. The review thread reports in a machine-readable block; `reviewOf` reads it against the standard.

/** The procedure a repo gets when `review_standard` is absent or names none. */
const MOSCOW = 'moscow'

/** The MoSCoW buckets a review may require, in the only prefixes allowed: `M`, `M,S` or `M,S,C`. */
const MOSCOW_BUCKETS = ['M', 'S', 'C'] as const

export interface ReviewStandard {
  /** The review procedure's name. `moscow` takes the buckets `M`, `S`, `C`; any other name takes the severities it uses itself. */
  procedure: string
  /** The finding levels that must carry a disposition before the PR counts as reviewed. MoSCoW buckets are upper case; any other procedure's severities are lower case. */
  required: string[]
}

/** MoSCoW with `M` and `S` required: the standard of a repo that sets none. */
export const DEFAULT_REVIEW_STANDARD: ReviewStandard = { procedure: MOSCOW, required: ['M', 'S'] }

type ReviewStandardResult = { ok: true; standard: ReviewStandard } | { ok: false; error: string }

const fail = (error: string): ReviewStandardResult => ({ ok: false, error })

/** A level list as an array: `['M', 'S']` or the string `M,S`. Null for any other value. */
function levelsOf(value: unknown): string[] | null {
  const raw = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : null
  if (raw === null || !raw.every((item) => typeof item === 'string')) return null
  return (raw as string[]).map((item) => item.trim()).filter((item) => item.length > 0)
}

/**
 * Reads a repo's `review_standard` value. Absent reads {@link DEFAULT_REVIEW_STANDARD}. A MoSCoW standard names `M`, `M,S` or `M,S,C` (default
 * `M,S`); any other procedure has no default set and must name its own severities.
 */
export function parseReviewStandard(value: unknown): ReviewStandardResult {
  if (value === undefined || value === null) return { ok: true, standard: { ...DEFAULT_REVIEW_STANDARD, required: [...DEFAULT_REVIEW_STANDARD.required] } }
  if (typeof value !== 'object' || Array.isArray(value)) return fail('review_standard must be an object { procedure, required }')
  const { procedure: rawProcedure, required: rawRequired } = value as { procedure?: unknown; required?: unknown }
  if (rawProcedure !== undefined && (typeof rawProcedure !== 'string' || rawProcedure.trim().length === 0)) return fail('review_standard.procedure must be a non-empty string')
  const procedure = (rawProcedure === undefined ? MOSCOW : (rawProcedure as string).trim()).toLowerCase()
  const levels = rawRequired === undefined ? undefined : levelsOf(rawRequired)
  if (levels === null) return fail('review_standard.required must be an array of strings or a comma-separated string')
  if (procedure === MOSCOW) {
    if (levels === undefined) return { ok: true, standard: { procedure, required: ['M', 'S'] } }
    const buckets = levels.map((level) => level.toUpperCase())
    const prefix = MOSCOW_BUCKETS.slice(0, buckets.length)
    if (buckets.length === 0 || buckets.some((bucket, index) => bucket !== prefix[index])) return fail(`review_standard.required for moscow must be M, M,S or M,S,C, got ${JSON.stringify(rawRequired)}`)
    return { ok: true, standard: { procedure, required: buckets } }
  }
  if (levels === undefined || levels.length === 0) return fail(`review_standard.required must name the severities of the ${procedure} procedure that must be resolved`)
  return { ok: true, standard: { procedure, required: levels.map((level) => level.toLowerCase()) } }
}

/** The marker that opens a findings block in a PR comment: `<!-- docketship:review {json} -->`. */
export const REVIEW_BLOCK_MARKER = 'docketship:review'

const DispositionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fixed') }).strict(),
  z.object({ kind: z.literal('issue'), ref: z.string().trim().min(1) }).strict(),
  z.object({ kind: z.literal('wont'), reason: z.string().trim().min(1) }).strict(),
])

const FindingSchema = z.object({ id: z.string().min(1), level: z.string().trim().min(1), title: z.string().min(1), disposition: DispositionSchema.optional() }).strict()
type ReviewFinding = z.infer<typeof FindingSchema>

const BlockSchema = z.object({ procedure: z.string().trim().min(1), sha: z.string().min(1), findings: z.array(FindingSchema) }).strict()
export interface ReviewBlock {
  procedure: string
  /** The head sha the review read. A later push voids the block. */
  sha: string
  findings: ReviewFinding[]
}

type ReviewBlockResult = { ok: true; block: ReviewBlock } | { ok: false; error: string }

const BLOCK_PATTERN = new RegExp(`<!--\\s*${REVIEW_BLOCK_MARKER}\\s+([\\s\\S]*?)\\s*-->`, 'g')

/** The findings block in a comment's text. A comment with several blocks reads its last one. */
export function parseReviewBlock(text: string): ReviewBlockResult {
  const matches = [...text.matchAll(BLOCK_PATTERN)]
  const last = matches[matches.length - 1]
  if (last?.[1] === undefined) return { ok: false, error: `no ${REVIEW_BLOCK_MARKER} block` }
  let json: unknown
  try {
    json = JSON.parse(last[1])
  } catch (error) {
    return { ok: false, error: `${REVIEW_BLOCK_MARKER} block is not JSON: ${error instanceof Error ? error.message : String(error)}` }
  }
  const parsed = BlockSchema.safeParse(json)
  if (!parsed.success) return { ok: false, error: `${REVIEW_BLOCK_MARKER} block: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'block'}: ${i.message}`).join('; ')}` }
  return { ok: true, block: parsed.data }
}

/**
 * Where a PR stands against its repo's standard. `pending`: no review recorded. `stale`: the recorded review read another head sha or
 * followed another procedure. `open`: findings in the required set still have no disposition. `reviewed`: every required finding has one;
 * a finding outside the required set never holds the PR.
 */
type ReviewOutcome = { kind: 'pending' } | { kind: 'stale' } | { kind: 'open'; open: ReviewFinding[] } | { kind: 'reviewed' }

export function reviewOf(block: ReviewBlock | null, standard: ReviewStandard, headSha: string | null): ReviewOutcome {
  if (block === null) return { kind: 'pending' }
  if (headSha === null || block.sha !== headSha || block.procedure.toLowerCase() !== standard.procedure.toLowerCase()) return { kind: 'stale' }
  const required = new Set(standard.required.map((level) => level.toLowerCase()))
  const open = block.findings.filter((finding) => required.has(finding.level.toLowerCase()) && finding.disposition === undefined)
  return open.length === 0 ? { kind: 'reviewed' } : { kind: 'open', open }
}

/** The findings block of the newest comment that holds a valid one (`comments` run oldest to newest, as the PR read returns them), or null. A comment whose block does not parse is skipped. */
export function latestReviewBlock(comments: readonly string[]): ReviewBlock | null {
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const parsed = parseReviewBlock(comments[index] ?? '')
    if (parsed.ok) return parsed.block
  }
  return null
}
