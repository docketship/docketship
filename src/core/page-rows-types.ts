// The wire shapes of the hub's `GET /api/rows` and the page's row events (reqts/picker-page-rows.md, "PageRow"). The page bundle imports this
// file, so it holds types only, with type-only imports (the core model, the relay's health and the store probe's result): no node, zod or runtime code.
import type { LessonState } from './lesson.js'
import type { RelayHealth } from '../github-app/relay-health.js'
import type { EnvSnapshot, IssueRef, Row, SourceProblem, SubjectKey } from './model.js'
import type { StoreHealth } from '../state/store-health.js'

/** The epic a story belongs to, from the epic's own row. */
export interface PageEpicRef {
  key: SubjectKey
  title: string
  url: string
  /** The epic's ladder prefix (`E2`); null or absent when the registry has none. */
  ladderId?: string | null
}

/** docketship#4076: one lesson a thread's brief carried, with its counters now. `state` is the derived state (`promotable` included). `fetchedAt`: when the brief's thread last fetched its text (ISO); null: never. */
interface PageCarriedLesson {
  id: string
  title: string
  helped: number
  harmed: number
  state: LessonState['kind']
  fetchedAt: string | null
}

/** docketship#4076: the brief a story row shows. `thisThread` is false when the brief went to an earlier thread than the one the row holds now. */
export interface PageCarriedLessons {
  thisThread: boolean
  lessons: PageCarriedLesson[]
}

/** A core `Row` plus the display fields the page needs and the core does not hold. */
export interface PageRow extends Row {
  /** STL-14: `kind` of a story or epic row, the same name the row log records as `rowKind`; absent on a PR, env or hand row. */
  rowKind?: 'story' | 'epic'
  /** The registry project path whose tracker repo is `row.repo`; `''` when no registry project tracks it. */
  project: string
  /** The issue or PR number in `key`; 0 for an `env` row. */
  number: number
  epic: PageEpicRef | null
  /** GitHub `blocked_by` edges of a story or epic, deduplicated. */
  blockedBy: IssueRef[]
  /** The issue's or PR's creation time; null for an `env` row. */
  filedAt: string | null
  /** The issue's last update; null for a PR or `env` row. */
  updatedAt: string | null
  /** docketship#4067: when the hub last read GitHub for this card's issue or PR (ISO); absent on a row the hub has not checked. The card head shows it as "checked N min ago". */
  checkedAt?: string
  labels: string[]
  /** Hex color (no `#`) of each label in `labels` that the reader holds a color for. */
  labelColors: Record<string, string>
  /** A story's or epic's id on the ladder (`E2-23`), an epic's prefix (`E2`); null when the registry has none. */
  ladderId: string | null
  /** The short code (`MIRROR`) of a story's epic, or of an epic itself; null when the row has no epic. */
  epicCode: string | null
  /** The opening paragraph of a story's or epic's issue body; null when it has none. */
  about: string | null
  /** The body of the issue's `## Goal` section; null when it has none. */
  goal: string | null
  /** The reason on the issue's `blocked` or `needs-input` marker; null when the marker has none. */
  why: string | null
  /** The last image in the body of the issue's merged PR, shown to a reviewer; null when there is none. */
  reviewScreenshotUrl: string | null
  /** docketship#4076: the lessons the story's brief carried; absent on a row whose briefs carried none, and on a hub with no hub store. */
  carriedLessons?: PageCarriedLessons
  /** `owner/repo#N` of each issue a PR row closes; empty for every other row. */
  closes: string[]
  /** docketship#53: `owner/repo#N` of each issue a PR body names with "refs #N", on a PR row whose `closes` is empty; absent otherwise. */
  refs?: string[]
  /** What a row whose thread ended with a typed `WAITING ON` line waits for; null otherwise. */
  waitingOn: string | null
  /** docketship#1608: why the bridge pressed no Fix on a red PR row that `fixDecisionsOf` skipped (`bridge full 3 of 3`, `3 Fix launches spent`); null for every other row. */
  fixNote: string | null
  /** docketship#2610: `possibly done or obsolete: PR #N` after the hub's `issue-stale` check found a merged PR that changed a file this issue names; absent for every other row. */
  staleNote?: string | null
  threadUrl: string | null
  /** #765: the label of the machine that holds the row's thread (`Mini`, `This machine`); null for a row with no thread, and on a bridge with one environment. */
  threadMachine: string | null
  /** `in Bash for 7m` while the row's working thread has a tool call open, `active Nm ago` otherwise; null for a row with no working thread. */
  threadNote: string | null
  /** FRAME-4 (#1511): when T3 created the row's thread (the thread record's `createdAt`); null for a row with no thread and for a launch whose thread T3 has not listed yet. */
  threadStartedAt: string | null
  /** FRAME-1510 (#1510): the id of the remote environment the row's newest undismissed launch ran on (`mini`); null for a local launch and for a row that never launched. A failed row has no thread, so this names its machine. */
  launchEnvironmentId: string | null
  /** True while the reader cannot keep GitHub's freshness contract for the row's repo. */
  lagging: boolean
  /** #1118: why the row's whole repo cannot be read (`gh: Could not resolve...`); null when it can. */
  unreadable?: string | null
  questions: string[]
  /** Sub-issues of an epic. */
  children: IssueRef[]
  /** #363: a PR row's head commit at the poll that built the row; Merge sends it back. Null for every other row. */
  headSha: string | null
}

/** Which tier feeds a project's repo (`live`, `forward`, `poll 30s`), with hover text for the polling fallback. */
export interface PageTier {
  kind: 'live' | 'forward' | 'poll'
  label: string
  reason: string | null
}

export interface PageEnvironment extends EnvSnapshot {
  project: string
}

/** #765: a remote environment whose T3 did not answer the bridge's last `/health` probe. */
export interface PageUnreachable {
  id: string
  label: string
  /** Why the probe failed (`connect ECONNREFUSED`, `no answer within 5000 ms`, `HTTP 502`). */
  reason: string
}

/** #1077: one dependency the health registry holds as `down`: `id` is `t3`, `github`, `store`, `peer` or `env:<id>`. */
export interface PageDown {
  id: string
  reason: string
  /** When the dependency went down. */
  since: string
}

/** What the page header needs beside the rows. */
export interface PageHealth {
  github: SourceProblem | null
  t3: SourceProblem[]
  /** When the rows were last derived. */
  asOf: string
  environments: PageEnvironment[]
  /** #765: each remote environment whose T3 does not answer; empty when all answer or the bridge has one environment. */
  unreachable: PageUnreachable[]
  /** FRAME-1556 (#1556): each configured environment's label by its config id (`m2` -> `Mini`), for a reader that holds only a launch's environment id. Empty on a bridge with one environment. */
  environmentLabels: Record<string, string>
  /** #1077: each dependency the health registry holds as down, in the order first written; empty when all are up. */
  down: PageDown[]
  /** Keyed by project path; a project with no GitHub tracker has none. */
  tier: Record<string, PageTier>
  buildError: string | null
  /** #816: lowercase `owner/repo` of each repo whose policy resolves `auto_merge: true` while the derive holds no PR row for it. Empty when GitHub is failing, since no PR was read then. */
  autoMergeNoPrRows: string[]
  /** reqts/automation-liveness.md: the hub's automations and their counters. Only the hub's health carries it. */
  automations?: PageAutomation[]
  /** reqts/card-contract.md: the needs-you cards the hub checked in its last compute and how many break the card contract. Only the hub's health carries it. */
  cards?: { checked: number; failing: number; examples: Array<{ key: string; problems: string[] }> }
  /** docketship#5123: the hub's relay as it is now. Null where nothing watches one: the rows' own health. */
  relay: RelayHealth | null
  /** docketship#5122: the hub's state store, as its last probe found it. Null where nothing probes it: the rows' own health. */
  store: StoreHealth | null
}

/** The body of the hub's `GET /api/rows` with its health, and the `snapshot` event. */
export interface PageRowsPayload {
  rows: PageRow[]
  health: PageHealth
}

/** The `diff` event: rows that are new or changed, the keys that left, and the current health. */
export interface PageRowsDiff {
  upsert: PageRow[]
  remove: SubjectKey[]
  health: PageHealth
}

/** reqts/automation-liveness.md: one automation of the hub, off or running. */
export interface PageAutomation {
  name: string
  enabled: boolean
  started: number
  answered: number
  lastStartedAt: string | null
  /** Why the automation is off; null while it is on. */
  reason: string | null
  /** reqts/owner-only-rule-version.md: the version of the default owner-only rules; absent while the automation is off. */
  ruleVersion?: string
}
