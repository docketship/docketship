import { createMemoryStateStore } from './memory-state-store.js'
import { createSqliteStateStore } from './sqlite-state-store.js'
import type { StateStore } from './state-store.js'

/** Opens the backend that `url`'s scheme names: `sqlite:<path>` for one sqlite file, `memory:` for this process's memory. Any other scheme throws `unsupported state store scheme "<scheme>"; use sqlite:<path>`. */
export function openStateStore(url: string, opts: { readOnly?: boolean } = {}): StateStore {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase() ?? ''
  if (scheme === 'memory') return createMemoryStateStore()
  if (scheme === 'sqlite') return createSqliteStateStore({ path: url.slice('sqlite:'.length), ...(opts.readOnly === true ? { readOnly: true } : {}) })
  throw new Error(`unsupported state store scheme "${scheme}"; use sqlite:<path>`)
}
