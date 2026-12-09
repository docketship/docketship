// #2132, #3881: the row log the read-only commands (`explain`, `row-log audit`, `audit`, `audit --threads`, `audit-daily`) read. With a hub configured
// (DOCKETSHIP_HUB_URL and a token) they read it from the hub's `GET /api/row-log`. Without one they read `state.db` beside picker.db, the file the bridge
// keeps its log in. No path here opens a state store URL from the env.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { DEFAULT_CONFIG_DIR } from '../config/config.js'
import { hubTargetOf, type HubTargetSource } from '../config/env-file.js'
import { hubGet } from '../github-writes/hub-get.js'
import { ports } from '../ports/index.js'
import { openStateStore } from '../state/open-state-store.js'
import type { StateStore } from '../state/state-store.js'
import { readAllSharedRowLog } from '../../packages/hub/src/rows/shared-row-log.js'
import type { RowLogEntry } from '../../packages/hub/src/rows/row-log.js'

export interface RowLogStoreIo extends HubTargetSource {
  /** Test seam: the store to read. The caller that built it closes it. */
  rowLogStore?: () => StateStore
  /** Test seam: opens `state.db`. Defaults to `openStateStore`. */
  openStore?: (url: string, opts?: { readOnly?: boolean }) => StateStore
  /** Where the hub is reached. Defaults to the port's fetch. */
  fetch?: typeof fetch
  /** The config file; the env file that names the hub sits beside it. Default `~/.config/docketship/config.json`. */
  configPath?: string
}

export interface RowLogStoreHandle {
  store: StateStore
  close(): Promise<void>
}

export interface RowLogQuery {
  since?: string
  until?: string
  subjectPrefix?: string
  layers?: ReadonlyArray<'core' | 'action' | 'automation'>
  /** #4191: only each subject's newest entry of each layer. */
  latest?: boolean
}

const HubAllLogSchema = z.object({
  entries: z.array(z.object({
    subject: z.string(),
    entry: z.object({ id: z.number(), at: z.string(), kind: z.enum(['transition', 'attempt']), layer: z.enum(['core', 'action', 'automation']), entry: z.record(z.string(), z.unknown()) }),
  })),
})

/** The hub `io` names (an injected target, else the env file beside the config), or null. */
export function rowLogHubOf(io: RowLogStoreIo): { url: string; token: string } | null {
  const configPath = io.configPath ?? join(DEFAULT_CONFIG_DIR, 'config.json')
  return hubTargetOf({ ...io, envFile: io.envFile ?? join(dirname(configPath), 'env') }, () => ports().env.all())
}

/** The store `ledgerDb`'s bridge keeps its row log in: `state.db` beside it. Throws when that file does not exist. */
export function openRowLogStore(ledgerDb: string, io: RowLogStoreIo = {}): RowLogStoreHandle {
  if (io.rowLogStore !== undefined) return { store: io.rowLogStore(), close: async () => undefined }
  const file = join(dirname(ledgerDb), 'state.db')
  if (!existsSync(file)) throw new Error(`no row log: no hub is configured and ${file} does not exist`)
  const store = (io.openStore ?? openStateStore)(`sqlite:${file}`, { readOnly: true })
  return { store, close: () => store.close() }
}

/** Every subject's entries that `query` keeps, oldest first: from the hub when one is configured, else from the local store. */
export async function readRowLog(ledgerDb: string, query: RowLogQuery, io: RowLogStoreIo = {}): Promise<Array<{ subject: string; entry: RowLogEntry }>> {
  if (io.rowLogStore === undefined) {
    const hub = rowLogHubOf(io)
    if (hub !== null) {
      const params = new URLSearchParams()
      if (query.since !== undefined) params.set('since', query.since)
      if (query.until !== undefined) params.set('until', query.until)
      if (query.subjectPrefix !== undefined) params.set('subjectPrefix', query.subjectPrefix)
      if (query.layers !== undefined) params.set('layers', query.layers.join(','))
      if (query.latest === true) params.set('latest', '1')
      const fetcher: typeof fetch = io.fetch ?? ((url, init) => ports().env.fetch(url, init))
      const qs = params.toString()
      return (await hubGet(hub, `/api/row-log${qs === '' ? '' : `?${qs}`}`, HubAllLogSchema, fetcher)).entries
    }
  }
  const { store, close } = openRowLogStore(ledgerDb, io)
  try {
    return await readAllSharedRowLog(store, query)
  } finally {
    await close()
  }
}
