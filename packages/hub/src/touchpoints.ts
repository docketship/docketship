// docketship#3836: the hub's `touchpoints` service. `GET /api/touchpoints?since=<iso>` counts, per repo, the open rows where an approved story waits on a person (`src/core/touchpoints.ts` names the classes).
// The count is a current-state count: a row that entered its class before `since` counts while it is open. The first time a class is above zero in a repo the hub stores that instant in the shared pref
// `touchpoints:first-seen`, so a later snapshot can compare; a class that falls to zero loses its entry. A class outside owner-only and `approve` with 3 or more open rows in a repo gets one `self-heal` story,
// filed in the docketship repo through the hub's `gh` (as `heal.ts` files one); an open story with the same title means no second one. Without a `gh` the response lists the class with `story: null`.
// First run, the current totals by class on a live hub: curl -s -H "Authorization: Bearer $HUB_TOKEN" "$HUB_URL/api/touchpoints" | jq '{total, repos: (.repos | map_values({total, classes}))}'
// A later comparison: add `?since=<iso>` and read `newSince` and `firstSeen`. The first call also stores `firstSeen`, so run it once now to start the record.
import { BadRequest } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { z } from 'zod'
import { ownRepo } from '../../../src/core/own-repo.ts'
import { SELF_HEAL_EPIC } from '../../../src/github-writes/story-epics.ts'
import { ensureEpic, fileStory } from '../../../src/github-writes/story-file.ts'
import { selfHealDue, touchpointCounts, type TouchpointRow } from '../../../src/core/touchpoints.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import { serviceSchemas } from './schemas.ts'

/** docketship#3865: the slice of one page row the class count reads, or null for a row with no presentation or labels. `fixNote` is the row's Fix note, which tells a spent Fix cap from a Fix that never started. */
export function touchpointRowOf(row: Partial<PageRow>): (TouchpointRow & { repo: string }) | null {
  if (row.presentation === undefined || row.labels === undefined) return null
  return { key: row.key ?? '', kind: row.kind ?? '', repo: row.repo ?? '', labels: row.labels, closes: row.closes ?? [], blockedBy: row.blockedBy ?? [], state: row.state, filedAt: row.filedAt ?? null, updatedAt: row.updatedAt ?? null, fixNote: row.fixNote ?? null, presentation: row.presentation }
}

const FIRST_SEEN_KEY = 'touchpoints:first-seen'

type Result = z.infer<typeof serviceSchemas.touchpoints.find.result>
type FirstSeen = Record<string, Record<string, string>>

export interface TouchpointDeps {
  rows(): Promise<ReadonlyArray<TouchpointRow & { repo: string }>>
  /** Lowercase subject keys of the launches the autostart tick pressed. */
  autostarted(): ReadonlySet<string>
  /** The shared prefs. */
  readPrefs(): Promise<Record<string, string>>
  /** Absent: the first-seen record lives in memory until the hub restarts. */
  writePref?: ((key: string, value: string) => Promise<void>) | undefined
  /** Absent: a due class is reported with no story. */
  gh?: Pick<GitHubPort, 'run'> | undefined
  warn?: ((message: string) => void) | undefined
  now(): Date
}

const storyTitle = (cls: string, repo: string): string => `self-heal: ${cls} keeps waiting on a person in ${repo}`

export class TouchpointService {
  private memory: FirstSeen | undefined

  constructor(private readonly deps: TouchpointDeps) {}

  private async readFirstSeen(): Promise<FirstSeen> {
    if (this.memory !== undefined) return this.memory
    try {
      const parsed: unknown = JSON.parse((await this.deps.readPrefs())[FIRST_SEEN_KEY] ?? '{}')
      return typeof parsed === 'object' && parsed !== null ? (parsed as FirstSeen) : {}
    } catch {
      return {}
    }
  }

  private async openStory(gh: Pick<GitHubPort, 'run'>, repo: string, cls: string, project: string): Promise<string | null> {
    const out = await gh.run(['issue', 'list', '--repo', repo, '--label', 'self-heal', '--state', 'open', '--search', `${cls} in:title`, '--json', 'title,url', '--limit', '50'], { repo })
    const found = (JSON.parse(out.stdout) as Array<{ title: string; url: string }>).find((issue) => issue.title === storyTitle(cls, project))
    return found?.url ?? null
  }

  private async story(repo: string, cls: string, count: number, now: Date): Promise<string | null> {
    const gh = this.deps.gh
    if (gh === undefined) return null
    const home = ownRepo()
    try {
      const open = await this.openStory(gh, home, cls, repo)
      if (open !== null) return open
      const body = [
        `${count} open rows in ${repo} wait on a person in the class \`${cls}\` as of ${now.toISOString()}, and each belongs to a story that was approved or started under autostart. Filed by the hub (GET /api/touchpoints).`,
        '',
        '## Done when',
        `- test: the class \`${cls}\` has fewer than 3 open rows in ${repo} after the cause of the wait is fixed in the product, so the hub's count falls`,
        '',
      ].join('\n')
      // #4312: the story files through `fileStory`, under the self-heal epic, so it carries an epic and a Related section.
      const parent = await ensureEpic(gh, home, SELF_HEAL_EPIC, { repo: home })
      return (await fileStory(gh, { repo: home, parent, title: storyTitle(cls, repo), body, labels: ['self-heal', 'approved'] }, now, { repo: home })).url
    } catch (error) {
      this.deps.warn?.(`touchpoints: the self-heal story for ${cls} in ${repo} was not filed: ${errorMessage(error)}`)
      return null
    }
  }

  /** `GET /api/touchpoints?since=<iso>`. */
  async find(params: Params): Promise<Result> {
    const parsed = serviceSchemas.touchpoints.find.query.safeParse(params.query ?? {})
    if (!parsed.success) throw new BadRequest('since must be an ISO time and dryRun must be true or false', { issues: parsed.error.issues })
    const now = this.deps.now()
    const since = parsed.data.since ?? null
    const dryRun = parsed.data.dryRun === 'true'
    const counted = touchpointCounts(await this.deps.rows(), this.deps.autostarted(), now)
    const stored = await this.readFirstSeen()
    const next: FirstSeen = {}
    const repos: Result['repos'] = {}
    let total = 0
    for (const repo of [...new Set([...Object.keys(counted), ...Object.keys(stored)])].sort()) {
      const counts = counted[repo]
      if (counts === undefined) continue
      const seen = stored[repo] ?? {}
      const firstSeen: Record<string, string> = {}
      for (const [cls, n] of Object.entries(counts.classes)) if (n > 0) firstSeen[cls] = seen[cls] ?? now.toISOString()
      next[repo] = firstSeen
      const selfHeal: Result['repos'][string]['selfHeal'] = []
      for (const cls of selfHealDue(counts)) selfHeal.push(dryRun ? { class: cls, story: null, wouldFile: true } : { class: cls, story: await this.story(repo, cls, counts.classes[cls] ?? 0, now) })
      repos[repo] = { classes: counts.classes, total: counts.total, rootBlockers: counts.rootBlockers.map(({ key, holds, held }) => ({ key, holds, held })), firstSeen, newSince: since === null ? [] : Object.keys(firstSeen).filter((cls) => (firstSeen[cls] ?? '') >= since).sort(), selfHeal }
      total += counts.total
    }
    if (JSON.stringify(next) !== JSON.stringify(stored)) {
      if (this.deps.writePref === undefined) this.memory = next
      await this.deps.writePref?.(FIRST_SEEN_KEY, JSON.stringify(next)).catch((error: unknown) => this.deps.warn?.(`touchpoints: the first-seen record was not stored: ${errorMessage(error)}`))
    }
    return { asOf: now.toISOString(), since, total, repos }
  }
}
