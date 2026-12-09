// docketship#4566: the hub's real `pre_merge` hook: a scratch worktree of the base tip in the repo's registry checkout (the one done-check uses), and the machine's shell.
import { execShell, worktreeCheckoutAt } from '../done-check/done-check.js'
import type { GitHubPort } from '../ports/index.js'
import { ports } from '../ports/index.js'
import { createPreMerge, type PreMerge } from './pre-merge.js'

export function livePreMerge(options: { gh: Pick<GitHubPort, 'run'>; repoDirOf: (repo: string) => string | undefined }): PreMerge {
  return createPreMerge({
    gh: options.gh,
    checkoutAt: async (repo, sha) => {
      const dir = options.repoDirOf(repo)
      if (dir === undefined || dir === '') throw new Error(`no project directory for ${repo}`)
      return worktreeCheckoutAt(dir)(sha)
    },
    exec: async (command, { cwd, env, timeoutMs }) => {
      const done = await execShell(command, { cwd, env: { ...ports().env.all(), ...env }, input: '', timeoutMs })
      return { code: done.code, output: done.output, ...(done.timedOut === true ? { timedOut: true } : {}) }
    },
  })
}
