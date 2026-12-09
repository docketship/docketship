// The detail of an epic whose stories are all closed, read back by the epic-closure card (`verifyDecision`, src/core/decision.ts). Pure.

import type { IssueRef } from './model.js'

const LISTED = 8

/** `3 stories closed: #2849, #2850, #2851`; past 8 stories the list ends `and N more`. Refs in another repo keep their `owner/repo` prefix. */
export function closedStoriesDetail(children: readonly IssueRef[], repo: string): string {
  const refs = children.map((c) => (c.ref.startsWith(`${repo}#`) ? c.ref.slice(repo.length) : c.ref))
  const shown = refs.slice(0, LISTED).join(', ')
  const more = refs.length > LISTED ? `, and ${refs.length - LISTED} more` : ''
  return `${children.length} ${children.length === 1 ? 'story' : 'stories'} closed: ${shown}${more}`
}
