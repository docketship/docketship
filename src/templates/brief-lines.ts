import { questionsCommentText } from '../core/brief.js'
import { ownerName } from '../core/owner.js'
import { bindableVerbsLine } from '../core/option-binding.js'
import { THE_OWNER } from '../core/owner-mentions.js'
/**
 * docketship#1430: the lines of a brief partial that differ with the thread. Each partial under src/templates/ is one file;
 * the renderer substitutes variables and nothing else, so the differing lines arrive here as whole-line variables.
 * Two axes: a thread that asks the owner through AskUserQuestion or parks its questions in the issue body (`parks`),
 * and a provider that reaches T3's MCP tools or does not (`mcp`).
 */

/** The comment a parked bullet carries, as the brief shows it to a thread: one question, the recommended option first. */
const PARKED_QUESTIONS_EXAMPLE = questionsCommentText([
  {
    question: 'Merge #12 now?',
    header: 'Merge',
    multiSelect: false,
    options: [
      { label: 'Merge now (Recommended)', description: 'CI is green on abc1234' },
      { label: 'Hold', description: 'Wait for a review' },
    ],
  },
])

/** The `{{variables}}` of `_cap-secrets`, `_cap-checks-wake` and `_cap-wait-rules` for a provider with or without T3's MCP tools. */
export function capabilityLines(mcp: boolean): Record<'secretsStep' | 'checksWakeStep' | 'waitLead' | 'nonPrWait' | 'timedCheckBack' | 'mergeCheckBack', string> {
  if (mcp) {
    return {
      secretsStep: 'call T3 `request_secret` for a secret value; never write the secret value in a message, file or commit. Pass the returned secret reference to the tool that needs it.',
      checksWakeStep:
        "Arm the wake first: start a background task or monitor whose task ID Claude passes to t3_background_wait. It never names a PR: the bridge watches every PR's checks and merges it, so a thread with no other work settles instead of waiting on CI. Example: `WAITING ON CHECKS: the full test suite (t3_background_wait)`.",
      waitLead:
        'a command this thread starts and must read. Arm a wake that fires when it finishes, then end with a `WAITING ON CHECKS:` line naming it. After starting a background task or monitor that Claude waits on, call t3_background_wait with its task ID before the turn ends; T3 then keeps the thread in Working instead of the inbox. Skip it for a dev server or anything else left running. The wakes are a background task or monitor for a command, and the completion notification or task_status for a subagent.',
      nonPrWait: '',
      timedCheckBack: 'Never schedule_task a timed check-back',
      mergeCheckBack:
        "\n- Before a merge: delete any check-back this thread scheduled (find it with list_scheduled_tasks, then delete_scheduled_task). The bridge watches every PR and stops a thread's watches when it settles.",
    }
  }
  return {
    secretsStep: 'never write a secret value in a message, file or commit. When a step needs a secret value Claude does not hold, write it as a `## Parked` bullet naming the secret and where ' + ownerName() + ' sets it, then end the turn.',
    checksWakeStep:
      "No wake needs arming first: the bridge watches every PR's checks and merges it, so a thread with nothing left to do settles instead of waiting on CI. It never names a PR. Example of the only remaining use: `WAITING ON CHECKS: the deploy to finish (bridge wake)`.",
    waitLead: 'run a command in the foreground and read its result before the turn ends.',
    nonPrWait: ' End with a `WAITING ON CHECKS:` line only for a check the bridge reports that is not a PR.',
    timedCheckBack: 'Start no timed check-back',
    mergeCheckBack: '',
  }
}

/** The `{{variables}}` of `_contract`. `previewRef` and `askGateNote` come from `capabilityVars` and only the asking text uses them. */
export function contractLines(parks: boolean, capability: { previewRef: string; askGateNote: string }): Record<string, string> {
  if (parks) {
    return {
      contextRule: "Put every link, file path and step a parked question depends on in its `## Parked` bullet in the issue body. Nobody reads this thread's chat, so chat text is never the only copy.",
      cardPlace: 'park a decision card under `## Parked`',
      highHeader: "The card's first line starts with",
      askGateNote: '',
      recommendLead: `Every \`## Parked\` bullet carries Claude's recommendation and the default Claude takes, with the reason in one fact. Under the question, indent one line holding the options as AskUserQuestion's \`questions\` array in a comment, such as \`${PARKED_QUESTIONS_EXAMPLE}\`. The recommended option comes first, its label ends \`(Recommended)\`, and its description is the reason. The card reads this comment before the bullet's prose, so also write the options in the bullet for a reader on GitHub.`,
      recommendUnit: 'bullet',
      whichNamer: 'the bullet',
      actorRule: 'Parked text names "Claude" for the thread\'s action and "' + ownerName() + '" for their own, never "I" or "you".',
      decisionEnding:
        'write each question as a bullet under `## Parked` in the issue body, add the `needs-decision` label (gh issue edit <issue url> --add-label needs-decision), and end the turn without waiting. ' + ownerName() + ' answers in the issue and removes the label, and the bridge starts the story again.',
      decisionKind: 'a `## Parked` bullet',
      optionsShape: 'a `questions` array',
      bindableVerbs: bindableVerbsLine(),
      liveAsk: '',
    }
  }
  return {
    contextRule: `Put every link, file path and step a question depends on in the AskUserQuestion question text${capability.previewRef}. Chat text before the call is a courtesy copy, because T3 often shows ${ownerName()} only a one-line summary of it.`,
    cardPlace: 'put a decision card in the question text (or a preview file the question text names)',
    highHeader: 'The question header starts with',
    askGateNote: capability.askGateNote,
    recommendLead:
      'Every AskUserQuestion question carries Claude\'s recommendation: the recommended option goes first, its label ends with "(Recommended)", its description gives the reason in one fact, and the chat message before the call states the same recommendation.',
    recommendUnit: 'question',
    whichNamer: "the option's description",
    // REGEX-247: the ask-gate rejects "the owner", so an install with no owner configured writes to the reader as "you".
    actorRule:
      ownerName() === THE_OWNER
        ? 'AskUserQuestion text names "Claude" for the thread\'s action and writes to the reader as "you" for their own, never "I" or "the owner", and an option\'s label and description name the same actor.'
        : 'AskUserQuestion text names "Claude" for the thread\'s action and "' + ownerName() + '" for their own, never "I" or "you", and an option\'s label and description name the same actor.',
    decisionEnding: 'end the turn with one AskUserQuestion call (up to four questions, each with real options).',
    decisionKind: 'an AskUserQuestion call',
    optionsShape: "AskUserQuestion's `questions` array",
    bindableVerbs: bindableVerbsLine(),
    liveAsk: ' A thread that can ask live passes the same object to AskUserQuestion.',
  }
}

/** The `{{variables}}` of `_blocked-exit`: the goal condition's EITHER clause for a thread that asks or parks. */
export function blockedExitLines(parks: boolean): Record<'blockedClause' | 'parkedClause', string> {
  if (parks) {
    return {
      blockedClause: '`blocked` and the final message names the reason',
      parkedClause:
        '`## Parked` written and `needs-decision` added (each open question a bullet under `## Parked` in the issue body, the `needs-decision` label on the issue) and the final message names the reason, OR ',
    }
  }
  return { blockedClause: '`blocked` or `needs-input` and the final message names the reason and carries the AskUserQuestion call', parkedClause: '' }
}

/**
 * The PR lines of `_issue-steps` steps 3 and 4. A story started once gets both duplicate-PR rules and a closing line. An attempt (docketship#4101) gets neither rule,
 * since its siblings' PRs are expected, and says `Refs #N`: merging an attempt that was not kept then cannot close the story.
 */
function prStepLines(attempt: boolean, repo: string, number: string): Record<'openPrRule' | 'prRules', string> {
  if (attempt) {
    return {
      openPrRule: "Otherwise go on: the other attempts of this story open their own PRs, and an open one stops nothing.",
      prRules: `The PR body must contain: Refs #${number}. Write no closing keyword for #${number}, and replace the body template's closing line with that Refs line: Keep this one writes the closing line into the one PR that is kept.`,
    }
  }
  const list = `gh pr list --repo ${repo} --state all --search ${number}`
  return {
    openPrRule: `Otherwise run \`${list}\`. If another thread has an open PR for this story, do not start a second: build on no open PR's branch unless the story's \`blocked_by\` links name it, and end the turn with the settle block; the row already reads in-review from that PR, and the bridge watches it.`,
    prRules: `The PR body must contain: Closes #${number}. If the story record's ## Parked section lists a remainder this PR does not build, write Refs #${number} instead. Immediately before \`gh pr create\`, run \`${list}\` again. If another thread has an open PR for this story, open no PR, delete the thread's own branch if it holds nothing else, and end the turn with the settle block. Immediately after \`gh pr create\`, run that \`gh pr list\` once more. If an open PR with a lower number names this story, close the thread's own PR with \`gh pr close <number> --comment "duplicate of #<lower number>"\` and end the turn with the settle block; the lower number wins, so two simultaneous creates leave one PR.`,
  }
}

/** The `{{variables}}` of `_issue-steps` that name the issue and the status command: steps 2 and 6 for a thread that asks or parks, and the PR lines of steps 3 and 4. */
export function issueStepLines(parks: boolean, issue: { issueStatus: string; repo: string; number: string; url: string }, attempt = false): Record<'inputStep' | 'goalAlso' | 'openPrRule' | 'prRules', string> {
  const { issueStatus, repo, number, url } = issue
  const pr = prStepLines(attempt, repo, number)
  if (parks) {
    return {
      ...pr,
      inputStep: `write each open question as a bullet under \`## Parked\` in the issue body (gh api repos/${repo}/issues/${number} -X PATCH -F body=@file), add the \`needs-decision\` label (gh issue edit ${url} --add-label needs-decision), and end the turn. If the story is blocked, run: ${issueStatus} ${repo} ${number} blocked "<reason>", then end the turn.`,
      goalAlso: '`blocked` (set in step 2), or `## Parked` is written and `needs-decision` is added (step 2), and your final message names the reason.',
    }
  }
  return {
    ...pr,
    inputStep: `run: ${issueStatus} ${repo} ${number} needs-input "<question>" (or blocked, or ready, with a reason in place of needs-input), then end the turn with one batched AskUserQuestion call (up to four questions, each with real options).`,
    goalAlso: '`blocked` or `needs-input` (set in step 2) and your final message names the reason and carries the AskUserQuestion call.',
  }
}
