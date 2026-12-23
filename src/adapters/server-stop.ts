// docketship#350: the real ports behind `docketship server-stop`. The only place the command reads a process, signals one, or writes its watch and keep files.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { z } from 'zod'
import type { ServerStopPorts } from '../cli/commands/server-stop-cli.js'
import { DEFAULT_STATE_DIR } from '../config/config.js'
import { hubTargetOf } from '../config/env-file.js'
import { hubGet } from '../github-writes/hub-get.js'
import type { Env } from '../ports/types.ts'

const PS_TIMEOUT_MS = 5_000
const SettingSchema = z.object({ minutes: z.number(), pinnedHours: z.number().nullable() })
const ThreadPageSchema = z.object({ data: z.array(z.object({ pinnedAt: z.string().nullish(), runs: z.array(z.object({ status: z.string(), requestedAt: z.string().nullable() })) })) })

/** `cliPath` is this CLI's own entry file, which the detached watcher runs again. */
export function nodeServerStopPorts(env: Env, cliPath: string, dirs: { state?: string; keep?: string } = {}): ServerStopPorts {
  const stateDir = dirs.state ?? join(DEFAULT_STATE_DIR, 'server-stop')
  // The Claude Code session reaper leaves alone every pid a file in this directory lists.
  const keepDir = dirs.keep ?? env.get('CLAUDE_REAPER_KEEP_DIR') ?? join(homedir(), '.claude', 'reaper-keep')
  const keepFile = (watchPath: string): string => join(keepDir, `docketship-${basename(watchPath, '.json')}`)
  const hub = (): { url: string; token: string } => {
    const target = hubTargetOf({}, () => env.all())
    if (target === null) throw new Error('no docketship hub is configured')
    return target
  }
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms) }),
    threadId: () => env.get('T3CODE_THREAD_ID'),
    async identity(pid) {
      try {
        const { stdout } = await env.run('/bin/ps', ['-ww', '-o', 'lstart=,command=', '-p', String(pid)], { timeoutMs: PS_TIMEOUT_MS, env: { ...env.all(), LC_ALL: 'C' } })
        return stdout.trim() === '' ? null : stdout.trim()
      } catch {
        return null
      }
    },
    stop(pid) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // It exited between the check and the signal.
      }
    },
    setting: () => hubGet(hub(), '/api/server-stop', SettingSchema, env.fetch),
    async thread(threadId) {
      // A `find` by id: `mcp:launch:...` ids hold colons, which the `/api/threads/<id>` route reads as a verb.
      const page = await hubGet(hub(), `/api/threads?threadId=${encodeURIComponent(threadId)}&$limit=1`, ThreadPageSchema, env.fetch)
      const thread = page.data[0]
      return thread === undefined ? null : { pinned: thread.pinnedAt != null, runs: thread.runs }
    },
    saveWatch(text) {
      mkdirSync(stateDir, { recursive: true })
      const path = join(stateDir, `${randomUUID()}.json`)
      writeFileSync(path, text, { mode: 0o600 })
      return path
    },
    readWatch: (path) => readFileSync(path, 'utf8'),
    spawnWatcher: (path) => env.spawnDetached(process.execPath, [cliPath, 'server-stop', '--watch', path], { env: env.all(), logPath: join(stateDir, 'watch.log') }),
    keep(path, pids) {
      mkdirSync(keepDir, { recursive: true })
      writeFileSync(keepFile(path), `${pids.join('\n')}\n`)
    },
    forget(path) {
      rmSync(path, { force: true })
      rmSync(keepFile(path), { force: true })
    },
  }
}
