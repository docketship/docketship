import { z } from 'zod'

// REGEX-245: what a Done-when command prints about itself, as a typed claim. A command (or a wrapper around one) prints the marker on its own line:
// <!-- docketship:claim {"kind":"tests-failed","failed":3} -->
// done-check reads the marker first and the legacy printed lines (src/core/legacy-claims.ts) only when a line is no marker.

export const DoneCheckClaimSchema = z.discriminatedUnion('kind', [
  /** The run counted `failed` failing tests (at least one). */
  z.object({ kind: z.literal('tests-failed'), failed: z.number().int().min(1) }),
  /** The shell or pnpm could not find `command`; null when the output names no command. */
  z.object({ kind: z.literal('command-missing'), command: z.string().min(1).nullable() }),
])
export type DoneCheckClaim = z.infer<typeof DoneCheckClaimSchema>

const TAG = 'docketship:claim'

/** The marker line a command prints for `claim`. */
export const claimMarker = (claim: DoneCheckClaim): string => `<!-- ${TAG} ${JSON.stringify(claim)} -->`

/** Whether the line is a claim marker, valid or not. A marker that fails its schema is a claim of nothing; the legacy reader never sees it. */
export function isClaimMarker(line: string): boolean {
  const text = line.trim()
  return text.startsWith('<!--') && text.slice(4).trimStart().startsWith(TAG)
}

/** The claim a marker line carries; null for a line that is no marker, has no JSON, or fails the schema. */
export function claimFromMarker(line: string): DoneCheckClaim | null {
  const text = line.trim()
  if (!isClaimMarker(text) || !text.endsWith('-->')) return null
  const body = text.slice(4, -3).trim().slice(TAG.length)
  try {
    const parsed = DoneCheckClaimSchema.safeParse(JSON.parse(body))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}
