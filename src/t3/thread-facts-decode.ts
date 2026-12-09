import { ThreadFactsSchema, type ThreadFacts } from '../core/model.js'

/** One zod issue, as far as a warn line needs it. */
interface ThreadFactsIssue {
  path: PropertyKey[]
  message: string
}

/** `value` as ThreadFacts, or null after `rejected` hears every issue that failed it. */
export function decodeThreadFacts(value: unknown, rejected: (issues: readonly ThreadFactsIssue[]) => void): ThreadFacts | null {
  const parsed = ThreadFactsSchema.safeParse(value)
  if (parsed.success) return parsed.data
  rejected(parsed.error.issues)
  return null
}
