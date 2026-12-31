import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { threadMessage } from '../../src/templates/context-bundle.js'
import { answerMessage, approveMessage, defineMessage, firstMessage, reviewMessage, unblockMessage } from '../../src/templates/briefs.js'
import { ENDING_NUDGE, ENDING_NUDGE_AUTOSTART } from '../../src/t3/ending.js'
import { DEFAULT_TEMPLATE_DIR, policyCommand, recordVariables, renderTemplate, ruleVars } from '../../src/templates/templates.js'
import { ROWS } from '../fixtures/brief/rows.js'
import { renderedBriefs } from '../helpers/rendered-briefs.js'
import { withPointedRules, withRules } from '../helpers/rule-files.js'
import { tmpDir } from '../helpers/tmp.js'

describe('BRIEF-1: action messages render from template files', () => {
  it('ships one file per partial: no -autostart or -nomcp twin (docketship#1430)', () => {
    expect(readdirSync(DEFAULT_TEMPLATE_DIR).filter((file) => /autostart|nomcp/.test(file))).toEqual([])
  })

  it('ships a default template file for every action', () => {
    const files = readdirSync(DEFAULT_TEMPLATE_DIR)
    for (const action of ['start-issue', 'answer-issue', 'review-issue', 'unblock-issue', 'define-issue', 'approve-issue', 'thread', 'wake']) {
      expect(files).toContain(`${action}.md`)
    }
  })

  it('a template naming a variable the row does not supply fails naming the variable and the template', () => {
    const dir = tmpDir('brief-')
    writeFileSync(join(dir, 'review-issue.md'), 'Review {{id}} for {{reviewer}}\n')
    expect(() => renderTemplate('review-issue', { id: 'BRIEF-1' }, dir)).toThrow(
      'template review-issue.md names {{reviewer}}, which the row does not supply',
    )
  })

  it('an edited template file changes the rendered message', () => {
    const dir = tmpDir('brief-')
    writeFileSync(join(dir, 'wake.md'), 'Edited: {{event}}\n')
    expect(renderTemplate('wake', { event: 'checks finished' }, dir)).toBe('Edited: checks finished')
  })

  it('the Thread on this default renders for a row with every variable filled', () => {
    const text = threadMessage(ROWS['start-issue'], [])
    expect(text.startsWith('Thread on this story row. Read the context below.')).toBe(true)
    expect(text).toContain('\nContext\n')
    expect(text).not.toContain('{{')
  })

  it('the Wake default renders for a row with every variable filled', () => {
    const vars = { id: 'BRIEF-1', title: 'A title', prUrl: 'https://github.com/o/r/pull/9', event: 'checks finished: failure' }
    const text = renderTemplate('wake', { ...vars, ...ruleVars() })
    for (const value of Object.values(vars)) expect(text).toContain(value)
    expect(text).not.toContain('{{')
  })
})

const BANNER = '____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'
const WAIT_KINDS = ['WAITING ON CHECKS:', 'WAITING ON MERGE <ref>:', 'WAITING ON OWNER:', 'WAITING ON PERSON @<login>:', 'WAITING ON UNTIL ']
const WAKE_VARS = { id: 'BRIEF-1', title: 'A title', prUrl: 'https://github.com/o/r/pull/9', event: 'checks finished: failure', ...ruleVars() }

describe('BRIEF-4: the defaults carry the contract and the work rules', () => {
  it('the Start brief and ending nudges name the close-wait form', () => {
    expect(withRules(firstMessage(ROWS['start-issue']))).toContain('WAITING ON #N')
    expect(ENDING_NUDGE).toContain('WAITING ON #N')
  })
  // #1610: a thread's test runs lose CPU to the bridge. #1741: `taskpolicy -b` clamped each test's `git` to background
  // priority, and one `git commit` took 12 to 32 s at load 50+; `nice -n 10` keeps git at default speed below the bridge.
  it('work rules and Start brief run every test command under `nice -n 10`, never `taskpolicy -b`', () => {
    for (const text of [withRules(ruleVars().workRules), withRules(firstMessage(ROWS['start-issue']))]) {
      expect(text).toContain('`nice -n 10 pnpm exec vitest run --maxWorkers=2 <test file>`')
      expect(text).toContain('`nice -n 10 pnpm test:full`')
      expect(text).not.toMatch(/(?<!nice -n 10 )pnpm exec vitest run/)
      expect(text).not.toMatch(/(?<!nice -n 10 )pnpm test:full/)
      expect(text).not.toContain('taskpolicy -b')
      expect(text).toContain("`nice -n 10` gives test runs less CPU than the bridge, so the picker page stays current while many threads test, and it leaves each test's `git` at full speed")
    }
  })
  it('work rules and Start brief ask for secrets privately and never write their values', () => {
    for (const text of [withRules(ruleVars().workRules), withRules(firstMessage(ROWS['start-issue']))]) {
      expect(text).toContain('request_secret')
      expect(text).toMatch(/never write (?:the )?(?:secret )?value in (?:a )?message, file or commit/i)
    }
  })
  const six: Record<string, string> = withPointedRules({
    Start: firstMessage(ROWS['start-issue']),
    Answer: answerMessage(ROWS['answer-issue']),
    Review: reviewMessage(ROWS['review-issue']),
    Unblock: unblockMessage(ROWS['unblock-issue']),
    Define: defineMessage(ROWS['define-issue']),
    'Thread on this': withRules(threadMessage(ROWS['start-issue'], [])),
    Wake: withRules(renderTemplate('wake', WAKE_VARS)),
  })
  for (const [name, text] of Object.entries(six)) {
    it(`${name} carries the settle banner, the five typed WAITING ON kinds, and the skill override`, () => {
      expect(text).toContain(BANNER)
      for (const kind of WAIT_KINDS) expect(text).toContain(kind)
      expect(text).not.toMatch(/WAITING ON:/)
      expect(text).toMatch(/overrides any installed docketship skill/)
    })
  }

  for (const [name, text] of Object.entries(six)) {
    it(`${name} describes WAITING ON CHECKS as a command the thread started, never a PR`, () => {
      expect(text).toContain('It never names a PR')
      expect(text).not.toContain('watch_pull_request')
    })
  }

  const workers: Record<string, string> = {
    'start-issue': withRules(firstMessage(ROWS['start-issue'])),
    'start-goal-issue': withRules(firstMessage(ROWS['start-goal-issue'])),
    'Thread on this': six['Thread on this'] ?? '',
    Wake: six.Wake ?? '',
  }
  for (const [name, text] of Object.entries(workers)) {
    it(`${name} names the follow-up rule, the count line rule, and the Never ask James list`, () => {
      expect(text).toContain('Follow-ups: a Must or Should finding on this pull request\'s own diff (yours or a reviewer\'s) is fixed in this pull request and reviewed again, never filed as a new issue')
      expect(text).toContain('story file <owner/repo> --parent <epic issue number>')
      expect(text).toContain('count line')
      expect(text).toContain('Never ask James')
    })

    it(`${name} tells every child never to print the picker config, which holds the GitHub App settings and the state store path (#1372)`, () => {
      expect(text).toContain('never print `~/.config/docketship/config.json`')
      expect(text).toContain('GitHub App settings and the state store path')
    })

    it(`${name} keeps a Claude guess on an owner: Done-when item under ## Guesses and the item unticked (#687)`, () => {
      expect(text).toContain('An `owner:` Done-when item is `- [x]` only when a comment or `## Answers` line records James doing it, quoted with its date')
      expect(text).toContain('a Claude guess under `decide=guess` stays listed under `## Guesses` and the item stays `- [ ]`')
    })
  }

  for (const [name, text] of Object.entries(six)) {
    it(`${name} tells the thread to branch from develop unless blocked_by names the PR, and to add a blocked_by link first (#538, #954)`, () => {
      expect(text).toContain('Branch from `develop`')
      expect(text).toContain('unless the story\'s `blocked_by` links name the PR')
      expect(text).toContain('add a `blocked_by` link to the story first')
      expect(text).toContain('reads blocked until that PR merges')
      expect(text).toContain('gh api repos/<owner>/<repo>/issues/<n>/dependencies/blocked_by -X POST -F issue_id=<blocker\'s issue id>')
      expect(text).not.toContain('after:')
    })
  }

  for (const [name, text] of Object.entries(six)) {
    it(`${name} tells the thread to open a PR that builds on an open PR with --base and link the chain with gh stack`, () => {
      expect(text).toContain('opens its PR with `gh pr create --base <that PR\'s branch>`')
      expect(text).toContain('`gh stack link <parent PR> <this PR>`')
      expect(text).toContain('`gh stack merge`')
    })
  }

  for (const [name, text] of Object.entries(workers)) {
    it(`${name} arms no PR watch and deletes only a check-back it scheduled (#533)`, () => {
      expect(text).not.toContain('watch_pull_request')
      expect(text).toContain('list_scheduled_tasks')
      expect(text).toContain('delete_scheduled_task')
    })
  }

  for (const [name, text] of Object.entries(workers)) {
    it(`${name} arms a wake on the thread's own work and schedules no timed check-back unless James asked for one`, () => {
      expect(text).not.toContain('check-back in 30 minutes')
      expect(text).not.toContain('still pending after two hours')
      expect(text).toContain('A PR\'s checks are never a wake')
      expect(text).toContain('the completion notification or task_status for a subagent')
      expect(text).toContain('Never schedule_task a timed check-back unless James asked for one in this thread')
    })

    it(`${name} marks a background task it waits on with t3_background_wait, so T3 shows the thread as Working`, () => {
      expect(text).toContain('call t3_background_wait with its task ID before the turn ends')
    })
  }

  for (const [name, text] of Object.entries(six)) {
    it(`${name} tells a WAITING ON CHECKS line on a background task to pass the task ID to t3_background_wait`, () => {
      expect(text).toContain('a background task or monitor whose task ID Claude passes to t3_background_wait')
    })
  }

  for (const [name, text] of Object.entries(workers)) {
    it(`${name} names the bridge-owned post-merge proof with no thread-run verify-live step (docketship#1145)`, () => {
      expect(text).toContain('A build thread never runs a post-merge command')
      expect(text).toContain("the bridge runs the story's `cmd:` items at the merge commit")
      expect(text).toContain('reqts/merge-lane.md §3')
      expect(text).not.toContain('runs that command after the merge')
      expect(text).not.toContain('{{')
    })
  }

  for (const [name, text] of Object.entries(workers)) {
    it(`${name} gives a vitest command capped at 2 workers and says to run the full suite once per push (docketship#537)`, () => {
      expect(text).toContain('pnpm exec vitest run --maxWorkers=2')
      expect(text).toContain('run the full suite once per push, not once per edit')
      expect(text).toContain('never a bare `pnpm test`')
    })
  }

  for (const name of ['start-issue', 'start-goal-issue'] as const) {
    it(`${name} tells a thread whose Done-when already holds with no PR to close the story with done --done-by`, () => {
      const text = withRules(firstMessage(ROWS[name]))
      const url = ROWS[name].url ?? ''
      const [, repo, number] = /github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(url) ?? []
      expect(text).toContain('If the Done-when already holds and no PR is needed')
      expect(text).toContain(`docketship issue-status ${repo} ${number} done --done-by <ref>`)
      expect(text).toContain('closes the issue as completed), then settle.')
    })
  }

  it('the Start default has no needs-review', () => {
    for (const name of ['start-issue', 'start-goal-issue'] as const) {
      expect(withRules(firstMessage(ROWS[name]))).not.toContain('needs-review')
    }
  })

  it('the Thread on this message starts work after posting the drafted Done-when, and asks only for open questions (#535)', () => {
    const text = threadMessage(ROWS['start-issue'], [])
    expect(text).toContain('diagnose and report, design and file stories, or build and open a PR')
    expect(text).toContain('Done-when Claude drafted from the row')
    expect(text).toContain('Ask James only when the row has open questions')
    expect(text).not.toContain('end this first turn with one AskUserQuestion call')
  })
})

describe('docketship#512: every brief that calls AskUserQuestion tells the thread to recommend an option', () => {
  const briefs: Record<string, string> = { 'shared contract': withRules(ruleVars().contract), ...withPointedRules(renderedBriefs()) }
  for (const [name, text] of Object.entries(briefs)) {
    it(`${name} carries the recommendation rule`, () => {
      expect(text).toContain('AskUserQuestion')
      expect(text).toContain('the recommended option goes first, its label ends with "(Recommended)", its description gives the reason in one fact')
      expect(text).toContain('the chat message before the call states the same recommendation')
      expect(text).toContain('allowed only when Claude has no basis to prefer one option, and the question then says so')
      expect(text).toContain('leans toward fixing the problem now in this thread over filing or deferring it')
      expect(text).toContain('only when a `## Won\'t` line puts the fix out of scope, the choice is James\'s alone, or the fix would block an otherwise ready merge')
    })
  }
})

describe('story #718: the Approve walkthrough brief', () => {
  const plain = withRules(approveMessage(ROWS['approve-issue']))
  const withLint = approveMessage(ROWS['approve-issue-lint'])

  it('has the thread label the issue only after James answers yes, with gh api and not gh issue edit', () => {
    expect(plain).toContain("gh api repos/example-owner/docketship/issues/103/labels -X POST -f 'labels[]=approved'")
    expect(plain).toContain('Add the label only after James answers yes')
    expect(plain).not.toContain('gh issue edit')
  })

  it('names Claude and James as the actors and never writes I or you into the question it asks for', () => {
    expect(plain).toContain("Claude's recommendation")
    expect(plain).toContain('AskUserQuestion text names "Claude" for the thread\'s action and "James" for their own, never "I" or "you"')
  })

  it('lists the drafting problems of the row and offers the bold-line fix only when the row has some', () => {
    expect(plain).not.toContain('drafting problems')
    expect(withLint).toContain('The picker found these drafting problems in the issue: Done when is a bold line ("**Done when**" on line 4)')
    expect(withLint).toContain('replace that line with a "## Done when" heading: ')
    expect(withLint).toMatch(/body-edit \S+ \d+ --replace '<that line>' --with '## Done when'/)
  })

  it('leaves out the story build: no start, no second approval', () => {
    expect(plain).toContain('Do not start the story, and do not approve another story')
  })
})

describe('docketship#313: templates that mark a story blocked pass its blockers as --ref', () => {
  // 2026-11-09: #2634's thread named four open PRs as its blocker but passed the issues they close; the PRs merged and the block stayed, because #2584 waits on #2634.
  const REF_RULE = 'Pass one `--ref owner/repo#N` for every issue or PR the blocker names. When an open PR blocks, pass that PR, not the issue it closes: the block lifts only when every ref closes. Omit `--ref` only when nothing closes the blocker.'
  const rendered: Record<string, string> = {
    'Start (_issue-steps)': withRules(firstMessage(ROWS['start-issue'])),
    'Start stale (_reconfirm)': firstMessage({ ...ROWS['start-issue'], status: 'stale' }),
    'Answer (_issue-steps)': answerMessage(ROWS['answer-issue']),
    'Unblock (unblock-issue)': unblockMessage(ROWS['unblock-issue']),
    'Review (review-issue)': reviewMessage(ROWS['review-issue']),
  }
  for (const [name, text] of Object.entries(rendered)) {
    it(`${name} tells the thread to pass --ref for each blocker and when to omit it`, () => {
      expect(text).toContain(REF_RULE)
    })
  }
})

describe('docketship#534: briefs that draft or check a Done-when state the drafting rules', () => {
  const briefs: Record<string, string> = {
    Start: withRules(firstMessage(ROWS['start-issue'])),
    'Start (goal)': withRules(firstMessage(ROWS['start-goal-issue'])),
    Define: defineMessage(ROWS['define-issue']),
    'Thread on this': withRules(threadMessage(ROWS['start-issue'], [])),
  }
  for (const [name, text] of Object.entries(briefs)) {
    it(`${name} carries the Done-when drafting rules`, () => {
      expect(text).toContain('Done-when drafting rules:')
      expect(text).toContain('A `cmd:` item checks only output produced after the change')
      expect(text).toContain('never a count over a log that holds lines from before the change')
      expect(text).toContain('A timing item names its load condition (the load average it holds under) and how it is measured')
      expect(text).toContain('No item waits on elapsed time')
      expect(text).toContain('An `owner:` item names what James opens and where')
      expect(text).toContain('an image they must see is posted as a file link in chat before the question')
    })
    it(`${name} keeps live probes of James's apps out of the Done-when unless James approves them there`, () => {
      expect(text).toContain("A live probe that touches James's apps (focusing T3, opening windows) goes into the Done-when only when James approves it there")
      expect(text).toContain('The thread never asks for it mid-build.')
      expect(text).not.toContain('{{')
    })
  }

  it('Define and the work rules carry the same drafting rules text', () => {
    const block = (text: string): string => text.slice(text.indexOf('Done-when drafting rules:')).split('\n\n')[0] ?? ''
    expect(block(briefs.Define ?? '')).toBe(block(briefs.Start ?? ''))
  })
})

describe('docketship#536: briefs name the .nvmrc test command, the UI screenshot rule and the --parent flag', () => {
  const briefs: Record<string, string> = { 'shared work rules': withRules(ruleVars().workRules) }
  for (const [file, text] of Object.entries(withPointedRules(renderedBriefs()))) if (text.includes('Working rules:')) briefs[file] = text

  it('at least one golden brief carries the working rules', () => {
    expect(Object.keys(briefs).length).toBeGreaterThan(1)
  })

  for (const [name, text] of Object.entries(briefs)) {
    it(`${name} names the .nvmrc test command and counts only .nvmrc suite results`, () => {
      expect(text).toContain('pnpm exec vitest run --maxWorkers=2')
      expect(text).toContain('A suite result counts only from the `.nvmrc` Node')
    })

    it(`${name} requires before and after screenshots on a PR that changes rendered UI`, () => {
      expect(text).toContain('A PR that changes rendered UI attaches a before screenshot and an after screenshot to its body')
    })

    it(`${name} requires a journey: item next to the screenshots when the changed UI has a feature file (docketship#1300)`, () => {
      expect(text).toContain(
        "A UI story whose surface has a file in the repo's feature map (`verify/features/`; `.ai/skills/verify-flux/features/` in acme/widgets) also carries a `journey:` Done-when item that names a journey in that file as `<feature>/<name>`, and the screenshots stay.",
      )
    })

    // #4312: the bare `gh issue create --parent` instruction is gone; `story file` runs it and writes the Related section.
    it(`${name} names the story file command for filing a story under an epic`, () => {
      expect(text).toContain('story file <owner/repo> --parent <epic issue number> --title <title> --body-file <file>')
      expect(text).not.toContain('`gh issue create --parent <N>` works in this repo')
    })
  }
})

describe('docketship#1065: the work rules name the CI Node from .nvmrc and run vitest through pnpm exec (docketship#1170)', () => {
  // Read independently of the template code, so the assertion checks the wiring, not itself.
  const want = readFileSync(new URL('../../.nvmrc', import.meta.url), 'utf8').trim()
  const rules = withRules(ruleVars().workRules)

  it('names the CI Node the .nvmrc names', () => {
    expect(rules).toContain(`CI runs Node ${want}, the Node \`.nvmrc\` names`)
  })

  it('names no other major as the CI Node anywhere in the test command', () => {
    const majors = [...rules.matchAll(/Node (\d+)/g)].map((match) => match[1])
    expect(majors.length).toBeGreaterThan(0)
    for (const major of majors) expect(major, `the work rules name Node ${major}, but .nvmrc names ${want}`).toBe(want)
  })

  it('runs vitest through pnpm exec, which the devEngines.runtime pin keeps on the .nvmrc Node', () => {
    expect(rules).toContain('pnpm exec vitest run --maxWorkers=2')
    expect(rules).not.toContain('node node_modules/vitest/vitest.mjs')
    expect(rules).not.toContain('cat .nvmrc')
    expect(rules).not.toContain('pnpm test --maxWorkers=2')
  })
})

describe('docketship#614: briefs file a follow-up under the open epic it fits, or under no epic', () => {
  const briefs: Record<string, string> = {
    'shared work rules': withRules(ruleVars().workRules),
    Start: withRules(firstMessage(ROWS['start-issue'])),
    'Thread on this': withRules(threadMessage(ROWS['start-issue'], [])),
  }
  for (const [file, text] of Object.entries(withPointedRules(renderedBriefs()))) if (text.includes('Working rules:')) briefs[file] = text

  for (const [name, text] of Object.entries(briefs)) {
    it(`${name} files a follow-up under the open epic whose title and scope fit it`, () => {
      expect(text).toContain('under the open epic whose title and scope fit it')
      expect(text).toContain('`gh issue list --repo <owner/repo> --label epic --state open`')
      expect(text).toContain('story file <owner/repo> --parent <epic issue number>')
    })

    it(`${name} creates an epic when no open epic fits, and asks James only when the epic contradicts the vision`, () => {
      expect(text).toContain('When no open epic fits, the thread creates one')
      expect(text).toContain('`gh issue create --repo <owner/repo> --label epic --label thread-filed --title "EPIC: <Short name>: <outcome>"`')
      // docketship#3103: work left reads this label to leave a thread's epic out of days left.
      expect(text).toContain('`gh label create thread-filed --repo <owner/repo> --force`')
      expect(text).toContain('`gh issue list --repo <owner/repo> --label epic --state all`')
      expect(text).toContain('An epic groups and orders stories and carries no behavior')
      expect(text).toContain('contradicts the vision or the goal of an existing epic')
      expect(text).not.toContain('A thread never creates an epic')
      expect(text).not.toContain('with no `--parent` when no open epic fits')
    })

    it(`${name} no longer says to file under the story's epic`, () => {
      expect(text).not.toContain("sub-issue of the story's epic")
    })
  }
})

describe('docketship#655: no brief tells a thread to run conductor\'s master-policy or master-presence', () => {
  const briefs: Record<string, string> = { 'shared work rules': withRules(ruleVars().workRules), 'shared contract': withRules(ruleVars().contract), ...withPointedRules(renderedBriefs()) }

  for (const [name, text] of Object.entries(briefs)) {
    it(`${name} names neither master-policy nor master-presence`, () => {
      expect(text).not.toContain('master-policy')
      expect(text).not.toContain('master-presence')
    })
  }

  it('the work rules point merge policy at the Policy line and at the docketship policy command with --scope story', () => {
    const rules = withRules(ruleVars().workRules)
    expect(rules).toContain('Merges follow the Policy line in the Context below')
    expect(rules).toContain('docketship policy <owner/repo> --scope story')
  })

  it('DOCKETSHIP_POLICY replaces the policy command whole', () => {
    expect(policyCommand({ DOCKETSHIP_POLICY: 'dk policy' })).toBe('dk policy')
    expect(policyCommand({})).toMatch(/cli\.js policy$/)
  })
})

describe('docketship#691: briefs name the repeat-fix traps from the PR history', () => {
  const workers: Record<string, string> = {
    'start-issue': withRules(firstMessage(ROWS['start-issue'])),
    'start-goal-issue': withRules(firstMessage(ROWS['start-goal-issue'])),
    'Thread on this': withRules(threadMessage(ROWS['start-issue'], [])),
    Wake: withRules(renderTemplate('wake', WAKE_VARS)),
  }
  for (const [name, text] of Object.entries(workers)) {
    it(`${name} tells the thread to fix every caller of a changed helper in one PR`, () => {
      expect(text).toContain('Sibling call sites: before the PR, `rg` every caller of a helper, route or file layout the change touches')
      expect(text).toContain('fix each caller with the same defect in this PR, and list them in the PR body')
    })
    it(`${name} keeps real gh, git fetch and T3 calls out of tests`, () => {
      expect(text).toContain('No test spawns a real `gh`, `git fetch` or T3 call')
      expect(text).toContain('in the shared test harness, not in one test file')
    })
    it(`${name} measures the slow step before a latency fix`, () => {
      expect(text).toContain('A latency fix first measures each step and names the slow one, with the timings pasted')
    })
    it(`${name} checks fetched develop for imports of a deleted module before merge`, () => {
      expect(text).toContain('`rg -l <module> src tests` on a freshly fetched `origin/develop`')
    })
    it(`${name} starts throwaway containers with --rm and removes only its own, by id, with -v`, () => {
      expect(text).toContain('a throwaway container (a test postgres, LocalStack) starts with `docker run --rm`')
      expect(text).toContain('`docker stop <id>` or `docker rm -fv <id>`')
      expect(text).toContain('only containers this thread started')
    })
  }

  for (const name of ['start-issue', 'start-goal-issue'] as const) {
    it(`${name} checks for other PRs on the story before branching`, () => {
      const text = withRules(firstMessage(ROWS[name]))
      const [, repo, number] = /github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(ROWS[name].url ?? '') ?? []
      expect(text).toContain(`gh pr list --repo ${repo} --state all --search ${number}`)
      expect(text).toContain('build on no open PR\'s branch unless the story\'s `blocked_by` links name it')
    })
    it(`${name} reads the repo MISTAKES.md when it exists`, () => {
      expect(withRules(firstMessage(ROWS[name]))).toContain('read the newest entries of the repo\'s MISTAKES.md')
    })
  }

  // docketship#55: a thread that waits on the owner writes its own recommendation in the message body, so the card shows the thread's pick instead of a hub draft.
  it('the shared contract requires one Claude recommends line above a WAITING ON OWNER line (docketship#199)', () => {
    const contract = withRules(ruleVars().contract)
    expect(contract).toContain('exactly one body line `Claude recommends: <action>. <reason>.`')
    expect(contract).toMatch(/WAITING ON OWNER[^\n]*Claude recommends:/)
  })

  it('the shared contract names Claude and James in AskUserQuestion text, never I or you', () => {
    expect(withRules(ruleVars().contract)).toContain('AskUserQuestion text names "Claude" for the thread\'s action and "James" for their own, never "I" or "you"')
  })
})

describe('the typed waiting endings (reqts/thread-endings.md)', () => {
  it('ENDING_NUDGE names all five kinds and offers no untyped WAITING ON: line', () => {
    for (const kind of WAIT_KINDS) expect(ENDING_NUDGE).toContain(kind)
    expect(ENDING_NUDGE).not.toMatch(/WAITING ON:/)
  })

  it('both ending nudges tell a thread to add a blocked_by link and name no after: line (#954)', () => {
    for (const nudge of [ENDING_NUDGE, ENDING_NUDGE_AUTOSTART]) {
      expect(nudge).toContain('gh api repos/<owner>/<repo>/issues/<n>/dependencies/blocked_by -X POST -F issue_id=<blocker\'s issue id>')
      expect(nudge).not.toContain('after:')
    }
  })

  it('the Start brief says a decision is an AskUserQuestion and MERGE needs a blocked_by link first (#954)', () => {
    const text = withRules(firstMessage(ROWS['start-issue']))
    expect(text).toMatch(/never a WAITING ON line/)
    expect(text).toMatch(/dependencies\/blocked_by -X POST -F issue_id=/)
  })

  it('the work rules and issue steps use typed WAITING ON lines and never wait on a PR', () => {
    const text = withRules(firstMessage(ROWS['start-issue']))
    expect(text).toContain('end with a `WAITING ON CHECKS:` line')
    expect(text).toContain('do not start a second')
    expect(text).toContain('end the turn with the settle block; the row already reads in-review from that PR')
    expect(text).not.toContain('watch_pull_request')
  })
})

describe('a question for James reads in sections, one heading per line', () => {
  it('the shared contract puts each decision-card heading on its own line with one or two short sentences under it', () => {
    expect(withRules(ruleVars().contract)).toContain('Start each heading on its own line, with a blank line before it, and keep each section to one or two short sentences.')
  })

  it('the approve brief lays out the walkthrough as headed sections with the Done-when items numbered one per line', async () => {
    const text = await withRules(approveMessage(ROWS['approve-issue']))
    expect(text).toContain('What changes:, Why it matters:, Done when:, Risk:, Conflicts with:, Claude recommends:')
    expect(text).toContain('one Done-when item per numbered line')
    expect(text).not.toContain('The question text covers: what changes, why it matters')
  })
})

describe('docketship#888: a story build thread hands off at gh pr create', () => {
  const briefs: Record<string, string> = {
    Start: withRules(firstMessage(ROWS['start-issue'])),
    'Start (goal)': withRules(firstMessage(ROWS['start-goal-issue'])),
    Answer: answerMessage(ROWS['answer-issue']),
  }
  for (const [name, text] of Object.entries(briefs)) {
    it(`${name} tells the thread to write ## Handoff into the issue body, arm no wake, and end with the settle block once the PR is open`, () => {
      expect(text).toContain('After `gh pr create`, hand off the CI wakes')
      expect(text).toContain('under a `## Handoff` heading in the story\'s issue body')
      expect(text).toContain('arm no PR watch')
      expect(text).toContain('end with the settle block')
      expect(text).toContain('a fresh Sonnet thread for each red or conflicting head sha')
    })
  }
})

describe('story #1207: briefs tell the thread to run `story related` and write each candidate into ## Related', () => {
  const RELATED_CMD = 'docketship story related '
  const rules = withRules(ruleVars().workRules)
  const define = defineMessage(ROWS['define-issue'])
  const approve = withRules(approveMessage(ROWS['approve-issue']))

  it('names the command, with the repo and issue number where the brief has them', () => {
    expect(rules).toContain(`${RELATED_CMD}<owner/repo> <N>`)
    expect(define).toContain(`${RELATED_CMD}example-owner/docketship 103`)
    expect(approve).toContain(`${RELATED_CMD}example-owner/docketship 103`)
  })

  it('has the follow-up and Define briefs write the candidates as agrees or conflicts, conflicts also under ## Open questions', () => {
    for (const text of [rules, define]) {
      expect(text).toContain('## Related')
      expect(text).toContain('## Open questions')
      expect(text).toContain('agrees')
      expect(text).toContain('conflicts')
    }
  })

  it('has the Approve walkthrough leave the issue body alone before James answers and put unlisted candidates in Conflicts with:', () => {
    expect(approve).toContain('Do not edit the issue body for this')
    expect(approve).toContain('each candidate `## Related` leaves out')
  })

  it('has the Approve walkthrough carry a Conflicts with: section between Risk: and Claude recommends:', () => {
    expect(approve).toMatch(/Risk:, Conflicts with:, Claude recommends:/)
  })
})

// docketship#1424: the variable recorder arrives as an argument, so a render outside a recording leaves no names behind.
describe('recordVariables', () => {
  const row = ROWS['start-goal-issue']

  it('lists the variables a builder supplied to the recorder it was given', () => {
    const found = recordVariables((record) => firstMessage(row, [], [], { record }))
    expect([...(found.get('start') ?? [])]).toEqual(expect.arrayContaining(['id', 'title', 'rung']))
  })

  it('records nothing for a render that passes no recorder, and one recording does not see another', () => {
    firstMessage(row)
    const first = recordVariables((record) => firstMessage(row, [], [], { record }))
    const second = recordVariables(() => firstMessage(row))
    expect(first.size).toBe(1)
    expect(second.size).toBe(0)
  })
})

describe('docketship#2954: a thread filing a bug sets one tier label', () => {
  const TIER_RULE = 'A thread that files a bug (an issue labelled `bug`) sets exactly one tier label on it: `tier:stops-all` (stops everything, budget 1 hour), `tier:stops-project` (stops a project, 1 day), `tier:broken` (a broken feature, 1 week) or `tier:rough` (a rough edge, no budget). A bug with no tier label reads as broken.'
  const rendered: Record<string, string> = {
    'Start (_issue-steps)': withRules(firstMessage(ROWS['start-issue'])),
    'Answer (_issue-steps)': answerMessage(ROWS['answer-issue']),
  }
  for (const [name, text] of Object.entries(rendered)) {
    it(`${name} states the four tiers and their budgets`, () => {
      expect(text).toContain(TIER_RULE)
    })
  }
})

describe('docketship#3907: a Start thread re-checks for another open PR right before and right after gh pr create', () => {
  // 2026-11-19: two threads started from one story, each ran the step-3 `gh pr list` before either had a PR, and acme/widgets#2265 and #2266 opened 5 seconds apart.
  const rendered: Record<string, string> = {
    'Start (_issue-steps)': withRules(firstMessage(ROWS['start-issue'])),
    'Answer (_issue-steps)': answerMessage(ROWS['answer-issue']),
  }
  for (const [name, text] of Object.entries(rendered)) {
    it(`${name} carries the pre-create and post-create duplicate-PR checks`, () => {
      const list = /`(gh pr list --repo \S+ --state all --search \d+)`/.exec(text)?.[1]
      expect(list).toBeDefined()
      expect(text).toContain(
        `Immediately before \`gh pr create\`, run \`${list}\` again. If another thread has an open PR for this story, open no PR, delete the thread's own branch if it holds nothing else, and end the turn with the settle block.`,
      )
      expect(text).toContain(
        `Immediately after \`gh pr create\`, run that \`gh pr list\` once more. If an open PR with a lower number names this story, close the thread's own PR with \`gh pr close <number> --comment "duplicate of #<lower number>"\` and end the turn with the settle block; the lower number wins, so two simultaneous creates leave one PR.`,
      )
    })
  }
})

// docketship#5403: the MoSCoW review thread edits one App comment each round, so a review round notifies nobody.
describe('docketship#5403: the review-moscow-pr brief edits the App comment in place', () => {
  const HEAD = 'abc1234def5678abc1234def5678abc1234def56'
  const text = reviewMessage({
    ...ROWS['review-issue'],
    kind: 'pr',
    title: 'feat: a thing',
    prUrl: 'https://github.com/o/r/pull/12',
    headSha: HEAD,
    prState: 'fix',
    moscowReview: true,
  })

  it('finds the App comment that carries the review marker and edits it with PATCH repos/<repo>/issues/comments/<id>', () => {
    expect(text).toContain('repos/o/r/issues/12/comments')
    expect(text).toContain('docketship[bot]')
    expect(text).toContain('## MoSCoW review')
    expect(text).toContain('repos/o/r/issues/comments/<id> -X PATCH')
    expect(text).toMatch(/GH_TOKEN="\$app_token" gh api repos\/o\/r\/issues\/comments\/<id> -X PATCH -F body=@<file>/)
  })

  it('creates a comment only when the pull request has no such comment', () => {
    expect(text).toMatch(/Create a comment only when the pull request has none/)
    expect(text).toContain('gh pr comment https://github.com/o/r/pull/12 --body-file <file>')
  })

  it('never edits a comment a person\'s login wrote', () => {
    expect(text).toMatch(/Never edit a comment whose author is not `docketship\[bot\]`/)
    expect(text).toMatch(/owner's login[^.]*create a new comment/)
  })

  it('tells the thread to add no @mention in an edit, because GitHub notifies on an edit only for a new @mention', () => {
    expect(text).toMatch(/GitHub sends no notification for an edit unless the edit adds an @mention/)
    expect(text).toMatch(/Write no @mention/)
  })

  it('keeps each earlier round as one line under a <details> block and shows the sample', () => {
    expect(text).toContain('<details>')
    expect(text).toMatch(/one line per earlier round/)
    expect(text).toMatch(/short sha/)
    expect(text).toMatch(/`fixed in <commit>`/)
  })

  it('the sample comment holds exactly one `Independent review: ... over <sha>.` sentence, and the history holds none', () => {
    const sample = /```\n(## MoSCoW review\n[\s\S]*?)\n```/.exec(text)?.[1] ?? ''
    expect(sample).not.toBe('')
    const sentences = sample.match(/Independent review: .* over \S+\./g) ?? []
    expect(sentences).toHaveLength(1)
    const history = /<details>([\s\S]*?)<\/details>/.exec(sample)?.[1] ?? ''
    expect(history).not.toBe('')
    expect(history).not.toMatch(/Independent review/)
    expect(history).not.toMatch(/\bover\b/)
    expect(sample.split('\n')[0]).toBe('## MoSCoW review')
    expect(sample.split('\n')[1]).toBe(`Independent review: <model> over ${HEAD}.`)
  })

  it('counts earlier rounds from the history, not from the number of review comments', () => {
    expect(text).toMatch(/3 or more earlier rounds/)
  })
})
