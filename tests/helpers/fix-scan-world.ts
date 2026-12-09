// docketship#2907: a 2,000-row world for the Fix scan (`scanFixes`, src/launch/autostart.ts). Red PR rows in every state the scan tells apart (checks, conflict only, stacked, no head,
// promotion, spent, exhausted, deferred, a closing story on hold or labelled, a repo with no `autostart`, a queued row), over 5,000 automation records.
import type { AutomationRecord, IssueFacts, PrSnapshot, Row, SubjectKey } from '../../src/core/model.js'
import type { FixInput } from '../../src/launch/autostart.js'
import { issueFacts, prSnapshot } from './row-feed.js'

const FIX_WORLD_NOW = new Date('2026-11-10T12:00:00.000Z')
const iso = (offsetMs: number): string => new Date(FIX_WORLD_NOW.getTime() + offsetMs).toISOString()
const REPOS = ['acme/app', 'acme/app', 'acme/app', 'acme/api', 'acme/off'] as const

const rowOf = (key: SubjectKey, kind: 'story' | 'pr', repo: string, state: unknown): Row =>
  ({ key, kind, repo, title: key, url: `https://github.com/${repo}/x`, state, presentation: { section: 'ready', label: 'x', actions: [] }, annotations: {}, hidden: false }) as unknown as Row

const idle = (facts: unknown): unknown => ({ kind: 'idle', t3: 'ok', facts })
const missing = (facts: unknown): unknown => ({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'missing' } }, facts })
const working = (facts: unknown): unknown => ({ kind: 'busy', work: { kind: 'working', thread: { threadId: 't' }, lastActivityAt: iso(-60_000) }, facts })

export interface FixWorld {
  input: FixInput
  /** The rows by key, for the picks that read a row beside the ones they scan. */
  byKey: Map<SubjectKey, Row>
}

const record = (rule: string, threadId: string, key: string | null, value: string | null, at = iso(-3_600_000)): AutomationRecord => ({ rule, threadId, key, value, at }) as AutomationRecord

/** 1,400 stories, 600 PRs. `over` replaces any field of the input. */
export function fixWorld(over: Partial<FixInput> = {}): FixWorld {
  const rows: Row[] = []
  const issues: IssueFacts[] = []
  const prs: PrSnapshot[] = []
  const automation: AutomationRecord[] = []
  for (let i = 1; i <= 1400; i++) {
    const repo = REPOS[i % REPOS.length] as string
    const key: SubjectKey = `story:${repo}#${i}`
    rows.push(rowOf(key, 'story', repo, idle({ kind: i % 40 === 1 ? 'held' : 'in-review' })))
    issues.push(issueFacts(repo, i, { createdAt: iso(-86_400_000 - i * 1000), ...(i % 50 === 2 ? { labels: ['story', 'needs-decision'] } : {}) }))
  }
  for (let j = 1; j <= 600; j++) {
    const repo = REPOS[j % REPOS.length] as string
    const key: SubjectKey = `pr:${repo}#${5000 + j}`
    const red = j % 4 === 0 || j % 13 === 0
    const conflictOnly = j % 13 === 0 && j % 4 !== 0
    const facts = !red
      ? { kind: j % 9 === 0 ? 'auto' : 'ready' }
      : { kind: 'red', why: conflictOnly ? ['conflict'] : ['checks'], ...(j % 17 === 0 ? { stackedOn: 4000 + j } : {}) }
    rows.push(rowOf(key, 'pr', repo, j % 31 === 0 ? missing(facts) : j % 6 === 0 ? working(facts) : idle(facts)))
    prs.push(prSnapshot(repo, 5000 + j, {
      headSha: j % 19 === 0 ? (null as unknown as string) : `sha-${j}-a`,
      closes: j % 11 === 0 ? [] : [`story:${repo}#${j}`],
      files: j % 9 === 0 || j % 13 === 0 ? ['shared.ts', `own-${j}.ts`] : [`own-${j}.ts`],
      ...(j % 23 === 0 ? { headRef: 'pipecraft-promote/x', baseRef: 'main' } : {}),
      ...(j % 7 === 0 ? { labels: ['needs-decision'] } : {}),
    }))
    if (j % 8 === 0 && j % 16 !== 0) automation.push(record('fix', key, `sha-${j}-a`, null))
    if (j % 16 === 0) for (const sha of ['sha-old-1', 'sha-old-2', 'sha-old-3']) automation.push(record('fix', key, sha, null))
    if (j % 32 === 0) automation.push(record('fix-exhausted', key, `sha-${j}-a`, null))
    if (j % 26 === 0) automation.push(record('fix-deferred', key, `sha-${j}-a`, null, j % 52 === 0 ? iso(-3_600_000) : iso(-60_000)))
    if (j % 10 === 0) automation.push(record('fix', key, `sha-${j}-a`, 'failed:not-listed'))
    if (j % 12 === 0) automation.push(record('fix-relaunch', key, `sha-${j}-a`, null))
  }
  for (let n = 0; automation.length < 5000; n++) automation.push(record('wake-parked', `story:acme/app#${(n % 1400) + 1}`, `fingerprint-${n % 5}`, null))
  const byKey = new Map<SubjectKey, Row>(rows.map((r) => [r.key, r]))
  const input: FixInput = {
    rows,
    issues,
    prs,
    policyOf: (repo) => (repo.toLowerCase() === 'acme/off' ? undefined : ({ autostart: { max: 2 } } as never)),
    maxThreads: Number.POSITIVE_INFINITY,
    queued: (key) => key.endsWith('#5029') || key.endsWith('#5058'),
    automation,
    launches: [],
    now: FIX_WORLD_NOW,
    ...over,
  }
  return { input, byKey }
}
