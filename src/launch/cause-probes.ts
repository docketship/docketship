// docketship#1932: the probes that need I/O, for the causes `pickCauseClearedRetries` (src/core/cause-cleared.ts) cannot read from records alone.
import type { LaunchRecord } from '../core/model.js'

/** The `owner/repo` a subject key names. */
const repoOfSubject = (subject: string): string | null => /^[a-z]+:([^#]+)#/.exec(subject)?.[1] ?? null

const optionOf = (args: unknown): { id: string; title: string; ladderId?: string } | null => {
  if (typeof args !== 'object' || args === null || !('option' in args)) return null
  const { id, title, ladderId } = (args as { option: Record<string, unknown> | null }).option ?? {}
  return typeof id === 'string' && typeof title === 'string' ? { id, title, ...(typeof ladderId === 'string' ? { ladderId } : {}) } : null
}

/** docketship#2315: the option a failed launch used, as the hub asks an agent about its worktree path. */
export interface WorktreeProbe {
  repo: string
  id: string
  title: string
  ladderId?: string
}

/** The repo and option a failed `worktree` launch names (its subject key and its args), or null when the record does not carry them. */
export function worktreeProbeOf(launch: Pick<LaunchRecord, 'subjectKey' | 'args'>): WorktreeProbe | null {
  const repo = repoOfSubject(launch.subjectKey)
  const option = optionOf(launch.args)
  return repo === null || option === null ? null : { repo, ...option }
}
