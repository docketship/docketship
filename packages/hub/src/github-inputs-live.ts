// docketship#2257: the live sources behind the GitHub class's inputs (`GithubInputs`, `automation-github.ts`). `serve-live.ts` calls `githubInputsOf` once; `serve.ts` supplies the inputs that need its own
// pieces (the pending-request report, the journaled automation writer, the message runner) through `createPostMergeTrigger` and `createStaleChecksRecovery`.
import type { AutomationAction, AutomationRecord } from '../../../src/core/model.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { mergeCommitView } from '../../../src/github-writes/post-merge.ts'
import { parseGithubRepo } from '../../../src/producer/picker/tracker.ts'
import type { RegistryProject } from '../../../src/config/registry.ts'
import type { GithubInputs } from './automation-github.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'

/** The inputs a caller wires into `startHubServer`'s `githubInputs`: the sources the hub reads from its registry. `serve.ts` builds the rest. */
export type HubGithubInputs = Partial<GithubInputs> & {
  /** The registry checkout of a repo (a post-merge intent record names it for the agent that runs the story's `cmd:` items); undefined for a repo no entry tracks. */
  repoDirOf?: (repo: string) => string | undefined
}

const sameRepo = (project: RegistryProject, repo: string): boolean => parseGithubRepo(project.tracker ?? null)?.toLowerCase() === repo.toLowerCase()

/**
 * The registry-backed inputs, read from the hub machine's own registry (the bridge reads its own the same way, `wire-automation.ts`): a connected agent reports only its repo names
 * (`ReportedMachine.registry`), not `write_epic_ids`, so the hub's registry file is the source.
 * `knownEpics` is the epic-prefix reader the hub already builds for its rows (`epicPrefixesOf`): develop's docs/goals in the registry checkout that tracks the repo, as the bridge's ladder ids read them.
 */
export function githubInputsOf(options: {
  projects: () => RegistryProject[]
  knownEpics: (repo: string) => ReadonlyMap<number, string> | undefined
}): Required<Pick<HubGithubInputs, 'writableEpicIds' | 'knownEpics' | 'repoDirOf'>> {
  return {
    writableEpicIds: (repo) => options.projects().some((project) => project.write_epic_ids === true && sameRepo(project, repo)),
    knownEpics: options.knownEpics,
    repoDirOf: (repo) => options.projects().find((project) => sameRepo(project, repo))?.dir,
  }
}

type AutoMergeAction = Extract<AutomationAction, { rule: 'auto-merge' }>

/**
 * The bridge's `postMergeTrigger` (`wire-automation.ts`): after the merge lands, one `post-merge-intent` record names the merge commit and the repo checkout, so the post-merge check runs the story's
 * `cmd:` items there. The write goes through the writer the caller passes; on the hub that is the journaled one. A failure throws, and the merge effect warns and keeps the merge.
 */
export function createPostMergeTrigger(options: {
  gh: Pick<GitHubPort, 'run'>
  automation: Pick<AutomationWriter, 'record'>
  repoDirOf: (repo: string) => string | undefined
  now: () => Date
  newId: () => string
}): (action: AutoMergeAction) => Promise<void> {
  return async (action) => {
    const view = mergeCommitView.parse(JSON.parse((await options.gh.run(['pr', 'view', String(action.pr.number), '--repo', action.pr.repo, '--json', 'mergeCommit'], { repo: action.pr.repo })).stdout))
    const oid = view.mergeCommit?.oid ?? null
    if (oid === null) throw new Error(`PR #${action.pr.number} reports no merge commit yet`)
    const repoDir = options.repoDirOf(action.pr.repo)
    if (repoDir === undefined || repoDir === '') throw new Error(`no project directory for ${action.pr.repo}`)
    const record: AutomationRecord = { threadId: action.subject, rule: 'post-merge-intent', key: oid, value: JSON.stringify({ repo: action.pr.repo, pr: action.pr.number, repoDir }), at: options.now().toISOString(), messageId: null, status: 'sent' }
    await options.automation.record(options.newId(), record)
  }
}
