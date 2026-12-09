import { storyKeyOf, type SubjectKey } from '../../../../src/core/model.js'

const REF = '(?:[\\w.-]+\\/[\\w.-]+)?#\\d+'
/** `refs #2`, `Ref: #2`, `Refs #2, #3 and o/r#4`: GitHub's own closing list never holds these, so the PR names the story without closing it. */
const REFS_CLAUSE = new RegExp(`\\brefs?\\b:?\\s+${REF}(?:\\s*(?:,|and)\\s*${REF})*`, 'gi')
const ONE_REF = /([\w.-]+\/[\w.-]+)?#(\d+)/g

/** An issue a PR body names with `refs`: a bare `#N` is a number in the PR's own repo; `owner/repo#N` names that repo. */
export function refsIn(body: string, prRepo: string): Array<{ repo: string; number: number }> {
  const seen = new Map<string, { repo: string; number: number }>()
  for (const clause of body.matchAll(REFS_CLAUSE)) {
    for (const ref of clause[0].matchAll(ONE_REF)) {
      const repo = ref[1] ?? prRepo
      seen.set(`${repo.toLowerCase()}#${ref[2]}`, { repo, number: Number(ref[2]) })
    }
  }
  return [...seen.values()]
}

/** docketship#3074: the story keys a PR body names with `refs #N`. */
export const storyKeysRefsIn = (body: string, prRepo: string): SubjectKey[] => refsIn(body, prRepo).map((ref) => storyKeyOf(ref.repo, ref.number))
