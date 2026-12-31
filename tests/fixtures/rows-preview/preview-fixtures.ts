// docketship#5082: props for `RowsV2` with the data of the approved mockup (`reqts/mockups/v2-subpages/rows.html`), for the visual harness in `tests/fixtures/rows-preview/preview.tsx`. The mockup's ten visible
// rows of "Blocked on you" are written out; the other 77 are filler so the section reads 87. It lives outside `src/` so the page bundle never carries it.
import { memoryStorage } from '../../helpers/memory-storage.ts'
import { makeHealth, makeRow } from '../../helpers/page-row.ts'
import { TEST_OWNER } from '../../helpers/test-owner.ts'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import type { Action, ActionOp, RowState, Section, SubjectKind } from '../../../src/core/model.js'
import { ackKey, ackStatus } from '../../../src/page/rows-model.js'
import type { PageApi } from '../../../src/page/page-state.js'
import type { RowsV2Props } from '../../../src/page/v2/rows-v2.js'

/** The page clock of every preview: the mockup's day. */
const PREVIEW_NOW = '2026-12-01T12:00:00.000Z'
const NOW_MS = Date.parse(PREVIEW_NOW)
const DAY = 86_400_000
const ago = (days: number): string => new Date(NOW_MS - days * DAY).toISOString()
const OWNER = TEST_OWNER.login

interface Spec {
  n: number
  repo: string
  title: string
  note: string
  need?: 'answer' | 'review' | 'merge'
  section?: Section
  label?: string
  primary?: ActionOp
  filed: number
  moved: number
  stale?: boolean
  fresh?: boolean
  machine?: string
  started?: number
  extra?: ActionOp[]
}

const SPECS: Spec[] = [
  { n: 1924, repo: 'agent', title: 'James records that a journey item and a defect repro thread ran without him opening a thread', note: 'James Villarrubia: comment on #1924 naming one defect issue whose repro thread started without you opening the thread', filed: 21, moved: 21, stale: true },
  { n: 3900, repo: 'redis', title: 'EPIC: Redis: no hub or bridge process opens a Redis connection after the swap, so the pool can go', note: 'James Villarrubia: close #3900, or name what else Claude should stand up first', filed: 9, moved: 9, fresh: true },
  { n: 3976, repo: 'merge', title: 'acme/widgets gets a develop merge-queue so green PRs stop racing each other into the branch', note: 'Thread says done', need: 'review', primary: 'settle', filed: 8, moved: 8, stale: true },
  { n: 4011, repo: 'hub', title: "refactor(hub): the hub's spec serves the ten patterns the hub's 25 later API groups repeat", note: "Asking: Owner-only: architecture. Should six of the hub's 25 later API groups now sit under groups that already exist, or stay apart?", filed: 7.5, moved: 7.5, stale: true },
  { n: 4067, repo: 'fix', title: 'feat(needs): a card drops when its cause clears, so the live needs page matches the mockup', note: 'Asking: Owner-only: owner-done-when. Does the live needs page leak like the mockup James Villarrubia approved on the first of the month?', filed: 5.5, moved: 5.5, stale: true },
  { n: 4091, repo: 'guide', title: 'The tracker port is designed and a Linear adapter is scoped behind it, with its trial limits named', note: 'Asking: Owner-only: executive. Should docketship keep a Linear trial, finishing on a made-up sample? What and why this much?', filed: 5.4, moved: 5.4, stale: true },
  { n: 4226, repo: 'tracker', title: 'feat(tracker): a read-only Linear trial maps one team to one repo without writing back', note: 'Asking: Owner-only: scope. Which Linear team does the trial read, and may it run during the week the sample is built?', filed: 6.2, moved: 5.2, fresh: true },
  { n: 4249, repo: 'done', title: 'fix(done-check): a Bot author is trusted only through the allow-list, never by login suffix', note: 'hold: needs-review label · closes #4243', need: 'merge', filed: 5.1, moved: 4.5, fresh: true },
  { n: 4262, repo: 'hub', title: 'fix(hub): the orphan launch asks for a GitHub sub-issue link only, never a label', note: 'Asking: Owner-only: policy. Should an issue under two parents launch one thread or two?', filed: 3.2, moved: 3, fresh: true },
  { n: 4301, repo: 'page', title: 'feat(page): the needs page keeps a card until its PR merges or its question is answered', note: 'James Villarrubia: comment on #4301 asking for the mockup change before the page change', filed: 2.2, moved: 2, fresh: true },
]

const THREAD = 'https://t3.example.test/thread/'

/** The rows `#expand` opens, one of each panel kind of the mockup `reqts/mockups/v2-subpages/rows-expand.html`: an answer box, a PR reply and line comment, bind, accept items, and a verify failure. */
interface PanelSpec {
  kind?: SubjectKind
  state?: RowState
  ops: ActionOp[]
  over?: Partial<PageRow>
}
const SHOT = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="420" height="120"><rect width="420" height="120" fill="#DCE2D8"/><rect x="12" y="14" width="60" height="8" rx="4" fill="#1E211D"/><rect x="12" y="30" width="60" height="8" rx="4" fill="#B9C2B4"/><rect x="92" y="14" width="200" height="12" rx="4" fill="#B9C2B4"/><rect x="92" y="34" width="300" height="12" rx="4" fill="#B9C2B4"/></svg>')}`
const idle = (facts: RowState['facts']): RowState => ({ kind: 'idle', facts, t3: 'ok' })
const PANELS: Record<number, PanelSpec> = {
  4011: { ops: ['answer-with-text'], over: { carriedLessons: { thisThread: true, lessons: [{ id: 'L-12', title: 'Run the check on the head SHA, not a fresh worktree', helped: 7, harmed: 0, state: 'active', fetchedAt: '2026-12-01T09:02:00.000Z' }, { id: 'L-31', title: 'Name the full ref in a reset', helped: 2, harmed: 1, state: 'active', fetchedAt: null }, { id: 'L-44', title: 'A parked ending counts as a question', helped: 0, harmed: 0, state: 'proposed', fetchedAt: null }] }, questions: ["Which six groups move: the ones that share a path prefix, or the ones that share a schema?", "Does the move change any public route, or only the spec's grouping?"], why: 'The spec repeats ten patterns, so each new API group copies them.', labels: ['refactor', 'hub', 'owner-only'], blockedBy: [{ ref: 'acme/hub#4009', state: 'open' }, { ref: 'acme/hub#4010', state: 'open' }] } },
  4249: { kind: 'pr', ops: ['reply', 'open-pr'], over: { reviewScreenshotUrl: SHOT } },
  1924: { ops: ['bind'] },
  4091: { state: idle({ kind: 'closed', how: 'done', reviewItems: [{ text: 'Linear trial reads one team only; write-back stays off.', referencePath: null }, { text: "Trial limits are named in the port's README, not in the adapter.", referencePath: null }] }), ops: ['accept-item', 'file-follow-up'] },
  4262: { state: idle({ kind: 'needs-owner', need: 'answer', detail: 'verify failed', verify: { why: 'failed', cmd: 'pnpm vitest run test/orphan-launch.test.ts', headSha: '58b1950abcdef', sentAt: '2026-12-01T07:44:00.000Z', tail: 'FAIL  test/orphan-launch.test.ts > two parents launch one thread\nAssertionError: expected 2 launches to equal 1\n  at test/orphan-launch.test.ts:57:30\nTests  1 failed | 11 passed (12)' } }), ops: ['answer-with-text'] },
}
/** The numbers of the rows `#expand` opens. */
export const EXPAND_NUMBERS: readonly number[] = Object.keys(PANELS).map(Number)
const PRIMARY_OF: Record<string, ActionOp> = { answer: 'answer', review: 'settle', merge: 'answer' }

function row(spec: Spec, long: boolean): PageRow {
  const section: Section = spec.section ?? 'needs-you'
  const need = spec.section === undefined ? (spec.need ?? 'answer') : undefined
  const primary: ActionOp | undefined = spec.primary ?? (need === undefined ? undefined : PRIMARY_OF[need])
  const panel = PANELS[spec.n]
  const actions: Action[] = [...(primary === undefined ? [] : [{ op: primary }]), { op: 'open' }, { op: 'thread-on-this' }, { op: 'snooze' }, ...[...(spec.extra ?? []), ...(panel?.ops ?? [])].map((op) => ({ op }))]
  const base = makeRow({ n: spec.n })
  return makeRow({
    n: spec.n,
    ...(panel?.kind === undefined ? {} : { kind: panel.kind }),
    ...(panel?.state === undefined ? {} : { state: panel.state }),
    over: {
      ...panel?.over,
      repo: `${OWNER}/${spec.repo}`,
      title: long ? `${spec.title}, with every follow-up, caveat and open question the thread collected before this row was filed` : spec.title,
      threadNote: long ? `${spec.note} (and the rest of the latest comment, which keeps going well past the width of the notes column so the cell has to cut it)` : spec.note,
      threadUrl: `${THREAD}${spec.n}`,
      filedAt: ago(spec.filed),
      updatedAt: ago(spec.moved),
      ...(spec.machine === undefined ? {} : { threadMachine: spec.machine }),
      ...(spec.started === undefined ? {} : { threadStartedAt: new Date(NOW_MS - spec.started * 60_000).toISOString() }),
      annotations: { ...base.annotations, stale: spec.stale === true ? { since: ago(spec.filed) } : null, new: spec.fresh === true },
      ...(spec.n === 4011 ? { epicCode: 'E2', epic: { key: 'epic:o/r#4000' as never, title: 'Hub API groups', url: '' } } : {}),
      presentation: { section, ...(need === undefined ? {} : { need }), label: spec.label ?? (need === 'review' ? 'Review' : need === 'merge' ? 'Merge' : 'Input'), ...(primary === undefined ? {} : { primary }), actions },
    },
  })
}

const FILLER: Spec[] = Array.from({ length: 77 }, (_, i) => ({
  n: 4400 + i,
  repo: ['hub', 'page', 'agent', 'redis'][i % 4] as string,
  title: `fix(area-${i + 1}): a card waits on one answer before its thread resumes`,
  note: `Asking: Owner-only: scope. Should area ${i + 1} wait for the next release or ship with this one?`,
  filed: 1.5 + (i % 5) * 0.1,
  moved: 1 + (i % 5) * 0.1,
  stale: i < 26,
}))

const RUNNING: Spec = { n: 4488, repo: 'macbook', title: 'feat(page): /v2 live layout reads the same rows as the current home', note: 'Thread running 12 min on Macbook · PR #5079 merged', section: 'running', label: 'Build', filed: 14, moved: 0.01, machine: 'Macbook', started: 12 }
const READY: Spec = { n: 4199, repo: 'portable', title: 'A Linear issue maps to a code repo and its writers map to GitHub logins', note: 'Highest-ranked ready story · autostart takes it when a slot opens', section: 'ready', label: 'Ready', primary: 'start', filed: 2, moved: 2, extra: ['start'] }

const asRunning = (r: PageRow): PageRow => ({ ...r, state: { kind: 'busy', work: { kind: 'working', thread: { threadId: 'dk.abc.1' }, lastActivityAt: PREVIEW_NOW }, facts: { kind: 'ready' } } })

/** docketship#425: the row of a branch pushed with no PR, as `deriveRows` reads it (the label comes from the core's own `present`). `#branch` adds it to the rows. */
export function branchRowFixture(): PageRow {
  const url = `https://github.com/${OWNER}/hub/tree/study/six-folders`
  return makeRow({
    n: 9001,
    kind: 'branch',
    state: idle({ kind: 'branch-no-pr', author: 'reviewer-one', commits: 94, lastPushAt: '2026-11-20T10:00:00.000Z' }),
    over: { key: `branch:${OWNER}/hub@study/six-folders`, repo: `${OWNER}/hub`, title: 'study/six-folders', url, number: 0, filedAt: ago(11), updatedAt: null, threadUrl: null, threadNote: null },
  })
}

/** The props of `RowsV2` on the mockup's data. `long` swaps in live-length strings: a two-word owner, long titles and notes, and long repo names. */
export function rowsV2FixtureProps(long = false, extraRows: readonly PageRow[] = []): RowsV2Props {
  const longRepo = (r: PageRow): PageRow => (long ? { ...r, repo: `${OWNER}/${r.repo.split('/').at(-1)}-with-a-very-long-repository-name` } : r)
  const rows = [...SPECS, ...FILLER].map((s) => longRepo(row(s, long))).concat([asRunning(longRepo(row(RUNNING, long))), longRepo(row(READY, long))], extraRows)
  const health = makeHealth({ asOf: new Date(NOW_MS - 4_000).toISOString(), environmentLabels: { macbook: 'Macbook', 'studio-2': 'Studio-2' } })
  // The running and ready rows are rows the owner has already seen; the ten blocked rows marked fresh are NEW.
  const seen = Object.fromEntries(rows.filter((r) => !SPECS.some((s) => s.fresh === true && s.n === r.number)).map((r) => [ackKey(r), ackStatus(r)]))
  const storage = memoryStorage({ 'picker:acks': JSON.stringify(seen), 'picker:ack-projects': JSON.stringify(['/p']) })
  const api: PageApi = {
    loadRows: async () => ({ rows, health }),
    connectRows: () => () => undefined,
    act: async () => ({ ok: true, status: 200, result: null }),
    refresh: async () => undefined,
    fixError: async () => ({ threadId: 'preview' }),
    loadProviders: async () => ({ providers: [], runtimeModes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'], defaults: { modelSelection: null, runtimeMode: 'auto' }, environments: [{ id: 'macbook', label: 'Macbook' }, { id: 'studio-2', label: 'Studio-2' }] }),
    loadPrefs: async () => ({}),
    savePref: async () => undefined,
    syncTheme: async () => ({ threadId: 'preview' }),
    themeReportedAt: async () => null,
  } as unknown as PageApi
  return {
    initial: { rows, health },
    api,
    askWhy: async () => ({ threadId: 'preview' }),
    now: () => PREVIEW_NOW,
    storage,
    selectionStorage: memoryStorage(),
    viewsApi: { list: async () => [{ name: 'mine', source: 'personal' as const, view: null, viewEpic: null, groupBy: 'none' as never, sort: null, filter: '' }, { name: 'redis only', source: 'personal' as const, view: null, viewEpic: null, groupBy: 'none' as never, sort: null, filter: 'redis' }], save: async () => undefined, remove: async () => undefined, publish: async () => undefined, viewer: async () => ({ role: 'maintainer' as const }) },
    autostart: { load: async () => ({ paused: false, startsThisHour: 0, perHour: 5, running: 1, ready: 1 }), setPaused: async () => undefined },
  }
}
