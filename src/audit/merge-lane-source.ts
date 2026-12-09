// docketship#4197: the merge lane's pause switches, for the `green-unmerged` measure. The hub folds `merge-pause` / `merge-resume` automation records into the
// switches now in force (`GET /api/merge-lane`, packages/hub/src/merge-lane-service.ts); this reads that view and hands back one `merge-pause` record per switch,
// the shape `laneHoldOf` (src/core/merge-pause.ts) folds. Without a hub there is no source for the records, so the answer is empty.
import { z } from 'zod'
import { hubGet } from '../github-writes/hub-get.js'
import { laneSubject, WORKSPACE_LANE } from '../core/merge-pause.js'
import type { AutomationRecord } from '../core/model.js'
import { ports } from '../ports/index.js'
import { rowLogHubOf, type RowLogStoreIo } from './row-log-source.js'

const SwitchSchema = z.object({ reason: z.string(), at: z.string() })
const MergeLaneViewSchema = z.object({ workspace: SwitchSchema.nullable(), repos: z.array(SwitchSchema.extend({ repo: z.string() })) })

export async function readMergeLaneRecords(io: RowLogStoreIo = {}): Promise<AutomationRecord[]> {
  const hub = rowLogHubOf(io)
  if (hub === null) return []
  const fetcher: typeof fetch = io.fetch ?? ((url, init) => ports().env.fetch(url, init))
  const view = await hubGet(hub, '/api/merge-lane', MergeLaneViewSchema, fetcher)
  const record = (threadId: string, found: { reason: string; at: string }): AutomationRecord => ({ threadId, rule: 'merge-pause', key: null, value: found.reason, at: found.at })
  return [...(view.workspace === null ? [] : [record(WORKSPACE_LANE, view.workspace)]), ...view.repos.map((found) => record(laneSubject(found.repo), found))]
}
