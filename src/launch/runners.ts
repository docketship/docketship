import { normalizeProject } from '../config/project-path.js'
import { dispatchWithFollowUp } from './follow-up-model.js'
import { renderBundle, subjectKey, threadMessage, type Intent, type RepoPolicyLine } from '../templates/context-bundle.js'
import { fixMessage, fixTarget } from './fix-thread.js'
import { FULL_PROFILE, type ProviderProfile } from '../core/provider-profile.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import { repoOf } from '../templates/template-source.js'
import { bodyEditCommand, renderTemplate, ruleVars, type TemplateAction, type TemplateOverride, type VariableRecorder } from '../templates/templates.js'
import { answerMessage, defineMessage, discussMessage, firstMessage, reproMessage, reviewMessage, unblockMessage, verifyMessage, approveMessage } from '../templates/briefs.js'
import { createThreadRunner, type MessageFor, type StarterDeps, type StartOverrides, type ThreadResult } from './start.js'
import type { T3Client } from '../t3/client.js'
import { T3Error } from '../t3/errors.js'
import { liveThread, type ShellThread } from './default-launcher.js'
import type { Launcher } from './launcher.js'
import type { Ledger } from './ledger.js'
import { worktreeDir, type WorktreeTarget } from './worktree.js'
import { ownerName } from '../core/owner.js'

/** The T3 project for `root` and the thread (if any, passing `reuse`) already on the worktree `dir`. */
async function findThread(t3: T3Client, root: string, dir: string, reuse: (t: ShellThread) => boolean) {
  await t3.assertProtocol()
  const shell = await t3.shell()
  const project = shell.projects.find((p) => normalizeProject(p.workspaceRoot) === root)
  if (project === undefined) throw new T3Error(`no T3 project has workspaceRoot ${root}`)
  const existing = shell.threads.find(
    (t) => t.projectId === project.id && t.worktreePath !== null && normalizeProject(t.worktreePath) === normalizeProject(dir) && reuse(t),
  )
  return { project, existing }
}

/** BRIEF-6 (#535): the row's repo policy for the bundle's Policy line. `undefined`: no reader wired. `null`: the registry lists no such repo, or the row names none. */
export function policyFor(deps: Pick<StarterDeps, 'repoPolicy'>, option: ActionTarget): RepoPolicyLine | null | undefined {
  if (deps.repoPolicy === undefined) return undefined
  const repo = repoOf(option)
  return repo === null ? null : deps.repoPolicy(repo, option.labels) ?? null
}

/** INBOX-11: a builder's text plus the context bundle (its own text already holds the exit contract). */
export function withBundle(deps: Pick<StarterDeps, 'templates' | 'repoPolicy'>, action: TemplateAction, build: (option: ActionTarget, layers: readonly TemplateOverride[], reconfirmLayers: readonly TemplateOverride[], options: { autostart?: true; profile?: ProviderProfile; record?: VariableRecorder }) => string, intent: Intent): MessageFor {
  return async (option, history, overrides) => {
    // BRIEF-2: the override layers are read here, once per launch, because the builders are synchronous.
    const layers = await deps.templates?.(action, repoOf(option)) ?? []
    // VIEWS-3 (#41): only a stale row's Start or Answer thread renders a reconfirm block, so only that launch reads its template.
    const reconfirmLayers = option.status === 'stale' && (action === 'start' || action === 'answer') ? await deps.templates?.('reconfirm', repoOf(option)) ?? [] : []
    const text = build(option, layers, reconfirmLayers, { ...(overrides?.autostart === true ? { autostart: true as const } : {}), ...(overrides?.profile === undefined ? {} : { profile: overrides.profile }) })
    return history === undefined ? text : `${text}\n\n${renderBundle(option, intent, history, { exit: false, policy: policyFor(deps, option), ...(overrides?.autostart === true ? { autostart: true as const } : {}) })}`
  }
}

export function createStarter(deps: StarterDeps, branchPrefix: string) {
  const run = createThreadRunner(deps, { kind: 'start', messageFor: withBundle(deps, 'start', firstMessage, 'start'), branchPrefix, routed: true })
  return (option: ActionTarget, overrides: StartOverrides = {}): Promise<ThreadResult> => run(option, overrides)
}

/**
 * #313 Start new (reqts/row-lifecycle.md §5.2): the Start launch with `fresh`, so a thread that has ended without being settled does not
 * answer the click. The new thread becomes the subject's current one; the settle-superseded rule settles the old one.
 */
export function createStartNew(deps: StarterDeps, branchPrefix: string) {
  const run = createThreadRunner(deps, { kind: 'start', messageFor: withBundle(deps, 'start', firstMessage, 'start'), branchPrefix, routed: true, fresh: true })
  return (option: ActionTarget, overrides: StartOverrides = {}): Promise<ThreadResult> => run(option, overrides)
}

/**
 * #313 Retry: repeats steps 4 and 5 on the subject's failed launch record. The launcher holds the attempt for the record's kind, so
 * this works for a failed Answer or Fix launch as well as a Start.
 *
 * #1350: a failed launch that came from another bridge reads "Start failed" here (the shared ledger's snapshot) but is not in this bridge's
 * ledger, so `launcher.retry` has no record to repeat. With `fresh`, a subject this ledger has no record of launches fresh on this bridge
 * instead. The other bridge's record is left alone.
 */
export function createRetrier(
  launcher: Launcher,
  fresh?: { ledger: Pick<Ledger, 'latest'>; startNew: (option: ActionTarget) => Promise<ThreadResult> },
): (option: ActionTarget) => Promise<ThreadResult> {
  return async (option) => {
    if (fresh !== undefined && fresh.ledger.latest(subjectKey(option)) === undefined) return fresh.startNew(option)
    const outcome = await launcher.retry(subjectKey(option), normalizeProject(option.project), {}, option)
    const resumed = (outcome.result as { resumed?: boolean } | undefined)?.resumed === true
    return outcome.existing || resumed ? { threadId: outcome.threadId, existing: true } : { threadId: outcome.threadId }
  }
}

/**
 * PICKER-10: starts a thread that answers a story's open questions instead of
 * starting the story's work. Uses the `answer` branch prefix (not `story`, the
 * default `createStarter` uses) so an answer thread's worktree/branch never
 * collides with a later Start on the same option.
 */
export function createAnswerer(deps: StarterDeps, branchPrefix: string): (option: ActionTarget, overrides?: StartOverrides) => Promise<ThreadResult> {
  const run = createThreadRunner(deps, { kind: 'answer', messageFor: withBundle(deps, 'answer', answerMessage, 'answer'), branchPrefix })
  return async (option: ActionTarget, overrides: StartOverrides = {}): Promise<ThreadResult> => {
    if ((option.questions ?? []).length === 0) {
      throw new Error('no open questions to answer')
    }
    return run(option, overrides)
  }
}

/**
 * PICKER-48: starts a thread that investigates a `needs-review` story and
 * asks the owner a batch of questions, instead of opening the PR in a tab. Uses
 * the `review` branch prefix so its worktree never collides with a Start or
 * Answer thread on the same option.
 */
export function createReviewer(deps: StarterDeps, branchPrefix: string): (option: ActionTarget, overrides?: StartOverrides) => Promise<ThreadResult> {
  // PICKER-65: a needs-review GitHub issue can have no PR yet; reviewMessage says so instead of the starter refusing.
  return createThreadRunner(deps, { kind: 'review', messageFor: withBundle(deps, 'review', reviewMessage, 'review'), branchPrefix })
}

/**
 * PICKER-59: starts a thread that works on a blocked story's blocker. Uses
 * the `unblock` branch prefix so its worktree never collides with a Start,
 * Answer or Review thread on the same option.
 */
export function createUnblocker(deps: StarterDeps, branchPrefix: string): (option: ActionTarget, overrides?: StartOverrides) => Promise<ThreadResult> {
  return createThreadRunner(deps, { kind: 'unblock', messageFor: withBundle(deps, 'unblock', unblockMessage, 'unblock'), branchPrefix })
}

/**
 * INBOX-9: starts a thread that verifies an epic whose stories are all closed. Uses the `verify`
 * branch prefix so its worktree never collides with another button's thread on the same option.
 */
export function createVerifier(deps: StarterDeps, branchPrefix: string): (option: ActionTarget, overrides?: StartOverrides) => Promise<ThreadResult> {
  return createThreadRunner(deps, { kind: 'verify', messageFor: withBundle(deps, 'verify', verifyMessage, 'verify'), branchPrefix })
}

/**
 * docketship#313: starts a thread that drafts a story's missing Done-when and Won't sections. Uses the `define`
 * branch prefix so its worktree never collides with another button's thread on the same option.
 */
export function createDefiner(deps: StarterDeps, branchPrefix: string): (option: ActionTarget, overrides?: StartOverrides) => Promise<ThreadResult> {
  return createThreadRunner(deps, { kind: 'define', messageFor: withBundle(deps, 'define', defineMessage, 'define'), branchPrefix })
}

/**
 * docketship#952: starts a thread that posts a failing test for a defect-labeled issue. Uses the `repro`
 * branch prefix so its worktree never collides with the fix thread's `start` worktree on the same option.
 */
export function createReproducer(deps: StarterDeps, branchPrefix: string): (option: ActionTarget, overrides?: StartOverrides) => Promise<ThreadResult> {
  return createThreadRunner(deps, { kind: 'repro', messageFor: withBundle(deps, 'repro', reproMessage, 'repro'), branchPrefix })
}

/**
 * Story #718: starts a thread that walks the owner through a story that waits on approval. Uses the `approve` branch
 * prefix so its worktree never collides with another button's thread on the same option. The brief has no override
 * layer: the settings page lists no `approve` template.
 */
export function createApprover(deps: StarterDeps, branchPrefix: string): (option: ActionTarget, overrides?: StartOverrides) => Promise<ThreadResult> {
  const message: MessageFor = async (option, history, overrides) => {
    // docketship#1096: the brief renders from the launch's provider profile, like the other conversation builders.
    const text = approveMessage(option, overrides?.profile === undefined ? {} : { profile: overrides.profile })
    return history === undefined ? text : `${text}\n\n${renderBundle(option, 'approve', history, { exit: false, policy: policyFor(deps, option) })}`
  }
  return createThreadRunner(deps, { kind: 'approve', messageFor: message, branchPrefix })
}

/**
 * INBOX-11: starts a thread on any row (story, PR or env) from its ⋯ menu. The `thread` branch
 * prefix keeps its worktree apart from the other buttons'. A live thread on the worktree is reused.
 */
export function createThreadOnThis(deps: StarterDeps, branchPrefix: string): (option: ActionTarget, overrides?: StartOverrides) => Promise<ThreadResult> {
  // docketship#1096: the Thread brief renders from the launch's provider profile, like the other conversation briefs.
  return createThreadRunner(deps, {
    kind: 'thread',
    messageFor: async (option, history, overrides) => threadMessage(option, history ?? [], (await deps.templates?.('thread', repoOf(option))) ?? [], policyFor(deps, option), overrides?.profile),
    branchPrefix,
  })
}

/**
 * docketship#3266: starts the discussion thread of a needs-you card: its first message carries the card's question, the brief's parts and the hub's facts, and the thread investigates and answers.
 * The `discuss` branch prefix keeps its worktree apart from the row's own thread and from every other button's.
 */
export function createDiscusser(deps: StarterDeps, branchPrefix: string): (option: ActionTarget, overrides?: StartOverrides) => Promise<ThreadResult> {
  return createThreadRunner(deps, {
    kind: 'discuss',
    messageFor: async (option, history) => discussMessage(option, history ?? [], { policy: policyFor(deps, option) }),
    branchPrefix,
  })
}

/** docketship#823: the parking instruction for a bridge-started Fix, aimed at the first story the PR closes; empty for a PR that closes none. */
function fixParking(option: ActionTarget): string {
  const closed = /^([^#\s]+)#(\d+)$/.exec(option.closes?.[0]?.id ?? '')
  if (closed?.[1] === undefined || closed[2] === undefined) {
    // docketship#1910: a PR that closes no story gets an autostart Fix too; its questions park on the PR.
    const pr = /^pr:([^#\s]+)#(\d+)$/.exec(option.id)
    if (option.kind !== 'pr' || pr?.[1] === undefined || pr[2] === undefined) return ''
    return `\n\n${renderTemplate('_unwatched-pr', { bodyEdit: bodyEditCommand(), repo: pr[1], number: pr[2], url: option.prUrl ?? `https://github.com/${pr[1]}/pull/${pr[2]}` })}`
  }
  const [, repo, number] = closed
  return `\n\n${renderTemplate('_unwatched', { bodyEdit: bodyEditCommand(), repo, number, url: `https://github.com/${repo}/issues/${number}` })}`
}

/** The Fix brief: the fix text, the parking instruction for an autostarted one, the Context bundle and the shared rules. The bridge's Fix and the hub's `rows/{id}:fix` (docketship#2231) both build it here. */
export function fixBrief(deps: Pick<StarterDeps, 'repoPolicy' | 'gh'>): MessageFor {
  return async (option, history, overrides) => {
    // docketship#823: a Fix the bridge's autostart tick pressed has no watcher, so it parks a question on the story the PR closes instead of asking.
    const autostart = overrides?.autostart === true
    const text = await fixMessage(option, deps.gh)
    const bundle = history === undefined ? '' : `\n\n${renderBundle(option, 'fix', history, { exit: false, policy: policyFor(deps, option), ...(autostart ? { autostart: true as const } : {}) })}`
    const profile = overrides?.profile ?? FULL_PROFILE
    const { workRules, contract } = ruleVars(undefined, autostart, profile)
    return `${text}${autostart || !profile.askTool ? fixParking(option) : ''}${bundle}\n\n${workRules}\n\n${contract}`
  }
}

/**
 * INBOX-8 (#27): starts a thread that fixes a `pr` row (on the PR's own head branch) or a red `env`
 * row (on a new fix/<env-branch>-<sha7> branch). A story or epic row held for a data finding gets the
 * default `fix` worktree (docketship#703). A live thread on the worktree is reused.
 */
export function createFixer(deps: StarterDeps, branchPrefix: string): (option: ActionTarget, overrides?: StartOverrides) => Promise<ThreadResult> {
  // #565: the Fix brief ends with the same Context bundle (Policy line included) and shared rules the other briefs carry.
  const message = fixBrief(deps)
  return createThreadRunner(deps, { kind: 'fix', messageFor: message, branchPrefix, targetFor: fixTarget })
}

/** docketship#838: one cleanup worktree per repo, reused by every cleanup thread, so the runs leave no worktree behind each. */
export const CLEANUP_TARGET: WorktreeTarget = { branch: 'cleanup/records', dirName: 'cleanup-records' }

/** PICKER-34: appended to the owner's typed answer so the thread clears the question it parked. */
export const ANSWER_FOOTER =
  "(" + ownerName() + "'s answer to this story's ## Parked question, sent from the picker. Record it in the story record, remove the answered entry from ## Parked, and continue.)"

/**
 * PICKER-34: delivers the owner's typed answer. A live T3 thread on the story's worktree gets it as
 * its next message. With no live thread, the same Answer thread the Answer button starts is
 * launched, and its first message carries the typed text; `questions` are not required.
 */
export function createTurnSender(deps: StarterDeps, branchPrefix: string): (option: ActionTarget, text: string, overrides?: StartOverrides) => Promise<ThreadResult> {
  // #145: `overrides` reach only the launch branch; a live thread keeps the model it has.
  return async (option, text, overrides = {}) => {
    const root = normalizeProject(option.project)
    const { existing } = await findThread(deps.t3, root, worktreeDir(root, option), liveThread)
    if (existing !== undefined) {
      await dispatchWithFollowUp(deps.t3, deps.followUpModel, { commandId: deps.newId(), threadId: existing.id, messageId: deps.newId(), text: `${text}\n\n${ANSWER_FOOTER}` })
      return { threadId: existing.id }
    }
    const withAnswer = (o: ActionTarget, layers: readonly TemplateOverride[], reconfirmLayers: readonly TemplateOverride[], options: { profile?: ProviderProfile; record?: VariableRecorder }) => `${answerMessage(o, layers, reconfirmLayers, options)}\n\n${text}\n\n${ANSWER_FOOTER}`
    return createThreadRunner(deps, { kind: 'answer', messageFor: withBundle(deps, 'answer', withAnswer, 'answer'), branchPrefix })(option, overrides)
  }
}
