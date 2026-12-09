// PageRow builders for the page's data-layer tests (story #315). A row's presentation comes from the core's own `present`, so a
// test walks the same sections, labels and actions the bridge serves.
import { DEFAULT_REPO_POLICY, type Facts, type PresentAnnotations, type RowState, type SubjectKind } from '../../src/core/model.js'
import { present } from '../../src/core/present.js'
import type { PageHealth, PageRow } from '../../src/core/page-rows-types.js'

const quiet: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }

export const ready: RowState = { kind: 'idle', facts: { kind: 'ready' }, t3: 'ok' }

const idle = (facts: Facts): RowState => ({ kind: 'idle', facts, t3: 'ok' })

/** A thread is working on the row: section running. */
export const working: RowState = { kind: 'busy', work: { kind: 'working', thread: { threadId: 'dk.abc.1' }, lastActivityAt: 't' }, facts: { kind: 'ready' } }
/** The row waits on another issue: section waiting. */
export const waiting: RowState = idle({ kind: 'blocked', refs: ['o/r#98'] })
/** The row is closed: section done. */
export const finished: RowState = idle({ kind: 'closed', how: 'done', reviewItems: [] })
/** The row needs James: section needs-you, subsection `need`. */
export const needs = (need: 'approve' | 'activate' | 'answer' | 'review' | 'define' | 'repro' | 'verify' | 'stopped'): RowState => idle({ kind: 'needs-owner', need, detail: `detail-${need}` })

const keyOf = (kind: SubjectKind, n: number): string => (kind === 'env' ? `env:o/r@branch-${n}` : `${kind}:o/r#${n}`)

export interface RowSpec {
  n?: number
  kind?: SubjectKind
  state?: RowState
  annotations?: Partial<PresentAnnotations>
  over?: Partial<PageRow>
}

/** A PageRow whose `presentation` is `present(state, annotations)`; `over` replaces any field after that. */
export function makeRow({ n = 1, kind = 'story', state = ready, annotations = {}, over = {} }: RowSpec = {}): PageRow {
  const merged = { ...quiet, ...annotations }
  return {
    key: keyOf(kind, n),
    kind,
    repo: 'o/r',
    title: `Row ${n}`,
    url: `https://github.com/o/r/issues/${n}`,
    state,
    presentation: present(state, merged, DEFAULT_REPO_POLICY, { kind, epic: kind === 'story', closesIssue: kind === 'pr' }),
    annotations: merged,
    hidden: false,
    project: '/p',
    number: kind === 'env' ? 0 : n,
    epic: null,
    blockedBy: [],
    filedAt: '2026-10-01T00:00:00.000Z',
    updatedAt: kind === 'story' || kind === 'epic' ? '2026-10-02T00:00:00.000Z' : null,
    labels: [],
    labelColors: {},
    ladderId: null,
    epicCode: null,
    about: null,
    goal: null,
    why: null,
    reviewScreenshotUrl: null,
    closes: [],
    waitingOn: null,
    fixNote: null,
    threadUrl: null,
    threadMachine: null,
    launchEnvironmentId: null,
    threadNote: null,
    threadStartedAt: null,
    lagging: false,
    questions: [],
    children: [],
    headSha: null,
    ...over,
  }
}

export const makeHealth = (over: Partial<PageHealth> = {}): PageHealth => ({
  github: null,
  t3: [],
  asOf: '2026-10-09T12:00:00.000Z',
  environments: [],
  tier: {},
  buildError: null,
  unreachable: [],
  environmentLabels: {},
  down: [],
  autoMergeNoPrRows: [],
  relay: null,
  store: null,
  ...over,
})
