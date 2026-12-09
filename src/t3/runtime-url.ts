import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

/** T3 writes this file when its server starts: the pid, port and origin of this machine's T3. */
const T3_RUNTIME_FILE = join(homedir(), '.t3', 'userdata', 'server-runtime.json')

const RuntimeSchema = z.object({ pid: z.number().int().positive(), origin: z.url() })

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

/**
 * The origin of the T3 running on this machine, read from T3's own runtime file, or `undefined` when the file is missing, malformed, or names a pid that is no longer running (a stale file from a T3 that exited). T3's port changes between launches, so the bridge reads this per request instead of trusting a port in the config.
 */
export function readLocalT3Origin(opts: { path?: string; isAlive?: (pid: number) => boolean } = {}): string | undefined {
  let raw: string
  try {
    raw = readFileSync(opts.path ?? T3_RUNTIME_FILE, 'utf8')
  } catch {
    return undefined
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return undefined
  }
  const parsed = RuntimeSchema.safeParse(json)
  if (!parsed.success) return undefined
  return (opts.isAlive ?? processIsAlive)(parsed.data.pid) ? parsed.data.origin : undefined
}
