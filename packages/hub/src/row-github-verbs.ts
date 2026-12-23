// #2230: the GitHub-write verbs of `rows/{id}`: close, release, undefer, reopen, activate, approve (label step), accept-item, file-follow-up, answer-input, merge, merge-now, mark-reviewed, close-pr.
// The write code is the bridge's own (src/github-writes/issue-actions.ts, story-writes.ts, activate.ts, merge-pr.ts, producer/picker/review-actions.ts, and the approve and merge cases of
// src/app/actions.ts); the hub injects its runners. Writes run on the hub machine's `gh` login (the owner's, decided 2026-11-06), the merger's reads on the App installation token of the
// repo their argv names (`withAppReads`, as the bridge's `mergerGh`). `--repo` is always in the argv and no call carries a `cwd`: the hub holds no checkout path.
// Every verb goes through two floors first (the bridge's `admission` in src/app/launch.ts runs the same two): the viewer's role for the op, then `admit` on a row derived afresh,
// so a verb the row does not list (Merge on an `auto` PR, a PR a new policy hold moved to review) is a 409 that writes nothing.
// After a write the hub reads each touched issue or PR back through the App token (`readBack`), so the next rows read shows it. A verb answers with the row after that read; a PR that the
// write removed from the open set (merged, closed) is answered as it stood before the write, and the live feed's `removed` event carries the removal. A read-back that fails is logged and
// answered with the row as the mirror still holds it and an `x-mirror-read: failed` header (set by `app.ts` from `params.mirrorReadFailed`): the write did happen, so the answer is 200.
import { ciRerunWith } from './ci-rerun.ts'
import { openPrClosing } from './closed-with-open-pr.ts'
import { BadRequest, Conflict, Forbidden, GeneralError, NotFound, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import { admit } from '../../../src/core/admit.ts'
import { readyChecks } from '../../../src/core/checks.ts'
import { SHOWN_STATES } from '../../../src/core/shown-states.ts'
import { DEFAULT_REPO_POLICY, type ActionOp, type GithubSnapshot, type LaunchRecord, type PolicySnapshot } from '../../../src/core/model.ts'
import { mergeVerdictIn } from '../../../src/core/facts.ts'
import { jamesStep, matchesJamesPr } from '../../../src/core/present.ts'
import { parseIssueRef, parseIssueUrl } from '../../../src/github-writes/issue-ref.ts'
import { activateOption } from '../../../src/github-writes/activate.ts'
import { ensureLabels } from '../../../src/github-writes/ensure-labels.ts'
import { closeIssue } from '../../../src/github-writes/issue-actions.ts'
import type { PressDeps } from '../../../src/github-writes/carried-press.ts'
import { createMerger, MergeRefusedError, type MergeLanding, type MergeResult } from '../../../src/github-writes/merge-pr.ts'
import type { PolicyValues } from '../../../src/policy/keys.ts'
import type { RoleGate } from '../../../src/policy/viewer.ts'
import { acceptReviewItem, answerOwnerInput, fileFollowUpStory } from '../../../src/producer/picker/review-actions.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { releaseStory, reopenStory, undeferStory } from '../../../src/github-writes/story-writes.ts'
import { withAppReads } from './github-read/gh-app-reads.ts'
import { actionTargetOfRow, type ActionTarget } from './rows/action-target.ts'
import { currentThreadIdOf } from './rows/page-rows.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import type { RoleRefusals } from './rows/role-gated-rows.ts'
import type { SharedReviewed } from '../../../src/state/shared-reviewed.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { ReadTarget } from './github.ts'
import { sendFollowUp, type RowThreadVerbDeps } from './row-thread-verbs.ts'
import { ownerName } from '../../../src/core/owner.ts'
import { isSecretOwnerInput, ownerInputName } from '../../../src/core/owner-inputs.ts'
import { fileFlagIssue, flagHashOf, optionalText, type FlaggedCards } from './flag-card.ts'

/** The verbs this block adds to `rows`; `app.ts` lists them in `COMMAND_VERBS` so `allowCommands` gates each. */
export const ROW_GITHUB_VERBS: readonly string[] = ['close', 'release', 'undefer', 'reopen', 'activate', 'approve', 'accept-item', 'file-follow-up', 'answer-input', 'flag', 'merge', 'merge-now', 'mark-reviewed', 'close-pr', 'rerun-checks']

/** The role gate the verbs ask: `refusal` (which refreshes the viewer) when the gate has it, else the cached answer. */
export type RowRoleGate = RoleRefusals & Partial<Pick<RoleGate, 'refusal'>>

/** The hub's GitHub write path, as `HubOptions.githubWrites`. */
export interface GithubWrites {
  /** The machine's `gh` login: every write runs on it. */
  gh: Pick<GitHubPort, 'run'>
  /** docketship#5381: the runner for a write that names its repo in `opts.repo` (the merge's story close); `tokenWriteGh` over `gh`, so the write posts as the App. Absent: `gh`. */
  writeGh?: Pick<GitHubPort, 'run'>
  /** The shared `reviewed` marks (`createSharedReviewed` over the hub's store). The hub reads and writes them. */
  reviewed: SharedReviewed
  /** The shared set of flagged needs cards. Absent: the `flag` verb answers 503. */
  flagged?: FlaggedCards
  /** The commit the hub was built from, written into a flag's issue. */
  buildId?: string
  /** reqts/queue-merge-landing.md: the hooks that record a queued merge and bracket a direct one. Absent: neither. */
  landing?: MergeLanding
  /** docketship#5139: where a Merge press on a PR behind a strict base is carried. Absent: such a press fails with GitHub's refusal. */
  presses?: PressDeps
}

export interface RowGithubVerbDeps extends GithubWrites {
  /** The row after the action: the rows service's `get`, which takes the percent-encoded key. */
  get(id: string): Promise<PageRow>
  /** The row as a derive reads it now (`rows.fresh`), for admission. */
  fresh(id: string): Promise<PageRow>
  /** The GitHub and policy snapshots, read now, as the bridge's `pageRows.sources()`. */
  /** `launches`: the ledger's launch records, which name each attempt branch (docketship#4101). */
  sources(): Promise<{ github: GithubSnapshot; policy: PolicySnapshot; launches: readonly LaunchRecord[] }>
  /** `gh` on the App installation token (the repo in `opts.repo`); absent, the merger's reads run on the login and the hub warns once. */
  readGh?: Pick<GitHubPort, 'run'> | undefined
  /** The reads after a write (`HubGithub.readBack`). */
  readBack(repo: string, targets: readonly ReadTarget[]): Promise<{ failed: string[] }>
  /** The repo's committed override file, read afresh, for the merge method (the bridge's `repoFiles.read(repo, { fresh: true })`). */
  repoFile(repo: string): Promise<PolicyValues | null>
  /** The agent link and follow-up model, for the "the owner did X" resume of a owner-thread row. */
  threads: RowThreadVerbDeps['threads']
  followUpModel?: RowThreadVerbDeps['followUpModel']
  roleGate?: RowRoleGate
  log?: (message: string) => void
  now: () => Date
}

const DEFAULT_TIMEOUT_MS = 30_000

const recordId = (params: Params): string => {
  const id: unknown = 'recordId' in params ? params.recordId : undefined
  if (typeof id !== 'string' || id === '') throw new BadRequest('This method needs a row id: POST /api/rows/{id}:<verb>')
  return id
}

const objectOf = (data: unknown): Record<string, unknown> => (typeof data === 'object' && data !== null ? Object.fromEntries(Object.entries(data)) : {})

const textOf = (data: unknown, field: string): string => {
  const value = objectOf(data)[field]
  if (typeof value !== 'string' || value === '') throw new BadRequest(`${field} must be a non-empty string`)
  return value
}

const headShaOf = (data: unknown): string | undefined => {
  const value = objectOf(data).headSha
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value === '') throw new BadRequest('headSha must be a non-empty string')
  return value
}

/** #3194: the state the page showed on the PR row it pressed Merge on. Absent from a client older than this field, which keeps #3191's admission. */
const shownStateOf = (data: unknown): (typeof SHOWN_STATES)[number] | undefined => {
  const value = objectOf(data).shownState
  if (value === undefined) return undefined
  const state = SHOWN_STATES.find((s) => s === value)
  if (state === undefined) throw new BadRequest(`shownState must be one of ${SHOWN_STATES.join(', ')}`)
  return state
}

/** A refusal the bridge answers 409 is a Conflict; a failed `gh` call keeps its message (no token is in it) as a 500. */
const asFeathers = (error: unknown): never => {
  if (error instanceof MergeRefusedError) throw new Conflict(error.message)
  if (error instanceof Error && 'code' in error && typeof error.code === 'number' && 'className' in error) throw error
  throw new GeneralError(errorMessage(error))
}

/** The verbs of a hub with no `githubWrites`: each answers 503, so the route exists and says why nothing ran. */
export const unwiredGithubVerbs = (): Record<string, (data: unknown, params: Params) => Promise<PageRow>> =>
  Object.fromEntries(ROW_GITHUB_VERBS.map((verb) => [verb, async (): Promise<PageRow> => { throw new Unavailable('This hub has no GitHub write path configured') }]))

/**
 * The merger's runner, as the bridge's `mergerGh`: a read names its repo (`withAppReads`) and runs on the installation token; a write and a call that names no repo stay on the login.
 * With no App reader a read falls back to the login, which spends the owner's rate limit; the hub says so once. The GitHub class runner (automation-github.ts) builds the same runner.
 */
export const createMergerGh = ({ loginGh, readGh, log }: { loginGh: Pick<GitHubPort, 'run'>; readGh: Pick<GitHubPort, 'run'> | undefined; log?: ((message: string) => void) | undefined }): Pick<GitHubPort, 'run'> => {
  let warnedLogin = false
  return withAppReads({
    run: (args, opts) => {
      if (opts?.repo === undefined) return loginGh.run(args, opts)
      if (readGh !== undefined) return readGh.run(args, { timeoutMs: DEFAULT_TIMEOUT_MS, ...opts, cwd: undefined })
      if (!warnedLogin) {
        warnedLogin = true
        log?.('rows: the hub has no App reader, so the merger\'s reads fall back to the gh login and spend its rate limit')
      }
      return loginGh.run(args, opts)
    },
  })
}

export const createRowGithubVerbs = (deps: RowGithubVerbDeps) => {
  // The login runner: no checkout, so `cwd` (the row's project, which is its repo name here) is dropped; a default timeout, as the bridge's `ghCommandPort`.
  const loginGh: Pick<GitHubPort, 'run'> = { run: (args, opts) => deps.gh.run(args, { timeoutMs: DEFAULT_TIMEOUT_MS, ...opts, cwd: undefined }) }
  const mergerGh = createMergerGh({ loginGh, readGh: deps.readGh, log: deps.log })
  const appGh = deps.writeGh
  const writeGh: Pick<GitHubPort, 'run'> | undefined = appGh === undefined ? undefined : { run: (args, opts) => appGh.run(args, { timeoutMs: DEFAULT_TIMEOUT_MS, ...opts, cwd: undefined }) }
  const policyOf = (policy: PolicySnapshot, repo: string) => policy.repos[repo.toLowerCase()] ?? DEFAULT_REPO_POLICY

  /** The issues and PRs one request read back, each once, after its last write (the merge path closes several issues). */
  const batch = () => {
    const wanted = new Map<string, { repo: string; target: ReadTarget }>()
    return {
      add: (repo: string, target: ReadTarget): void => void wanted.set(`${repo.toLowerCase()} ${target.kind}#${target.number}`, { repo, target }),
      async run(params: Params): Promise<void> {
        const byRepo = new Map<string, ReadTarget[]>()
        for (const { repo, target } of wanted.values()) byRepo.set(repo, [...(byRepo.get(repo) ?? []), target])
        const failed: string[] = []
        for (const [repo, targets] of byRepo) failed.push(...(await deps.readBack(repo, targets)).failed)
        if (failed.length === 0) return
        for (const line of failed) deps.log?.(`rows: read-back failed, the mirror may not show the write yet: ${line}`)
        Object.assign(params, { mirrorReadFailed: failed.join('; ') })
      },
    }
  }

  /** The viewer's role for `op`, then `admit` on a row derived afresh: the bridge's order (role 403 before the lock, admission 409 inside it). */
  const refuse = async (op: ActionOp): Promise<void> => {
    const gate = deps.roleGate
    const denied = gate === undefined ? null : gate.refusal !== undefined ? await gate.refusal(op) : gate.cachedRefusal(op)
    if (denied != null) throw new Forbidden(denied)
  }
  /** `listed: false` skips the row-lists-the-op check, for a verb the page sends from a card but no row menu lists (the verb then checks the row's facts itself). */
  const admitted = async (op: ActionOp, params: Params, listed = true) => {
    await refuse(op)
    const row = await deps.fresh(recordId(params))
    const result = listed ? admit(row, { subject: row.key, op }) : { ok: true as const }
    if (!result.ok) throw new Conflict(result.reason)
    const sources = await deps.sources()
    const targetOf = (of: PageRow): ActionTarget => actionTargetOfRow(of, { project: '', github: sources.github, policy: sources.policy, launches: sources.launches })
    return { row, sources, option: targetOf(row), targetOf }
  }

  /** The row after the reads; a row the write removed is answered as it stood. */
  const answered = async (row: PageRow, reads: ReturnType<typeof batch>, params: Params): Promise<PageRow> => {
    await reads.run(params)
    try {
      return await deps.get(encodeURIComponent(row.key))
    } catch (error) {
      if (error instanceof NotFound) return row
      throw error
    }
  }

  const resumeJames = async (row: PageRow, text: string): Promise<void> => {
    const threadId = currentThreadIdOf(row)
    if (threadId === null) throw new Conflict(`No thread on ${row.key} to resume`)
    await sendFollowUp(deps, threadId, text)
  }

  const stepOf = (row: PageRow, sources: { github: GithubSnapshot; policy: PolicySnapshot }) => {
    const pr = sources.github.prs.find((p) => p.key === row.key)
    return jamesStep(row.state, policyOf(sources.policy, row.repo), { kind: row.kind, number: row.number, closesIssue: (pr?.closes.length ?? 0) > 0 })
  }

  /** The row's own item: its issue, or its PR. */
  const ownTarget = (row: PageRow): ReadTarget => ({ kind: row.kind === 'pr' ? 'pr' : 'issue', number: row.number })

  /** A write that touches the row's own issue or PR: admission, the bridge's performer, then the read-back. */
  const write = async (op: ActionOp, params: Params, perform: (ctx: Awaited<ReturnType<typeof admitted>>, reads: ReturnType<typeof batch>) => Promise<unknown>, listed = true): Promise<PageRow> => {
    const ctx = await admitted(op, params, listed)
    const reads = batch()
    reads.add(ctx.row.repo, ownTarget(ctx.row))
    try {
      await perform(ctx, reads)
    } catch (error) {
      return asFeathers(error)
    }
    return answered(ctx.row, reads, params)
  }

  const writeDeps = { gh: loginGh, now: deps.now }
  // The merger asks for each closed issue's read as it closes it; the batch reads them together after the merge.
  const mergerFor = (reads: ReturnType<typeof batch>) =>
    createMerger({ gh: mergerGh, ...(writeGh === undefined ? {} : { writeGh }), reviewed: deps.reviewed, readIssue: async (repo, number) => reads.add(repo, { kind: 'issue', number }), repoFile: (repo) => deps.repoFile(repo), ...(deps.landing === undefined ? {} : { landing: deps.landing }), ...(deps.presses === undefined ? {} : { presses: deps.presses }) })

  /** What the thread is told after a press: only a merged PR lets it continue as merged (reqts/merge-queue-enqueue.md, reqts/merge-press-behind-base.md). */
  const pressNews = (number: number, result: MergeResult): string => {
    if (result.updating === true) return `${ownerName()} pressed Merge on PR #${number}. Its branch was behind the base, so docketship updated it and merges it when the checks pass. It has not merged yet; do not close the story until it does.`
    if (result.queued === true) return `${ownerName()} added PR #${number} to the merge queue. It has not merged yet; do not close the story until it does.`
    return `${ownerName()} merged PR #${number}. Continue the story.`
  }
  /** docketship#5139: `app.ts` turns this into the `x-merge-updating` header. */
  const noteUpdating = (params: Params, result: MergeResult): void => {
    if (result.updating === true) Object.assign(params, { mergeUpdating: true })
  }

  /**
   * Merge on a PR row, or on a story row whose thread ended `WAITING ON JAMES: merge PR #N` (the bridge's `merge` case): the closing PR must be green and mergeable under the
   * floors and the page must have shown its head. A story's merge then sends the thread "the owner merged PR #N".
   */
  const merge = async (data: unknown, params: Params, verb: 'merge' | 'merge-now'): Promise<PageRow> => {
    const headSha = headShaOf(data)
    const shownState = shownStateOf(data)
    const { row, sources, option, targetOf } = await admitted(verb, params)
    // #3194: a Merge press on a held PR is the review (#3191) only when the card showed the hold. A card rendered before the PR gained a hold named none, so the press is refused and the page reloads the row.
    if (row.kind === 'pr' && shownState !== undefined && shownState !== 'needs-review' && row.state.facts.kind === 'needs-review') {
      return asFeathers(new MergeRefusedError(`#${row.number} is now held (${row.state.facts.holds.join('; ')}); the card showed ${shownState}, so reload and review the hold`))
    }
    const reads = batch()
    const merger = mergerFor(reads)
    reads.add(row.repo, ownTarget(row))
    try {
      const step = verb === 'merge' ? stepOf(row, sources) : null
      if (step?.kind === 'merge') {
        if (currentThreadIdOf(row) === null) throw new Conflict(`No thread on ${row.key} to resume`)
        const pr = sources.github.prs.find((p) => (row.kind === 'pr' ? p.key === row.key : p.number === step.pr && p.repo.toLowerCase() === row.repo.toLowerCase() && p.closes.includes(row.key)))
        const text = row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.ending.kind === 'waiting-on' ? row.state.work.ending.text : ''
        const prRow = pr === undefined ? null : await deps.fresh(encodeURIComponent(pr.key)).catch(() => null)
        const floors = pr !== undefined && prRow !== null && matchesJamesPr(text, pr) && (prRow.state.facts.kind === 'mergeable' || prRow.state.facts.kind === 'auto') && readyChecks(pr, sources.policy.repos[pr.repo.toLowerCase()]?.checks) === 'success' && pr.headSha !== null && mergeVerdictIn({ ...pr, reviewedSha: null }, sources.github, sources.policy, sources.launches).allowed
        if (!floors) throw new Conflict('the closing PR is not green and mergeable under the existing floors')
        if (headSha === undefined || headSha !== pr.headSha) throw new Conflict('PR changed or its shown head is unavailable; review again')
        const result = await merger.mergeOption(targetOf(prRow), headSha)
        noteUpdating(params, result)
        reads.add(pr.repo, { kind: 'pr', number: pr.number })
        const done = await answered(row, reads, params)
        try {
          await resumeJames(row, pressNews(pr.number, result))
        } catch (error) {
          throw new Unavailable(`PR #${pr.number} ${result.updating === true ? 'branch updating' : result.queued === true ? 'queued' : 'merged'}, but the thread could not resume: ${errorMessage(error)}`)
        }
        return done
      }
      noteUpdating(params, await merger.mergeOption(option, headSha))
    } catch (error) {
      return asFeathers(error)
    }
    return answered(row, reads, params)
  }

  return {
    close: (data: unknown, params: Params) =>
      write('close', params, async ({ option }) => {
        const as = objectOf(data).as ?? 'done'
        if (as !== 'done' && as !== 'dropped') throw new BadRequest('as must be done or dropped')
        // docketship#346: a close while an open PR closes the story broke `closed-with-open-pr`, and the heal reopened the story; the verb now refuses, as the hub's `closeStory` does.
        // A failed read leaves the close as it was.
        const ref = parseIssueRef(option.url, option.id, 'close')
        const closer = await openPrClosing(deps.readGh ?? loginGh, ref.repo, ref.number).catch((error: unknown) => {
          deps.log?.(`rows: open-PR read before closing ${option.id} failed: ${errorMessage(error)}`)
          return undefined
        })
        if (closer !== undefined) throw new Conflict(`open PR #${closer} closes ${option.id}; merge or close that PR, and the story closes with it`)
        return closeIssue({ gh: loginGh }, option, as)
      }),

    release: (_data: unknown, params: Params) =>
      write('release', params, ({ row, option }) => {
        const facts = row.state.facts
        if (facts.kind !== 'held') throw new Conflict(`${row.key} is not held`)
        if (facts.why.code === 'data') throw new Conflict(`${row.key} is held by a data finding; fix the finding instead`)
        if (facts.why.code === 'external') throw new Conflict(`${row.key} is waiting on ${facts.why.text}; the hold lifts when that label changes on GitHub`)
        if (facts.why.code === 'untrusted-author') throw new Conflict(`${row.key} is held because @${facts.why.login ?? 'a deleted account'} is not a trusted author; the hold lifts when a trusted login adds the approved label on GitHub`)
        return releaseStory(writeDeps, option, facts.why.code)
      }),

    undefer: (_data: unknown, params: Params) => write('undefer', params, ({ option }) => undeferStory(writeDeps, option)),

    reopen: (_data: unknown, params: Params) => write('reopen', params, ({ option }) => reopenStory(writeDeps, option)),

    activate: (_data: unknown, params: Params) => write('activate', params, ({ option }) => activateOption(writeDeps, option)),

    /** The label step of a thread's `WAITING ON JAMES` ending; an approve on any other row is a launch step (#2231). */
    async approve(_data: unknown, params: Params): Promise<PageRow> {
      const { row, sources, option } = await admitted('approve', params)
      // The bridge also holds an approve that applies a label to the merge role.
      await refuse('merge')
      const step = stepOf(row, sources)
      if (step?.kind !== 'approve') throw new Conflict(`${row.key} has no label step to approve; approving a launch step arrives with launch routing (#2231)`)
      if (currentThreadIdOf(row) === null) throw new Conflict(`No thread on ${row.key} to resume`)
      const text = row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.ending.kind === 'waiting-on' ? row.state.work.ending.text : ''
      const wantsPr = row.kind === 'pr' || /\b(?:pr|pull request)\b|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\//i.test(text)
      const prs = sources.github.prs.filter((p) => (row.kind === 'pr' ? p.key === row.key : p.closes.includes(row.key)) && matchesJamesPr(text, p))
      const pr = wantsPr && prs.length === 1 ? prs[0] : undefined
      const issue = parseIssueUrl(option.url, 'any-host-exact')
      if (wantsPr && pr === undefined) throw new Conflict('no unambiguous closing PR to approve')
      if (!wantsPr && issue === null) throw new Conflict('no issue to approve')
      const target = pr === undefined ? ['issue', 'edit', String(issue?.number), '--repo', issue?.repo ?? ''] : ['pr', 'edit', String(pr.number), '--repo', pr.repo]
      try {
        await ensureLabels(loginGh, issue?.repo ?? pr?.repo ?? row.repo, [step.label])
        await loginGh.run([...target, '--add-label', step.label])
      } catch (error) {
        return asFeathers(error)
      }
      const reads = batch()
      if (pr === undefined) reads.add(row.repo, { kind: 'issue', number: issue?.number ?? row.number })
      else reads.add(pr.repo, { kind: 'pr', number: pr.number })
      const done = await answered(row, reads, params)
      try {
        await resumeJames(row, `${ownerName()} applied the ${step.label} label. Continue the story.`)
      } catch (error) {
        throw new Unavailable(`The label was applied, but the thread could not resume: ${errorMessage(error)}`)
      }
      return done
    },

    'accept-item': async (data: unknown, params: Params) => {
      const itemText = textOf(data, 'itemText')
      return write('accept-item', params, ({ option }) => acceptReviewItem(option, itemText, mergerGh))
    },

    /**
     * docketship#3860: the answer box of an owner input on the approve card. No row menu lists the op, so the verb checks the row's facts: it is an approve row held by owner inputs, the
     * named input is unanswered, and it is not a secret (a secret goes through the secret card). The comment starts `**Answer:** <input name>: <text>`, the form `parseOwnerInputs` reads.
     */
    'answer-input': async (data: unknown, params: Params) => {
      const input = textOf(data, 'input').trim()
      const text = textOf(data, 'text')
      return write('answer-input', params, ({ row, option }) => {
        const facts = row.state.facts
        const waiting = facts.kind === 'needs-owner' && facts.need === 'approve' ? facts.inputs ?? [] : []
        const listed = waiting.find((i) => ownerInputName(i.text).toLowerCase() === input.toLowerCase())
        if (listed === undefined) throw new Conflict(`${row.key} has no unanswered owner input named ${input}`)
        if (isSecretOwnerInput(listed.text)) throw new Conflict(`${input} is a secret: supply it through the secret card, not an answer comment`)
        return answerOwnerInput(option, ownerInputName(listed.text), text, mergerGh)
      }, false)
    },

    'file-follow-up': async (data: unknown, params: Params) => {
      const itemText = textOf(data, 'itemText')
      const text = textOf(data, 'text')
      return write('file-follow-up', params, async ({ row, option }, reads) => {
        const { issueUrl } = await fileFollowUpStory(option, itemText, text, mergerGh)
        const filed = parseIssueUrl(issueUrl, 'any-host-exact')
        if (filed !== null) reads.add(filed.repo, { kind: 'issue', number: filed.number })
        return row
      })
    },

    /** The Flag button: files one issue in docketship/docketship and hides the card until its source hash changes. Any row takes it, whether or not the row lists the op: a card can stay on the owner's screen after its row leaves needs-you (2026-11-17, #3642). */
    flag: async (data: unknown, params: Params) => {
      const cardText = textOf(data, 'cardText')
      const note = optionalText(data, 'note') ?? ''
      const bucket = optionalText(data, 'bucket')
      if (deps.flagged === undefined) throw new Unavailable('This hub has no flagged-card store configured')
      await refuse('flag')
      const row = await deps.fresh(recordId(params))
      const at = deps.now().toISOString()
      let filed
      try {
        filed = await fileFlagIssue(loginGh, row, { note, cardText, bucket, buildId: deps.buildId, at })
      } catch (error) {
        return asFeathers(error)
      }
      await deps.flagged.flag(row.key, flagHashOf(row), at)
      let after: PageRow = row
      try {
        after = await deps.get(encodeURIComponent(row.key))
      } catch (error) {
        if (!(error instanceof NotFound)) throw error
      }
      return Object.assign({}, after, { flaggedIssue: filed }) as PageRow
    },

    merge: (data: unknown, params: Params) => merge(data, params, 'merge'),

    'merge-now': (data: unknown, params: Params) => merge(data, params, 'merge-now'),

    'mark-reviewed': (_data: unknown, params: Params) =>
      write('mark-reviewed', params, async ({ option }, reads) => {
        await mergerFor(reads).markReviewed(option)
        await deps.reviewed.flush()
      }),

    'close-pr': (_data: unknown, params: Params) => write('close-pr', params, ({ option }, reads) => mergerFor(reads).closePr(option)),

    // docketship#4067: a check that failed under an old checker runs again. docketship#4112: `gh run rerun` reads the first run's workflow file, so the verb pushes an empty commit and each workflow starts fresh.
    'rerun-checks': (_data: unknown, params: Params) =>
      write('rerun-checks', params, async ({ row }) => {
        if (row.headSha === null) throw new BadRequest('This PR has no head sha to re-run checks at')
        await ciRerunWith(loginGh).refreshChecks(row.repo, row.number, row.headSha)
      }),
  }
}
