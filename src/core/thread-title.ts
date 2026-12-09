// The T3 title of a launched thread. Pure.
// The owner, 2026-11-26: T3 held many threads and the owner could not tell which ones wait on an answer from the owner. A thread that asks the owner questions starts its title with what it needs.

/** Launch kinds whose thread asks the owner a question, keyed by the launch spec's branch prefix. */
const OWNER_ASKING: Readonly<Record<string, string>> = {
  answer: 'Answer needed: ',
  review: 'Review needed: ',
}

/** The title T3 shows for a thread: the story title, behind "Answer needed: " or "Review needed: " when the thread asks the owner. */
export const threadTitleFor = (branchPrefix: string | null, storyTitle: string): string => `${branchPrefix === null ? '' : OWNER_ASKING[branchPrefix] ?? ''}${storyTitle}`
