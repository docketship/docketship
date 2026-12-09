// A `PageRowsSource` over fixed snapshots, and the page rows and health built from it, for the tests that compare the hub's rows with a build from the same inputs.
import { ports } from '../../src/ports/index.js'
import type { GithubSnapshot, PolicySnapshot, Row, SourceProblem, SubjectKey, T3Snapshot, ThreadRecord } from '../../src/core/model.js'
import type { Viewer } from '../../src/core/addressee.js'
import type { PageDown, PageRowsPayload, PageTier, PageUnreachable } from '../../src/core/page-rows-types.js'
import { normalizeProject } from '../../src/config/project-path.js'
import { buildPageHealth, buildPageRows, projectOfRepo, type PageRowDetails } from '../../packages/hub/src/rows/page-rows.js'

type BuildInput = Parameters<typeof buildPageRows>[0]

/** What the page routes read. `server.ts` builds it from the automation runtime, the registry and the reader. */
export interface PageRowsSource {
  /** The rows of the last derive, hidden ones included. */
  rows(): readonly Row[]
  /** The snapshots the last derive read and when it ran; null before the first derive. */
  sources(): { github: GithubSnapshot; t3: T3Snapshot; at: Date; /** docketship#724: the policy the same derive read; absent in a fixture that holds none. */ policy?: PolicySnapshot } | null
  /** Calls `listener` after each derive; returns the unsubscribe. */
  subscribe(listener: () => void): () => void
  /** The registry projects that track a GitHub repo: the checkout path and `owner/repo`. */
  projects(): ReadonlyArray<{ dir: string; repo: string }>
  /** Lowercase `owner/repo` of each repo whose reads lag or are rate-limited. */
  laggingRepos(): ReadonlySet<string>
  /** #1118: lowercase `owner/repo` to the error for each repo whose whole read keeps failing. Absent: none. */
  unreadableRepos?(): ReadonlyMap<string, string>
  /** GitHub's problem for the whole bridge (a rate limit), else null. */
  githubProblem(): SourceProblem | null
  /** The tier that feeds each project's repo, keyed by project path. */
  tiers(): Record<string, PageTier>
  /** The T3 link for a thread id, or null when T3's environment id is not known yet. */
  threadUrlFor(threadId: string): string | null
  /** #765: the label of the machine that holds a thread; null on a bridge with one environment. Absent: no row names a machine. */
  threadMachineFor?(threadId: string): string | null
  /** FRAME-1510 (#1510): the environment id of a subject's newest undismissed launch; null for a local launch and for a subject that never launched. Absent: every row reads null. */
  launchEnvironmentFor?(subject: SubjectKey): string | null
  /** docketship#1608: why the last autostart tick pressed no Fix on each red PR row it skipped, by subject. One call reads the whole fix input, so a rows build asks at most once (docketship#1514, #1712). Absent: every row reads null. */
  fixNotes?(): ReadonlyMap<SubjectKey, string>
  /** docketship#1362: false when this bridge has no way to send Reply, Settle or Stop to the T3 that runs the thread (the thread is on another machine and no environment matches that machine's T3). Absent: every thread takes them. */
  threadReachable?(threadId: string): boolean
  /** TEAM-3 (#44): the thread records every bridge published on a subject, from the shared state store. Absent: none. */
  threadRecordsFor?(subject: SubjectKey): ThreadRecord[]
  /** #765: the remote environments whose T3 does not answer. Absent: none. */
  unreachable?(): PageUnreachable[]
  /** FRAME-1556 (#1556): each configured environment's label by its config id. Absent: none. */
  environmentLabels?(): Record<string, string>
  /** #1077: the dependencies the health registry holds as down. */
  down?(): PageDown[]
  buildError(): string | null
  /** The ladder id of an issue (`E1-7`), which names the worktree a Start creates; null when it is not known. Absent: the launch performers name worktrees by issue number. The page's own ladder ids come from `details`. */
  ladderIdOf?(repo: string, number: number): string | null
  /** Label colors, issue bodies and review screenshots (#440). Absent: those fields are empty. */
  details?: PageRowDetails
}

const EMPTY_GITHUB: GithubSnapshot = { issues: [], prs: [], envs: [], problem: null }
const EMPTY_T3: T3Snapshot = { threads: [], problem: null }

/** The optional inputs of `buildPageRows` that come from the source. */
function detailsOf(source: PageRowsSource): Pick<BuildInput, 'details'> {
  return source.details === undefined ? {} : { details: source.details }
}

/** docketship#1514, #1712: the notes are read on the first red row of one build and shared by the rest, since each read recomputes the whole fix input. */
function fixNoteOf(source: PageRowsSource): Pick<BuildInput, 'fixNoteFor'> {
  const read = source.fixNotes
  if (read === undefined) return {}
  let notes: ReadonlyMap<SubjectKey, string> | undefined
  return { fixNoteFor: (subject) => (notes ??= read()).get(subject) ?? null }
}

/** #765: the optional machine lookup of the source. */
function machineOf(source: PageRowsSource): Pick<BuildInput, 'threadMachineFor' | 'threadReachable' | 'launchEnvironmentFor' | 'fixNoteFor' | 'threadRecordsFor'> {
  return { ...fixNoteOf(source), ...(source.threadMachineFor === undefined ? {} : { threadMachineFor: source.threadMachineFor }), ...(source.threadReachable === undefined ? {} : { threadReachable: source.threadReachable }), ...(source.launchEnvironmentFor === undefined ? {} : { launchEnvironmentFor: source.launchEnvironmentFor }), ...(source.threadRecordsFor === undefined ? {} : { threadRecordsFor: source.threadRecordsFor }) }
}

/** The rows and health of `project` (a normalized path), or of every project when null, built from a `PageRowsSource` as the hub's `GET /api/rows` does from its own inputs. */
export function pageRowsPayload(source: PageRowsSource, project: string | null, now: () => Date = () => new Date(ports().clock.now()), viewer?: Viewer): PageRowsPayload {
  const snap = source.sources()
  const github = snap?.github ?? EMPTY_GITHUB
  const t3 = snap?.t3 ?? EMPTY_T3
  const asOf = snap?.at ?? now()
  const projects = source.projects()
  const projectFor = (repo: string): string => projectOfRepo(projects, repo)
  const all = buildPageRows({ rows: source.rows(), github, project: projectFor, threadUrlFor: source.threadUrlFor, ...machineOf(source), laggingRepos: source.laggingRepos(), ...(source.unreadableRepos === undefined ? {} : { unreadableRepos: source.unreadableRepos() }), now: asOf, threads: t3.threads, ...detailsOf(source), ...(viewer === undefined ? {} : { viewer }) })
  const health = buildPageHealth({ github, t3, githubProblem: source.githubProblem(), asOf, project: projectFor, tier: source.tiers(), buildError: source.buildError(), unreachable: source.unreachable?.() ?? [], environmentLabels: source.environmentLabels?.() ?? {}, down: source.down?.() ?? [], ...(snap?.policy === undefined ? {} : { policy: snap.policy }) })
  if (project === null) return { rows: all, health }
  const wanted = normalizeProject(project)
  const tier = Object.fromEntries(Object.entries(health.tier).filter(([path]) => normalizeProject(path) === wanted))
  return {
    rows: all.filter((r) => r.project === wanted),
    health: { ...health, environments: health.environments.filter((e) => e.project === wanted), tier },
  }
}
