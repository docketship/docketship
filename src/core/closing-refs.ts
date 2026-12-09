import { z } from 'zod'

/**
 * One entry of `gh pr view --json closingIssuesReferences`. GitHub names the repository of each entry, and a PR can close an issue in
 * another repository, so the number alone does not identify an issue of the PR's repo (docketship#4377).
 */
export const ClosingRefSchema = z.object({
  number: z.number().int(),
  repository: z.object({ name: z.string(), owner: z.object({ login: z.string() }) }).optional(),
})
type ClosingRef = z.infer<typeof ClosingRefSchema>

/** The numbers of the entries that name `repo` (`owner/name`, any case). An entry with no repository counts as `repo`, as `gh` always sends one. */
export function sameRepoNumbers(refs: readonly ClosingRef[], repo: string): number[] {
  const want = repo.toLowerCase()
  return refs.filter((ref) => ref.repository === undefined || `${ref.repository.owner.login}/${ref.repository.name}`.toLowerCase() === want).map((ref) => ref.number)
}
