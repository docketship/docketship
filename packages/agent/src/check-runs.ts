// docketship#2260: the agent's `check` wiring. It maps a repo (and the story's project) to a checkout from the machine's registry, and runs the bridge's own done-check there.
// The argv is built here from the command's validated fields, so no string from the hub reaches a shell.
import { runBatchCheck } from '../../../src/launch/batch-check.js'
import type { DoneCheckIo, DoneCheckRun } from '../../../src/done-check/done-check.js'
import { runLooksDone } from '../../../src/done-check/looks-done-run.js'
import { parseGithubRepo } from '../../../src/producer/picker/tracker.js'
import type { CheckRuns } from './commands.js'
import { createLineStamper } from './stamp-stderr.js'

export interface CheckRunsDeps {
  /** This machine's registry projects, read when a command arrives. */
  projects(): ReadonlyArray<{ name: string; dir: string; tracker?: string | null | undefined }>
  /** The bridge's `executeDoneCheck`. */
  execute(argv: string[], io: DoneCheckIo, opts?: { comment?: boolean; signal?: AbortSignal }): Promise<DoneCheckRun>
  /** The real `gh`, `git` and shell rooted at the checkout (`realDoneCheckIo`). */
  io(repoDir: string): DoneCheckIo
  /** docketship#4712: the clock for the time on each line of a check's report. */
  now(): Date
  /** docketship#5151: where a red batch check's whole output is written (`<stateDir>/batch-logs`). Absent: no log is kept. */
  batchLogDir?: string
}

export function createCheckRuns(deps: CheckRunsDeps): CheckRuns {
  // docketship#4712: the agent's stdout log carries a time on each line, so a check's report (which `docketship done-check` writes with no time when it runs outside the agent) is stamped on its way out.
  const timedIo = (repoDir: string): DoneCheckIo => {
    const io = deps.io(repoDir)
    const stamp = createLineStamper(deps.now)
    return { ...io, out: (text) => io.out(stamp(text)) }
  }
  return {
    checkoutFor(repo, project) {
      const ofRepo = deps.projects().filter((p) => p.dir !== '' && parseGithubRepo(p.tracker ?? null)?.toLowerCase() === repo.toLowerCase())
      // A named project must be one of the repo's own registry projects; a name that matches none runs nowhere rather than in another checkout.
      return (project === undefined ? ofRepo[0] : ofRepo.find((p) => p.name === project))?.dir
    },
    // docketship#4685: the candidate sha is on the remote already (the hub pushed it), so the run checks out that commit and posts its statuses from the real `gh`.
    runBatch: ({ repo, sha, repoDir }, signal) => runBatchCheck(repo, sha, deps.io(repoDir), { ...(signal === undefined ? {} : { signal }), ...(deps.batchLogDir === undefined ? {} : { logDir: deps.batchLogDir }) }),
    // docketship#167: a story's dry run at the merge commit reads and writes nothing on GitHub beyond the trust check's reads; the hub parks the card.
    looksDone: ({ repo, story, pr, sha, repoDir }, signal) => runLooksDone(timedIo(repoDir), { repo, story, pr, sha }, signal === undefined ? {} : { signal }),
    run(check, { repo, pr, sha, repoDir }, signal) {
      // done-check reads the PR head itself: `--expect-sha` makes it refuse before the checkout when the head moved. post-merge leaves its comment to the hub.
      const withSignal = signal === undefined ? {} : { signal }
      return check === 'post-merge'
        ? deps.execute([repo, String(pr), '--at', sha, '--repo-dir', repoDir], timedIo(repoDir), { comment: false, ...withSignal })
        : deps.execute([repo, String(pr), '--expect-sha', sha, '--repo-dir', repoDir], timedIo(repoDir), ...(signal === undefined ? [] : [withSignal]))
    },
  }
}
