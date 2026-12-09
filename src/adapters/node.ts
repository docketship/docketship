// #1069: the real adapters behind the six ports. Each reads the global it wraps at call time, so `vi.stubEnv`, fake timers and a
// stubbed global `fetch` in a test still reach it.
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import type { Clock, DatabaseSync, DatabaseSyncOptions, Env, Fetch, GitHubPort, GitPort, StatePort, T3Port } from '../ports/types.ts'
import { runProgram, runProgramSync, spawnDetachedProgram } from './process.ts'

// `node:sqlite` loads through `createRequire`, as the T3 readers did before #1069, so a bundle that never opens a database never loads it.
const openSqlite = (path: string, options?: DatabaseSyncOptions): DatabaseSync => {
  const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  return options === undefined ? new Database(path) : new Database(path, options)
}

const globalFetch: Fetch = (input, init) => fetch(input, init)

export const nodeClock: Clock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  },
}

export function nodeGitHub(): GitHubPort {
  return { run: (args, opts) => runProgram('gh', args, opts), runSync: (args, opts) => runProgramSync('gh', args, opts), fetch: globalFetch }
}

export function nodeGit(): GitPort {
  return { run: (args, opts) => runProgram('git', args, opts), runSync: (args, opts) => runProgramSync('git', args, opts) }
}

export function nodeT3(): T3Port {
  return {
    fetch: globalFetch,
    openDb: openSqlite,
    app: { open: async (args) => void (await runProgram('open', args, { timeoutMs: 5000 })), fetch: globalFetch },
  }
}

export function nodeState(): StatePort {
  return { openDb: openSqlite }
}

export function nodeEnv(): Env {
  return {
    get: (name) => process.env[name],
    all: () => process.env,
    home: () => homedir(),
    run: runProgram,
    runSync: runProgramSync,
    spawnDetached: spawnDetachedProgram,
    fetch: globalFetch,
  }
}

