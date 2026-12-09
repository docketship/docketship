// docketship#2349: the review standard a repo names and the machine-readable findings block a review thread posts.
import { describe, expect, it } from 'vitest'
import { DEFAULT_REVIEW_STANDARD, REVIEW_BLOCK_MARKER, latestReviewBlock, parseReviewBlock, parseReviewStandard, reviewOf } from '../../../src/core/review-standard.js'

const SHA = 'a'.repeat(40)
const block = (findings: unknown[], over: Record<string, unknown> = {}): string =>
  `Review notes.\n\n<!-- ${REVIEW_BLOCK_MARKER} ${JSON.stringify({ procedure: 'moscow', sha: SHA, findings, ...over })} -->\n`

describe('parseReviewStandard', () => {
  it('reads an absent setting as the MoSCoW procedure with M and S required', () => {
    expect(parseReviewStandard(undefined)).toEqual({ ok: true, standard: { procedure: 'moscow', required: ['M', 'S'] } })
    expect(DEFAULT_REVIEW_STANDARD).toEqual({ procedure: 'moscow', required: ['M', 'S'] })
  })

  it.each([
    [['M'], ['M']],
    [['M', 'S'], ['M', 'S']],
    [['M', 'S', 'C'], ['M', 'S', 'C']],
    ['M,S,C', ['M', 'S', 'C']],
    [['m', 's'], ['M', 'S']],
  ])('takes %j as the MoSCoW buckets %j', (required, expected) => {
    expect(parseReviewStandard({ procedure: 'moscow', required })).toEqual({ ok: true, standard: { procedure: 'moscow', required: expected } })
  })

  it('defaults a MoSCoW standard that names no buckets to M and S', () => {
    expect(parseReviewStandard({ procedure: 'moscow' })).toEqual({ ok: true, standard: { procedure: 'moscow', required: ['M', 'S'] } })
  })

  it.each([[['S']], [['M', 'C']], [['W']], [['M', 'S', 'C', 'W']], [[]]])('rejects the MoSCoW buckets %j (they must be M, M+S or M+S+C)', (required) => {
    const result = parseReviewStandard({ procedure: 'moscow', required })
    expect(result.ok).toBe(false)
  })

  it('takes the severities an adversarial review names in its own terms', () => {
    expect(parseReviewStandard({ procedure: 'adversarial', required: ['critical', 'high'] })).toEqual({ ok: true, standard: { procedure: 'adversarial', required: ['critical', 'high'] } })
    expect(parseReviewStandard({ procedure: 'tidy-review', required: 'strongly-recommended' })).toEqual({ ok: true, standard: { procedure: 'tidy-review', required: ['strongly-recommended'] } })
  })

  it('rejects a procedure other than MoSCoW that names no severities, since it has no default set', () => {
    const result = parseReviewStandard({ procedure: 'adversarial' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('adversarial')
  })

  it('rejects a standard that is not an object', () => {
    expect(parseReviewStandard('moscow').ok).toBe(false)
    expect(parseReviewStandard(7).ok).toBe(false)
  })
})

describe('parseReviewBlock', () => {
  it('finds the block in a comment and returns its sha and findings', () => {
    const text = block([{ id: 'f1', level: 'M', title: 'null deref', disposition: { kind: 'fixed' } }])
    expect(parseReviewBlock(text)).toEqual({
      ok: true,
      block: { procedure: 'moscow', sha: SHA, findings: [{ id: 'f1', level: 'M', title: 'null deref', disposition: { kind: 'fixed' } }] },
    })
  })

  it('reports a comment with no block', () => {
    expect(parseReviewBlock('looks fine to me')).toEqual({ ok: false, error: 'no docketship:review block' })
  })

  it('reports a block whose JSON does not parse', () => {
    const result = parseReviewBlock(`<!-- ${REVIEW_BLOCK_MARKER} {nope} -->`)
    expect(result.ok).toBe(false)
  })

  it('reports a finding with no level', () => {
    expect(parseReviewBlock(block([{ id: 'f1', title: 'x' }])).ok).toBe(false)
  })

  it('reports an issue disposition with no ref and a won\'t disposition with no reason', () => {
    expect(parseReviewBlock(block([{ id: 'f1', level: 'M', title: 'x', disposition: { kind: 'issue' } }])).ok).toBe(false)
    expect(parseReviewBlock(block([{ id: 'f1', level: 'M', title: 'x', disposition: { kind: 'wont', reason: ' ' } }])).ok).toBe(false)
  })

  it('reads the last block when a comment holds two', () => {
    const first = block([{ id: 'f1', level: 'M', title: 'x' }])
    const second = block([{ id: 'f1', level: 'M', title: 'x', disposition: { kind: 'fixed' } }])
    const parsed = parseReviewBlock(`${first}\n${second}`)
    expect(parsed.ok && parsed.block.findings[0]?.disposition).toEqual({ kind: 'fixed' })
  })

})

describe('reviewOf', () => {
  const standard = { procedure: 'moscow', required: ['M', 'S'] }
  const parsed = (findings: unknown[], over: Record<string, unknown> = {}) => {
    const result = parseReviewBlock(block(findings, over))
    if (!result.ok) throw new Error(result.error)
    return result.block
  }

  it('is pending when no review block was recorded', () => {
    expect(reviewOf(null, standard, SHA)).toEqual({ kind: 'pending' })
  })

  it('is stale when the block names an older head sha', () => {
    expect(reviewOf(parsed([]), standard, 'b'.repeat(40))).toEqual({ kind: 'stale' })
  })

  it('is stale when the block names another procedure than the repo standard', () => {
    expect(reviewOf(parsed([], { procedure: 'adversarial' }), standard, SHA)).toEqual({ kind: 'stale' })
  })

  it('is reviewed when no finding is in the required set', () => {
    expect(reviewOf(parsed([]), standard, SHA)).toEqual({ kind: 'reviewed' })
  })

  it('holds the PR on a required finding with no disposition and lists it', () => {
    const open = { id: 'f2', level: 'S', title: 'missing test' }
    const result = reviewOf(parsed([{ id: 'f1', level: 'M', title: 'a', disposition: { kind: 'fixed' } }, open]), standard, SHA)
    expect(result).toEqual({ kind: 'open', open: [open] })
  })

  it('accepts fixed, filed-as-issue and won\'t-with-reason as dispositions', () => {
    const findings = [
      { id: 'f1', level: 'M', title: 'a', disposition: { kind: 'fixed' } },
      { id: 'f2', level: 'S', title: 'b', disposition: { kind: 'issue', ref: '#9' } },
      { id: 'f3', level: 'S', title: 'c', disposition: { kind: 'wont', reason: 'out of scope per the Won\'t list' } },
    ]
    expect(reviewOf(parsed(findings), standard, SHA)).toEqual({ kind: 'reviewed' })
  })

  it('ignores an open finding outside the required set', () => {
    expect(reviewOf(parsed([{ id: 'f1', level: 'C', title: 'rename' }, { id: 'f2', level: 'W', title: 'later' }]), standard, SHA)).toEqual({ kind: 'reviewed' })
    expect(reviewOf(parsed([{ id: 'f1', level: 'S', title: 'x' }]), { procedure: 'moscow', required: ['M'] }, SHA)).toEqual({ kind: 'reviewed' })
  })

  it('reads an adversarial standard in the procedure\'s own severities, ignoring case', () => {
    const adversarial = { procedure: 'adversarial', required: ['critical', 'high'] }
    const found = parsed([{ id: 'f1', level: 'High', title: 'x' }, { id: 'f2', level: 'low', title: 'y' }], { procedure: 'adversarial' })
    expect(reviewOf(found, adversarial, SHA)).toEqual({ kind: 'open', open: [{ id: 'f1', level: 'High', title: 'x' }] })
  })
})

describe('latestReviewBlock', () => {
  it('returns the block of the last comment that holds a valid one', () => {
    const early = block([{ id: 'f1', level: 'M', title: 'x' }])
    const late = block([{ id: 'f1', level: 'M', title: 'x', disposition: { kind: 'fixed' } }])
    expect(latestReviewBlock([early, 'noise', late, '<!-- docketship:review {bad} -->'])?.findings[0]?.disposition).toEqual({ kind: 'fixed' })
  })

  it('returns null when no comment holds a block', () => {
    expect(latestReviewBlock(['a', 'b'])).toBeNull()
    expect(latestReviewBlock([])).toBeNull()
  })
})
