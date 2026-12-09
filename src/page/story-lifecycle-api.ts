// STL-10: a story's lifecycle (`GET /api/rows/{id}/lifecycle`) and the summary across stories (`GET /api/lifecycle`), with the hub URL and bearer token the other reads use (`hub-reads.ts`).
import { browserFetch } from '../adapters/browser.js'
import type { LifecycleSummary, StoryLifecycle } from '../../packages/core/src/story-lifecycle.js'
import { bearerHeaders, readHubConfig } from './hub-reads.js'

/** The route's answer (`RowLifecycleResult`, packages/hub/src/row-lifecycle-service.ts). */
export interface StoryLifecycleResponse extends StoryLifecycle {
  subject: string
  kind: 'story' | 'epic' | null
}

export interface LifecycleQuery {
  /** ISO time to read the archive from. */
  since: string
  repo: string | null
}

const STAGE_NAMES: readonly string[] = ['Shaping', 'Building', 'PR & CI', 'Merge', 'Needs you', 'Held', 'Done']
const LABEL_NAMES: readonly string[] = ['working', 'waiting', 'stalled', 'queued']

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isNumOrNull = (value: unknown): boolean => value === null || isNum(value)
const isText = (value: unknown): value is string => typeof value === 'string'
const isTextOrNull = (value: unknown): boolean => value === null || isText(value)
const isStage = (value: unknown): boolean => isText(value) && STAGE_NAMES.includes(value)
const isStageOrNull = (value: unknown): boolean => value === null || isStage(value)
const isLabel = (value: unknown): boolean => isText(value) && LABEL_NAMES.includes(value)
const everyRecord = (value: unknown, test: (item: Record<string, unknown>) => boolean): boolean => Array.isArray(value) && value.every((item) => isRecord(item) && test(item))

const isCause = (c: Record<string, unknown>): boolean => isText(c.kind) && isText(c.ref) && isText(c.at) && (c.detail === undefined || isText(c.detail))

/** True when `value` has the shape `rows/{id}/lifecycle` answers; a hand-written guard, as the page's other reads use. */
function isStoryLifecycle(value: unknown): value is StoryLifecycleResponse {
  if (!isRecord(value) || !isText(value.subject) || !(value.kind === 'story' || value.kind === 'epic' || value.kind === null)) return false
  const { current } = value
  const currentOk = current === null || (isRecord(current) && isStage(current.stage) && isLabel(current.label) && isText(current.status) && isTextOrNull(current.prStatus) && isNum(current.sinceMs))
  return (
    currentOk &&
    everyRecord(value.segments, (s) => isStage(s.stage) && isText(s.status) && isText(s.enter) && isTextOrNull(s.leave) && isNum(s.durationMs) && isTextOrNull(s.enteredBy) && everyRecord(s.labels, (l) => isLabel(l.label) && isText(l.enter) && isTextOrNull(l.leave) && isNum(l.durationMs))) &&
    everyRecord(value.moves, (m) => isText(m.at) && isStage(m.from) && isStage(m.to) && isText(m.verb) && isText(m.actor) && isTextOrNull(m.causeKind) && everyRecord(m.cause, isCause) && isNumOrNull(m.gapMs) && isNumOrNull(m.fromDwellMs)) &&
    everyRecord(value.loops, (l) => isText(l.kind) && isStageOrNull(l.stage) && isNum(l.count) && isNumOrNull(l.totalMs)) &&
    everyRecord(value.flags, (f) => isText(f.kind) && isText(f.at) && isStageOrNull(f.stage) && isText(f.detail) && isNumOrNull(f.ageMs)) &&
    isRecord(value.stageMs)
  )
}

const isPathSummary = (p: Record<string, unknown>): boolean => Array.isArray(p.path) && p.path.every(isStage) && isNum(p.stories) && isNum(p.medianTotalMs)
const isGroup = (g: Record<string, unknown>): boolean => isText(g.key) && isNum(g.entries) && isNum(g.totalMs)
const isKindCount = (k: Record<string, unknown>): boolean => isText(k.kind) && isNum(k.stories) && isNum(k.total)

/** True when `value` has the shape `lifecycle` answers. */
function isLifecycleSummary(value: unknown): value is LifecycleSummary {
  if (!isRecord(value) || !isNum(value.stories) || !isRecord(value.needsYou)) return false
  const needs = value.needsYou
  return (
    everyRecord(value.stageMoves, (e) => isStage(e.from) && isStage(e.to) && isText(e.verb) && isNum(e.count) && isNum(e.stories) && isNumOrNull(e.medianFromMs)) &&
    everyRecord(value.topPaths, isPathSummary) &&
    everyRecord(value.slowestPaths, isPathSummary) &&
    everyRecord(value.loops, isKindCount) &&
    everyRecord(value.flags, isKindCount) &&
    isNum(needs.entries) &&
    isNum(needs.totalMs) &&
    everyRecord(needs.byStatus, isGroup) &&
    everyRecord(needs.byCause, isGroup) &&
    everyRecord(value.stuck, (s) => isText(s.subject) && isStageOrNull(s.stage) && isLabel(s.label) && isText(s.reason) && isNum(s.ageMs) && isNum(s.limitMs)) &&
    everyRecord(value.board, (b) => isStage(b.stage) && isLabel(b.label) && isNum(b.count)) &&
    everyRecord(value.boardStatuses, (b) => isStage(b.stage) && isText(b.status) && isNum(b.count))
  )
}

async function readHub(path: string, what: string): Promise<unknown> {
  const hub = readHubConfig(document)
  if (hub === null) throw new Error(`this page has no hub to read the ${what} from`)
  const res = await browserFetch(`${hub.url}${path}`, { headers: bearerHeaders(hub) })
  if (!res.ok) throw new Error(String(res.status))
  return res.json()
}

/** The lifecycle of the row `key` (a subject key such as `story:owner/repo#7`). Throws the status code as text when the hub does not answer ok, and says so when its answer is not a lifecycle. */
export async function loadStoryLifecycle(key: string): Promise<StoryLifecycleResponse> {
  const body = await readHub(`/api/rows/${encodeURIComponent(key)}/lifecycle`, 'lifecycle')
  if (!isStoryLifecycle(body)) throw new Error('the hub answered something that is not a lifecycle')
  return body
}

/** The lifecycle summary in `query`. Throws as `loadStoryLifecycle` does. */
export async function loadLifecycleSummary(query: LifecycleQuery): Promise<LifecycleSummary> {
  const params = new URLSearchParams({ since: query.since })
  if (query.repo !== null) params.set('repo', query.repo)
  const body = await readHub(`/api/lifecycle?${params.toString()}`, 'lifecycle summary')
  if (!isLifecycleSummary(body)) throw new Error('the hub answered something that is not a lifecycle summary')
  return body
}
