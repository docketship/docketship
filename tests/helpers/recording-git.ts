import type { GitRunner } from '../../src/launch/worktree.js'
import { scriptedGit } from './scripted-git.js'

/** A `scriptedGit` runner that also records every command it was asked to run, joined as the script keys are. */
export function recordingGit(script: Parameters<typeof scriptedGit>[0]): GitRunner & { calls: string[] } {
  const inner = scriptedGit(script)
  const calls: string[] = []
  return {
    calls,
    run: async (args, cwd, opts) => {
      calls.push(args.join(' '))
      return inner.run(args, cwd, opts)
    },
    runSync: (args, cwd, opts) => {
      calls.push(args.join(' '))
      return inner.runSync(args, cwd, opts)
    },
  }
}
