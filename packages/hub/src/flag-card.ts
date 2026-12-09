// The Flag button on a needs card (the owner, 2026-11-13): a card that rendered wrong files one GitHub issue in docketship/docketship (so a bug-fix thread can find the source field or
// generator step that produced it) and hides the card until the row's source content changes.
// Hiding is keyed by the row key and a hash of the card's source fields (`flagHashOf`). The key and hash live in the shared `flagged` record set, so a reload and every device read the same marks.
import { createHash } from 'node:crypto'
import { needsVerdict } from '../../../src/core/needs-matrix.ts'
import type { AttentionRow } from '../../../src/core/attention.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { currentThreadIdOf } from './rows/page-rows.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import { ownRepo } from '../../../src/core/own-repo.ts'
import { FLAGGED_CARDS_EPIC } from '../../../src/github-writes/story-epics.ts'
import { ensureEpic, fileStory } from '../../../src/github-writes/story-file.ts'

/** The labels each issue carries; `flagged-card` is created when the repo lacks it, and the issue keeps `bug` alone when that fails. */
const FLAG_LABELS = ['bug', 'flagged-card'] as const
const FLAG_SET = 'flagged'
const TITLE_QUESTION_MAX = 80

/** The shared set of flagged cards: `{ [row key]: { hash, at } }`. */
export interface FlaggedCards {
  /** Each flagged row's source hash, by row key. */
  hashes(): Promise<Readonly<Record<string, string>>>
  /** Marks the row flagged at this hash, replacing an earlier mark. */
  flag(key: string, hash: string, at: string): Promise<void>
}

/** The record set `createFlaggedCards` writes; a hub store scopes its writes to this name (`writableSets(store, [FLAGGED_SET])`). */
export const FLAGGED_SET = FLAG_SET

export const createFlaggedCards = (store: StateStore): FlaggedCards => ({
  async hashes() {
    const records = await store.getAllRecords(FLAG_SET)
    const out: Record<string, string> = {}
    for (const [key, record] of Object.entries(records)) {
      if (typeof record === 'object' && record !== null && 'hash' in record && typeof record.hash === 'string') out[key] = record.hash
    }
    return out
  },
  async flag(key, hash, at) {
    await store.putRecords(FLAG_SET, { [key]: { hash, at } })
  },
})

/** A JSON text with object keys in sorted order, so one value always hashes to one string. */
const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** The row's own fields the card was built from. The decision's `facts` (CI state, ages) are left out: they move with the clock and the checks, not with the card's source text. */
const cardSourceOf = (row: PageRow): Record<string, unknown> => {
  const { facts: _facts, ...decision } = row.presentation.decision ?? {}
  return {
    key: row.key,
    repo: row.repo,
    kind: row.kind,
    number: row.number,
    url: row.url,
    threadId: currentThreadIdOf(row),
    threadUrl: row.threadUrl,
    title: row.title,
    section: row.presentation.section,
    need: row.presentation.need ?? null,
    label: row.presentation.label,
    primary: row.presentation.primary ?? null,
    why: row.why,
    questions: row.questions,
    decision: row.presentation.decision === undefined ? null : decision,
  }
}

/** The hash a flag stores: it changes when the card's source content changes, and the row shows again. */
export const flagHashOf = (row: PageRow): string => createHash('sha256').update(stable(cardSourceOf(row))).digest('hex')

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`)

/** `Flagged card: <repo>#<n> <short question>`; the question is cut near 80 characters. */
const flagTitleOf = (row: PageRow): string => {
  const question = oneLine(row.presentation.decision?.question ?? row.presentation.label ?? row.title)
  const ref = row.number === 0 ? row.key : `${row.repo}#${row.number}`
  return `Flagged card: ${ref} ${cut(question, TITLE_QUESTION_MAX)}`
}

/** A fenced block whose fence is longer than any backtick run inside the text, so card text cannot close it early. */
const fenced = (info: string, text: string): string => {
  const runs = text.match(/`+/g) ?? []
  const fence = '`'.repeat(Math.max(3, ...runs.map((r) => r.length + 1)))
  return `${fence}${info}\n${text}\n${fence}`
}

export interface FlagIssueInput {
  /** The owner's one-line note about what is wrong; empty when none. */
  note: string
  /** The card's `innerText` as the page showed it. */
  cardText: string
  /** The bucket the page showed the card in; absent when the client sent none. */
  bucket?: string | undefined
  buildId: string | undefined
  at: string
}

/** The needs-matrix rule and bucket the hub computes for the row (no order views, so a blocked-by count of zero). */
const verdictOf = (row: PageRow): { bucket: string; rule: string } => {
  try {
    const verdict = needsVerdict(row as unknown as AttentionRow, {})
    return { bucket: verdict.bucket, rule: verdict.rule }
  } catch {
    return { bucket: 'unknown', rule: 'unknown' }
  }
}

/** The issue body: a plain sentence, the owner's note, the card text, the row's source as JSON, the build and the time, then a Done when line. */
const flagBodyOf = (row: PageRow, input: FlagIssueInput): string => {
  const verdict = verdictOf(row)
  const raw = { ...cardSourceOf(row), bucketShown: input.bucket ?? null, bucketComputed: verdict.bucket, needsMatrixRule: verdict.rule }
  return [
    'The owner flagged this needs card as rendered wrong; find which source field or generator step produced it and fix the generator, then re-render the card.',
    '',
    '## What is wrong',
    '',
    input.note.trim() === '' ? '(no note)' : input.note.trim(),
    '',
    '## Card as rendered',
    '',
    fenced('text', input.cardText.trim()),
    '',
    '## Row source',
    '',
    fenced('json', JSON.stringify(raw, null, 2)),
    '',
    `Build: ${input.buildId ?? 'unknown'}`,
    `Flagged at: ${input.at}`,
    '',
    '## Done when',
    '',
    '- [ ] The card for this row re-renders without the flagged defect, and a test pins the generator fix.',
    '',
  ].join('\n')
}

export interface FiledFlag {
  number: number
  url: string
}

/** Files the issue on the hub's `gh` login. `flagged-card` is created first (idempotent); when that fails the issue carries `bug` only. */
export const fileFlagIssue = async (gh: Pick<GitHubPort, 'run'>, row: PageRow, input: FlagIssueInput): Promise<FiledFlag> => {
  let labels: readonly string[] = FLAG_LABELS
  try {
    await gh.run(['label', 'create', 'flagged-card', '--repo', ownRepo(), '--force', '--description', 'A needs card the owner flagged as rendered wrong', '--color', 'd93f0b'])
  } catch {
    labels = ['bug']
  }
  // #4312: the flag files through `fileStory`, under the flagged-cards epic, so the story carries an epic and a Related section.
  const repo = ownRepo()
  const parent = await ensureEpic(gh, repo, FLAGGED_CARDS_EPIC)
  return fileStory(gh, { repo, parent, title: flagTitleOf(row), body: flagBodyOf(row, input), labels }, new Date(input.at))
}

/** The optional string field `name` of a request body. */
export const optionalText = (data: unknown, name: string): string | undefined => {
  const value = typeof data === 'object' && data !== null ? (data as Record<string, unknown>)[name] : undefined
  return typeof value === 'string' ? value : undefined
}
