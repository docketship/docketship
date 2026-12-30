import { blockedExitLines, issueStepLines } from './brief-lines.js'
import { renderBundle, type History, type RepoPolicyLine } from './context-bundle.js'
import { GOAL_MARKER } from '../core/goal.js'
import { untrustedSection } from '../core/trust.js'
import { parseIssueUrl } from '../github-writes/issue-ref.js'
import { briefLines } from '../core/lesson-index.js'
import { FLUX_JOURNEY_REPOS, featureEntryFor, readFeatureFiles } from '../verify/feature-entry.js'
import type { CleanupRow } from '../launch/autostart.js'
import { FULL_PROFILE, type ProviderProfile } from '../core/provider-profile.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import { bodyTemplateCommand, briefCommand, capabilityVars, epicVerifyCommand, ghTokenCommand, issueStatusCommand, lessonCommand, parksDecisions, renderAction, renderTemplate, ruleVars, storyFileCommand, storyRelatedCommand, type TemplateOverride, type VariableRecorder, sandboxUpCommand, verifyLiveCommand } from './templates.js'
import { ownerName } from '../core/owner.js'

/**
 * BRIEF-1 (#103): each builder below picks a template file under src/templates/ and fills its
 * variables. Every row a builder serves has an issue URL, which gives the `-issue` template the issue's
 * repo and number (claude-conductor (retired) picker-github-ladder.md, "Lifecycle"). A row without one throws (docketship#425); the hub's row verbs refuse it first.
 * Files starting `_` are fragments a builder renders into a variable.
 */
function issueVars(option: ActionTarget, parks = false, profile: ProviderProfile = FULL_PROFILE): Record<string, string> | null {
  const ref = parseIssueUrl(option.url, 'github-exact')
  if (option.url === undefined || ref === null) return null
  const vars = { url: option.url, repo: ref.repo, number: String(ref.number), issueStatus: issueStatusCommand(), bodyTemplate: bodyTemplateCommand(), storyRelated: storyRelatedCommand() }
  const capability = capabilityVars(profile)
  return { ...vars, issueSteps: renderTemplate('_issue-steps', { ...vars, ...issueStepLines(parks, vars, option.attempt !== undefined), wakeName: capability.wakeName, noWatch: capability.noWatch, stopCap: capability.stopCap }) }
}

/** The issue variables of a row whose brief has only an `-issue` template. */
function issueVarsOrThrow(option: ActionTarget, parks?: boolean, profile?: ProviderProfile): Record<string, string> {
  const issue = issueVars(option, parks, profile)
  if (issue === null) throw new Error(`row ${option.id} has no issue url, so no brief renders for it`)
  return issue
}

function rowVars(option: ActionTarget): Record<string, string> {
  return { id: option.id, title: option.title, rung: option.rung }
}

/**
 * INBOX-5: the reconfirm block for a stale issue row, or `null` (a row that is not stale: the clock is the issue's).
 * `pass` names the template holding the Pass exit, which differs between a thread that builds and one that answers.
 */
function reconfirmFor(option: ActionTarget, issue: Record<string, string>, pass: '_reconfirm-pass-build' | '_reconfirm-pass-answer', layers: readonly TemplateOverride[], parks = false, record?: VariableRecorder): string | null {
  if (option.status !== 'stale') return null
  // docketship#1076: a thread that cannot ask (an autostart, a provider with no ask tool) parks the product call instead of ending on a question.
  const reconfirmAsk = parks ? ', write the question as a `## Parked` bullet in the issue body, add the `needs-decision` label, then end the turn.' : ', then end the turn with one batched AskUserQuestion call.'
  return renderAction('reconfirm', '_reconfirm', { ...issue, reconfirmAsk, pass: renderTemplate(pass, issue) }, layers, { record })
}

/** docketship#1515: the Start brief step for a defect whose repro thread posted its `**Repro:**` comment; empty for any other issue. */
function defectReproStep(option: ActionTarget): string {
  return option.labels?.includes('defect') === true && option.reproPosted === true ? `\n\n${renderTemplate('_defect-repro', {})}` : ''
}

/** docketship#4101: what an attempt thread is told beside the Start brief: which attempt it is, its branch, and what its N threads share; empty for any other Start. */
function attemptNote(option: ActionTarget, issue: Record<string, string>): string {
  const { attempt } = option
  return attempt === undefined ? '' : `\n\n${renderTemplate('_attempt', { ...issue, index: String(attempt.index), count: String(attempt.count), branch: attempt.branch })}`
}

/** docketship#4073: one line for each lesson the hub matched for this Start, after the static rules so the prompt cache prefix stays the same; empty when it matched none. */
function lessonsSlot(option: ActionTarget): string {
  const lines = briefLines(option.lessons ?? [])
  return lines.length === 0 ? '' : `\n\n${renderTemplate('_lessons', { lessonCommand: lessonCommand(), lines: lines.join('\n') })}`
}

/** docketship#3289: the closing section of a Start brief that quotes text by untrusted logins in fenced blocks; empty when the row carries none. */
function untrustedNote(option: ActionTarget): string {
  const section = untrustedSection(option.untrusted ?? [])
  return section === '' ? '' : `\n\n${section}`
}

export function firstMessage(option: ActionTarget, layers: readonly TemplateOverride[] = [], reconfirmLayers: readonly TemplateOverride[] = [], options: { autostart?: true; profile?: ProviderProfile; record?: VariableRecorder } = {}): string {
  // docketship#726: an autostarted thread has no watcher, so it selects the template text that parks a question where a click-started thread asks one.
  // docketship#1076: a thread whose provider has no ask tool parks the same way.
  const autostart = options.autostart === true
  const profile = options.profile ?? FULL_PROFILE
  const parks = parksDecisions(autostart, profile)
  const issue = issueVarsOrThrow(option, parks, profile)
  const reconfirm = reconfirmFor(option, issue, '_reconfirm-pass-build', reconfirmLayers, !profile.askTool, options.record)
  // A stale row's goal condition also accepts the story being dropped or done, which two of the reconfirm exits set.
  const closedExit = reconfirm === null ? '' : renderTemplate('_closed-exit', {})
  const vars = {
    ...rowVars(option),
    ...issue,
    triage: renderTemplate('_triage', {}),
    blockedExit: renderTemplate('_blocked-exit', { closedExit, ...blockedExitLines(parks) }),
    goalLead: capabilityVars(profile).goalLead,
    defectRepro: defectReproStep(option),
    lessons: lessonsSlot(option),
    ...ruleVars(undefined, autostart, profile),
  }
  // A goal row's `/goal` block (the condition, the goal and the triage line) stays whole and first; the reconfirm is its own slot after it.
  // docketship#724: the notice that nobody is watching closes the message.
  const parking = (autostart ? `\n\n${renderTemplate('_unwatched', issue)}` : !profile.askTool ? `\n\n${renderTemplate('_no-ask', issue)}` : '') + untrustedNote(option)
  if (option.goal !== undefined && option.goal !== null) return `${renderAction('start', 'start-goal-issue', { ...vars, goal: option.goal, reconfirm: reconfirm === null ? '' : `\n\n${reconfirm}` }, layers, { record: options.record })}${attemptNote(option, issue)}${parking}`
  const message = renderAction('start', 'start-issue', {
    ...vars,
    parent: option.parentId === null ? '' : renderTemplate('_parent', { parentId: option.parentId }),
    goalMarker: GOAL_MARKER,
  }, layers, { record: options.record })
  return `${reconfirm === null ? message : `${reconfirm}\n\n${message}`}${attemptNote(option, issue)}${parking}`
}

/** PICKER-10: the first message for an `action: 'answer'` thread, listing the story's open questions. */
export function answerMessage(option: ActionTarget, layers: readonly TemplateOverride[] = [], reconfirmLayers: readonly TemplateOverride[] = [], options: { profile?: ProviderProfile; record?: VariableRecorder } = {}): string {
  // docketship#1096: a provider with no ask tool renders the steps and contract that park the product call, as an autostarted Answer does.
  const profile = options.profile ?? FULL_PROFILE
  const parks = !profile.askTool
  const issue = issueVarsOrThrow(option, parks, profile)
  const questions = (option.questions ?? []).map((question, index) => `${index + 1}. ${question}`).join('\n')
  const message = renderAction('answer', 'answer-issue', { ...rowVars(option), ...issue, questions, contract: ruleVars(undefined, false, profile).contract }, layers, { record: options.record })
  // INBOX-5: a stale needs-input row's thread reconfirms the story before it takes the answers.
  const reconfirm = reconfirmFor(option, issue, '_reconfirm-pass-answer', reconfirmLayers, parks, options.record)
  return reconfirm === null ? message : `${reconfirm}\n\n${message}`
}

/**
 * docketship#1096: how a brief whose body is a conversation with the owner ends the turn when it needs his input.
 * An ask-tool provider asks one batched question; a no-ask provider parks each question where he answers in the issue.
 * The full-profile sentences reproduce the text the templates carried before profiles existed.
 */
const settleAsk = (parks: boolean): string =>
  parks
    ? 'Write each open question as a bullet under `## Parked` in the issue body, add the `needs-decision` label, and end the turn.'
    : 'End the same turn with one AskUserQuestion call (up to four questions, each with real options).'
const settleAskMid = (parks: boolean): string =>
  parks
    ? 'write your question as a bullet under `## Parked` in the issue body, add the `needs-decision` label, and end the turn; ' + ownerName() + '\'s answer settles the story as ready, active, or blocked with a sharper reason'
    : 'end the turn with one AskUserQuestion call (up to four questions, each with real options) whose answers settle the story as ready, active, or blocked with a sharper reason'
const reproParkOrAsk = (parks: boolean): string =>
  parks
    ? 'write the question as a bullet under `## Parked` in the issue body, add the `needs-decision` label, and end the turn'
    : 'end the turn with one batched AskUserQuestion call (up to four questions, each with real options)'
const approveExplain = (parks: boolean): string =>
  parks
    ? 'Explain the story to ' + ownerName() + ' in one plain chat message, in plain English that a reader with no context on the repo follows.'
    : 'Explain the story to ' + ownerName() + ' inside the AskUserQuestion question text, as one question, in plain English that a reader with no context on the repo follows.'
const approveChoice = (parks: boolean): string =>
  parks
    ? 'The choice is: approve the story, and not yet. Write the question as a bullet under `## Parked` in the issue body, add the `needs-decision` label, and end the turn; the recommended option goes first, as the contract below says.'
    : 'The options are: approve the story, and not yet. The recommended option goes first, as the contract below says.'

/**
 * PICKER-48: the first message for an `action: 'review'` thread. The thread
 * investigates, posts what it found as its own message, then ends the turn
 * with one batched question whose answers settle the story's status.
 * `deferred` takes a date (BRIEF-5): `issue-status --until <date> <repo> <n> deferred`.
 */
export function reviewMessage(option: ActionTarget, layers: readonly TemplateOverride[] = [], _reconfirmLayers: readonly TemplateOverride[] = [], options: { profile?: ProviderProfile; record?: VariableRecorder } = {}): string {
  // docketship#1096: a provider with no ask tool parks its questions in the story record instead of ending on a question.
  const profile = options.profile ?? FULL_PROFILE
  const vars = { settle: settleAsk(!profile.askTool), brief: briefCommand(), contract: ruleVars(undefined, false, profile).contract }
  // INBOX-7 (#26): a PR row in `review` has no story record to settle; the thread reports on the PR and the owner marks it reviewed in the picker.
  if (option.kind === 'pr' && option.aiReview !== undefined) {
    const { procedure, levels } = option.aiReview
    // docketship#2349: an `ai-review` repo's thread reports in a findings block and asks nobody, so the brief has no `settle` ask.
    return renderAction('review', 'review-ai-pr', { title: option.title, prUrl: option.prUrl ?? option.url ?? option.id, headSha: option.headSha ?? 'the current head', procedure, levels: levels.join(', '), exampleLevel: levels[0] ?? 'M', contract: vars.contract }, layers, { record: options.record })
  }
  // docketship#4303: a red PR that fails `moscow-review` gets the repo's MoSCoW review comment over its head sha, and no code.
  if (option.kind === 'pr' && option.moscowReview === true) {
    const prUrl = option.prUrl ?? option.url ?? option.id
    // docketship#5181: the comment posts as the App, so the brief names the repo the token lookup takes (the PR url's owner/repo).
    const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\//.exec(prUrl)?.[1] ?? '<owner/repo>'
    return renderAction('review', 'review-moscow-pr', { title: option.title, prUrl, repo, prNumber: /\/pull\/(\d+)/.exec(prUrl)?.[1] ?? '<number>', ghToken: ghTokenCommand(), headSha: option.headSha ?? 'the current head', contract: vars.contract }, layers, { record: options.record })
  }
  if (option.kind === 'pr') {
    return renderAction('review', 'review-pr', { title: option.title, prUrl: option.prUrl ?? option.url ?? option.id, holdReason: option.holdReason ?? 'a review hold applies', ...vars }, layers, { record: options.record })
  }
  const issue = issueVarsOrThrow(option, !profile.askTool, profile)
  const prLine = option.prUrl === undefined ? renderTemplate('_review-no-pr', {}) : renderTemplate('_review-pr', { prUrl: option.prUrl })
  return renderAction('review', 'review-issue', { ...rowVars(option), ...issue, prLine, ...vars }, layers, { record: options.record })
}

/**
 * PICKER-59: the first message for an Unblock thread, started from a Blocked
 * row's ⋯ menu. The thread checks whether the story's blocker still holds,
 * posts what it found, then clears the blocker itself or asks the owner one
 * batched question, and ends by setting the story's status.
 */
export function unblockMessage(option: ActionTarget, layers: readonly TemplateOverride[] = [], _reconfirmLayers: readonly TemplateOverride[] = [], options: { profile?: ProviderProfile; record?: VariableRecorder } = {}): string {
  // docketship#1096: a provider with no ask tool parks the sharper question in the story record instead of asking it.
  const profile = options.profile ?? FULL_PROFILE
  const issue = issueVarsOrThrow(option, !profile.askTool, profile)
  const reason =
    option.blockedReason === undefined
      ? renderTemplate('_unblock-no-reason', {})
      : renderTemplate('_unblock-reason', { blockedReason: option.blockedReason })
  return renderAction('unblock', 'unblock-issue', { ...rowVars(option), ...issue, reason, settle: settleAskMid(!profile.askTool), contract: ruleVars(undefined, false, profile).contract }, layers, { record: options.record })
}

/**
 * INBOX-9: the first message for a Verify thread, started from an epic row whose stories are all closed.
 * The thread checks the epic's Done when against develop, writes the evidence file and runs `epic-verify`.
 */
export function verifyMessage(option: ActionTarget, layers: readonly TemplateOverride[] = [], _reconfirmLayers: readonly TemplateOverride[] = [], options: { autostart?: true; profile?: ProviderProfile; record?: VariableRecorder } = {}): string {
  const profile = options.profile ?? FULL_PROFILE
  const issue = issueVars(option, false, profile)
  if (issue === null) throw new Error(`epic ${option.id} has no GitHub issue to verify`)
  // An automatic verify must never inherit a repo override that closes epics or approves stories.
  if (options.autostart === true) return renderAction('verify', 'verify-issue-auto', { ...rowVars(option), ...issue, storyFile: storyFileCommand(), contract: ruleVars(undefined, false, profile).contract }, [], { record: options.record })
  return renderAction('verify', 'verify-issue', { ...rowVars(option), ...issue, epicVerify: epicVerifyCommand(), contract: ruleVars(undefined, false, profile).contract }, layers, { record: options.record })
}

/**
 * docketship#313: the first message for a Define thread, started from a story row whose issue lacks a `## Done when`.
 * The thread drafts the Done-when and Won't sections from the repo's story skeleton and patches the issue body.
 */
export function defineMessage(option: ActionTarget, layers: readonly TemplateOverride[] = [], _reconfirmLayers: readonly TemplateOverride[] = [], options: { profile?: ProviderProfile; record?: VariableRecorder } = {}): string {
  // docketship#1096: a provider with no ask tool renders the steps and contract that park a question, as every other no-ask brief does.
  const profile = options.profile ?? FULL_PROFILE
  const issue = issueVars(option, !profile.askTool, profile)
  if (issue === null) throw new Error(`story ${option.id} has no GitHub issue to define`)
  return renderAction('define', 'define-issue', { ...rowVars(option), ...issue, contract: ruleVars(undefined, false, profile).contract }, layers, { record: options.record })
}

/**
 * The two parts of a repro brief that differ by repo: the step that names the feature file to drive, and how a `journey:` check runs.
 * docketship#4453: a flux repo has its own map and runner. Any other repo gets the feature file whose Covers line matches the defect's title,
 * or the instruction to pick the closest, and the picker sandbox.
 */
function reproSteps(option: ActionTarget, repo: string): { featureEntry: string; journeyRun: string } {
  if (FLUX_JOURNEY_REPOS.has(repo)) {
    return {
      featureEntry: 'Flux keeps its feature map in `.ai/skills/verify-flux/features/`. Read the `README.md` there, pick the feature file that covers this defect (its "Driving it with flux-ctl" section lists the commands), and name it in your comment; if none fits, say so there.',
      journeyRun: 'a `- <name>: <step>; <step>` bullet under `## Journeys` in that feature file; run `scripts/flux-ctl up`, then `scripts/flux-ctl journey <feature>/<name>`, and run `scripts/flux-ctl down` after your last run, whether it passed or failed (read any `evidence` file you need first, because `down` deletes them); `"result":"error"` means the journey did not run, so it is not the repro',
    }
  }
  return { featureEntry: pickerFeatureEntry(option), journeyRun: `\`${verifyLiveCommand()}\`, against \`${sandboxUpCommand()}\`` }
}

function pickerFeatureEntry(option: ActionTarget): string {
  const entry = featureEntryFor(option.title, readFeatureFiles(option.project))
  if (entry !== null) return `Drive the feature that covers this defect: \`verify/features/${entry}\` (its "Driving it with \`docketship drive\`" section lists the commands). Name this entry in your comment.`
  return 'No feature file under verify/features/ covers this defect by name. Read verify/features/README.md, pick the closest feature file, and name it in your comment; if none fits, say so there.'
}

/**
 * docketship#952: the first message for a Repro thread, started from a defect-labeled issue that has no `**Repro:**` comment.
 * The thread posts a failing `journey:` or `test:` with its output on the issue, writes no fix and stops.
 */
export function reproMessage(option: ActionTarget, layers: readonly TemplateOverride[] = [], _reconfirmLayers: readonly TemplateOverride[] = [], options: { profile?: ProviderProfile; record?: VariableRecorder } = {}): string {
  const profile = options.profile ?? FULL_PROFILE
  const issue = issueVars(option, false, profile)
  if (issue === null) throw new Error(`defect ${option.id} has no GitHub issue to reproduce`)
  return renderAction('repro', 'repro-issue', { ...rowVars(option), ...issue, ...reproSteps(option, issue.repo ?? ''), verifyLive: verifyLiveCommand(), sandboxUp: sandboxUpCommand(), parkOrAsk: reproParkOrAsk(!profile.askTool), contract: ruleVars(undefined, false, profile).contract }, layers, { record: options.record })
}

/**
 * Story #718: the first message for an Approve thread. The thread explains the story to the owner inside an AskUserQuestion
 * question and adds the `approved` label only after he answers yes. The drafting problems on the row (`option.lint`) go
 * into the message so the thread can offer the fix beside the approval.
 */
export function approveMessage(option: ActionTarget, options: { profile?: ProviderProfile; record?: VariableRecorder } = {}): string {
  // docketship#1096: a provider with no ask tool explains in a plain chat message and parks the approve/not-yet choice where the owner answers in the issue.
  const profile = options.profile ?? FULL_PROFILE
  const parks = !profile.askTool
  const issue = issueVars(option, parks, profile)
  if (issue === null) throw new Error(`story ${option.id} has no GitHub issue to approve`)
  const lint = option.lint === undefined || option.lint.length === 0
    ? ''
    : ` The picker found these drafting problems in the issue: ${option.lint.join('; ')}. When one of them is a bold "**Done when**" line, offer the one-line fix as an option in the same question (replace that line with a "## Done when" heading and PATCH the issue body: gh api repos/${issue.repo}/issues/${issue.number} -X PATCH -F body=@file), and apply it only after ${ownerName()} picks it.`
  return renderTemplate('approve-issue', { ...rowVars(option), ...issue, lint, explain: approveExplain(parks), choice: approveChoice(parks), contract: ruleVars(undefined, false, profile).contract })
}

/**
 * docketship#838: the first message of a repo's cleanup thread. It lists every covered story with its problem, and tells the thread to pick
 * an epic, write the Done-when, write the `## Related` section from `story related`, correct its `blocked_by` links, and park under `## Parked` with `needs-decision` what only the owner can settle.
 */
export function cleanupMessage(repo: string, rows: readonly CleanupRow[]): string {
  const list = rows.map((r) => `- #${r.number} "${r.title}" (${r.url}): ${r.problem}`).join('\n')
  return renderTemplate('cleanup-repo', { repo, count: String(rows.length), rows: list, bodyTemplate: bodyTemplateCommand(), storyRelated: storyRelatedCommand() })
}

/** docketship#4855: the first message of a lesson's promote thread. */
export function promoteLessonMessage(plan: { id: string; repo: string; rule: string; rulePath: string; branch: string; base: string; stories: number; helped: number; harmed: number }): string {
  const { id, repo, rule, rulePath, branch, base } = plan
  return renderTemplate('promote-lesson', { lesson: id, repo, rule, rulePath, branch, base, stories: String(plan.stories), helped: String(plan.helped), harmed: String(plan.harmed), ghToken: ghTokenCommand() })
}

const DISCUSS_LIMITS = { question: 1200, part: 600 } as const

const squash = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`
}

/** `owner/repo#12` as the issue's URL; anything else comes back as it is. */
const issueUrlOfRef = (ref: string): string => {
  const at = ref.lastIndexOf('#')
  return at < 0 ? ref : `https://github.com/${ref.slice(0, at)}/issues/${ref.slice(at + 1)}`
}

/** docketship#419: the owner's step on a card (`decision.ownerRun`), one bullet per part, so a discussion thread reads what the owner is asked to run. Empty when the card has none. */
function discussOwnerRunLines(option: ActionTarget): string[] {
  const run = option.decision?.ownerRun
  if (run === undefined) return []
  const lines = ["- Owner's step:"]
  if (run.where !== null) lines.push(`  - Where: ${squash(run.where, DISCUSS_LIMITS.part)}`)
  if (run.when !== null) lines.push(`  - When: ${squash(run.when, DISCUSS_LIMITS.part)}`)
  if (run.changes !== null) lines.push(`  - Changes: ${squash(run.changes, DISCUSS_LIMITS.part)}`)
  if (run.pasteBack !== null) lines.push(`  - Paste back: ${squash(run.pasteBack, DISCUSS_LIMITS.part)}`)
  for (const [i, step] of (run.steps ?? []).entries()) lines.push(`  - Step ${i + 1}: ${squash(step, DISCUSS_LIMITS.part)}`)
  if (run.commands.length > 0) lines.push('  - Commands to run:', '    ```', ...run.commands.map((c) => `    ${c}`), '    ```')
  return lines
}

function discussBriefLines(option: ActionTarget): string {
  const brief = option.decision?.brief
  const run = discussOwnerRunLines(option)
  if (brief === undefined) {
    const rec = option.decision?.recommendation
    return [`- ${option.decision?.noBrief ?? 'The thread wrote no brief for this card.'}`, ...(rec === undefined ? [] : [`- Recommendation: ${squash(rec, DISCUSS_LIMITS.part)}`]), ...run].join('\n')
  }
  return [`- What: ${squash(brief.what, DISCUSS_LIMITS.part)}`, `- Why owner: ${squash(brief.why, DISCUSS_LIMITS.part)}`, `- Evidence: ${squash(brief.evidence, DISCUSS_LIMITS.part)}`, `- Recommendation: ${squash(brief.recommendation, DISCUSS_LIMITS.part)}`, `- Options: ${squash(brief.options, DISCUSS_LIMITS.part)}`, ...run].join('\n')
}

function discussFactLines(option: ActionTarget): string {
  const facts = option.decision?.facts
  const own: string[] = []
  if (option.checks !== undefined && facts === undefined) own.push(`CI at the head: ${option.checks}`)
  if (option.holdReason !== undefined && option.holdReason !== '') own.push(`Merge hold: ${option.holdReason}`)
  if (option.mergeVerdict !== undefined) own.push(`Merge verdict: ${option.mergeVerdict}`)
  if (facts !== undefined) {
    own.push(`CI: ${facts.ci.state}${facts.ci.sha === null ? '' : ` at ${facts.ci.sha.slice(0, 7)}`}`)
    if (facts.heldFiles.length > 0) own.push(`Held files: ${facts.heldFiles.map((f) => (f.added === null || f.removed === null ? f.path : `${f.path} (+${f.added} -${f.removed})`)).join(', ')}`)
    own.push(`Size: ${facts.size.files} file${facts.size.files === 1 ? '' : 's'}${facts.size.added === null || facts.size.removed === null ? '' : `, +${facts.size.added} -${facts.size.removed}`}${facts.size.truncated ? ' (list truncated)' : ''}`)
    own.push(`Opened: ${facts.createdAt}`)
    if (facts.closes.length > 0) own.push(`Closes: ${facts.closes.join(', ')}`)
  }
  const unique = [...new Set(own)]
  return unique.length === 0 ? '- The hub holds no facts beyond the card.' : unique.map((line) => `- ${line}`).join('\n')
}

function discussLinkLines(option: ActionTarget, history: History): string {
  const lines: string[] = []
  if (option.kind === 'pr') {
    if (option.prUrl !== undefined) lines.push(`- PR: ${option.prUrl}`)
    for (const closed of option.closes ?? []) lines.push(`- Issue the PR closes: ${issueUrlOfRef(closed.id)}`)
  } else if (option.url !== undefined && option.url !== '') lines.push(`- Issue: ${option.url}`)
  if (Array.isArray(history) && history[0] !== undefined) lines.push(`- Last thread on this row: ${history[0].title} (${history[0].threadId})`)
  return lines.length === 0 ? '- This row has no issue or PR link; use the context below.' : lines.join('\n')
}

/** The decision-recording step of the discussion brief: one comment on the PR for a PR row, else on the issue, then the settle block. */
function discussDecideLines(option: ActionTarget): string {
  const url = option.kind === 'pr' ? (option.prUrl ?? option.url) : option.url
  const found = url === undefined ? null : /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)/.exec(url)
  const post = found === null
    ? 'This row has no issue or PR link, so state the decision in your reply.'
    : `\`gh ${found[2] === 'pull' ? 'pr' : 'issue'} comment ${found[3]} --repo ${found[1]} --body "${ownerName()} decided: <option>"\``
  return `${post}\nThat comment is the only write this thread makes. Then end the final message with this block, verbatim:\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________`
}

/**
 * docketship#3266: the first message of the discussion thread a card's Discuss in T3 button starts. The card's question, the brief's five parts, the hub's facts and the links open it;
 * the context bundle closes it. The thread investigates and answers; its one write is the comment that records the owner's decision.
 */
export function discussMessage(option: ActionTarget, history: History, options: { policy?: RepoPolicyLine | null } = {}): string {
  const decision = option.decision
  const bundle = renderBundle(option, 'discuss', history, { exit: false, ...(options.policy === undefined ? {} : { policy: options.policy }) })
  return renderTemplate('discuss', {
    type: option.kind ?? 'story',
    question: decision === undefined ? option.title : squash(decision.question, DISCUSS_LIMITS.question),
    why: decision === undefined ? 'The row waits on ' + ownerName() + '.' : squash(decision.why, DISCUSS_LIMITS.part),
    brief: discussBriefLines(option),
    facts: discussFactLines(option),
    links: discussLinkLines(option, history),
    decide: discussDecideLines(option),
    bundle,
  })
}
