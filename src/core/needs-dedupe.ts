import type { AttentionRow } from './attention.js'
import { isBudgetQuestion } from './decision.js'

// reqts/needs-card-dedupe.md: the owner's queue holds one card per question.

const BUDGET_SPENT = 'docketship stopped spending on this story: its hour budget ran out'

const questionOf = (row: AttentionRow): string => row.presentation.decision?.question ?? ''
const whenOf = (row: AttentionRow): string => row.updatedAt ?? row.filedAt ?? '9'
const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase()

/** The first sentence: up to a `.`, `!` or `?` followed by a space or the end. */
const firstSentence = (text: string): string => /^.*?[.!?](?:\s|$)/s.exec(text)?.[0] ?? text

/** A first sentence that says its question is superseded. One that asks (`Is this superseded?`) or names the act still to do (`close PR 12 as superseded by #14`) is open. */
function saysSuperseded(sentence: string): boolean {
  return /superseded/i.test(sentence) && !sentence.includes('?') && !/^close\b/i.test(sentence.trimStart())
}

/** The question is closed in its own text: it opens with "(Answered" or its first sentence says it is superseded. */
export const closedInText = (question: string): boolean => question.trimStart().startsWith('(Answered') || saysSuperseded(firstSentence(question))

/** The group a row folds into, or null when it stands alone. A budget park groups per repo, any other question by its normalized text. */
function groupOf(row: AttentionRow): string | null {
  const question = questionOf(row)
  if (question.trim() === '') return null
  if (question.startsWith(BUDGET_SPENT) || isBudgetQuestion(question)) return `budget\u0000${row.repo}`
  // A generic hub question ("The thread stopped without saying why…") reads the same on unrelated stories; only a question that names an issue or PR folds.
  if (!/#\d+/.test(question)) return null
  return `question\u0000${normalize(question)}`
}

/**
 * One card per question. Drops a row whose question is closed in its own text, and folds rows that share a question (or a repo's budget parks)
 * into the oldest of them, which lists the others' keys in `also`. `fix` rows pass through. The order of the kept rows is the input's.
 */
export function dedupeNeeds(rows: readonly AttentionRow[]): AttentionRow[] {
  const open = rows.filter((row) => row.presentation.need === 'fix' || !closedInText(questionOf(row)))
  const groups = new Map<string, AttentionRow[]>()
  for (const row of open) {
    const group = row.presentation.need === 'fix' ? null : groupOf(row)
    if (group !== null) groups.set(group, [...(groups.get(group) ?? []), row])
  }
  const kept = new Map<AttentionRow, AttentionRow>()
  const folded = new Set<AttentionRow>()
  for (const members of groups.values()) {
    if (members.length < 2) continue
    const [oldest, ...rest] = [...members].sort((a, b) => whenOf(a).localeCompare(whenOf(b)))
    if (oldest === undefined) continue
    kept.set(oldest, { ...oldest, also: rest.map((r) => r.key ?? '').filter((k) => k !== '') })
    for (const row of rest) folded.add(row)
  }
  return open.filter((row) => !folded.has(row)).map((row) => kept.get(row) ?? row)
}
