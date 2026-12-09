import { GitCommandError, type GitRunner } from '../../src/producer/common/git.js'

export interface ScriptedGitResponse {
  stdout?: string
  stderr?: string
  /** Non-zero throws a `GitCommandError` carrying `stderr`. Default 0. */
  code?: number
}

/** A `GitRunner` fake. `script` maps the joined argument list (`'rev-parse --abbrev-ref HEAD'`) to its response; a command missing from the map throws naming the command, so a test cannot reach git unscripted. */
export function scriptedGit(script: Record<string, ScriptedGitResponse>): GitRunner {
  const respond = (args: string[]): { stdout: string; stderr: string } => {
    const key = args.join(' ')
    const entry = script[key]
    if (entry === undefined) throw new Error(`unscripted git command: ${key}`)
    if ((entry.code ?? 0) !== 0) throw new GitCommandError(key, entry.stderr ?? '', { stdout: entry.stdout ?? '', code: entry.code })
    return { stdout: entry.stdout ?? '', stderr: entry.stderr ?? '' }
  }
  return {
    run: async (args) => respond(args),
    runSync: (args) => respond(args),
  }
}
