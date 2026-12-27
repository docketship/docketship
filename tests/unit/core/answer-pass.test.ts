// docketship#2700 (reqts/answer-pass.md): the pure half of the answer pass. The owner-only list, the `## Guesses` entry, the model's reply parse.
import { describe, expect, it } from 'vitest'
import { answerDone, appendGuess, keptWithOwner, OWNER_ONLY_DEFAULT, ownerOnlyMatch, parseAnswer } from '../../../src/core/answer-pass.ts'

describe('ownerOnlyMatch', () => {
  const cases: Array<[string, string]> = [
    ['Should Claude rotate the GITHUB_TOKEN secret now?', 'secret'],
    ['Should two collaborators hold maintain instead of admin on this repository?', 'secret'],
    ['Restart the hub service on beta so it picks up the new build?', 'service-restart'],
    ['The tailnet is down on alpha; wait for the network outage to end?', 'network-outage'],
    ['The `James:` Done-when item "open the page and check the Fix section" needs a record. Mark it done?', 'owner-done-when'],
    ['The `owner:` Done-when item "open the page and check the Fix section" needs a record. Mark it done?', 'owner-done-when'],
    ['All children of the epic are closed. Close the epic?', 'epic-closure'],
    ['Promote develop -> main now?', 'production-merge'],
    ['Buy the larger plan for $200 a month?', 'spend'],
  ]
  it.each(cases)('keeps "%s" for James (%s)', (question, category) => {
    expect(ownerOnlyMatch(question, OWNER_ONLY_DEFAULT)).toBe(category)
  })

  it('lets a question outside the list through', () => {
    expect(ownerOnlyMatch('Which backoff should the retry use, 1 s or 2 s?', OWNER_ONLY_DEFAULT)).toBeNull()
    expect(ownerOnlyMatch('PR #2704 merged. Should Claude still open a second PR?', OWNER_ONLY_DEFAULT)).toBeNull()
  })

  it('reads only the categories the repo policy lists, and treats an unknown entry as a phrase', () => {
    expect(ownerOnlyMatch('Rotate the secret?', ['epic-closure'])).toBeNull()
    expect(ownerOnlyMatch('Ship the pricing page copy?', ['pricing page'])).toBe('pricing page')
  })
})

describe('appendGuess', () => {
  const entry = { threadId: 'dk.abc.1', askedAt: '2026-11-09T20:00:00.000Z', question: 'Which backoff?', answer: 'Use 2 s.', rejected: '1 s: the hub already retries at 1 s.' }

  it('creates `## Guesses` at the end of a body that has none', () => {
    const body = appendGuess('## Done when\n- test: x\n', entry)
    expect(body).toContain('\n## Guesses\n')
    expect(body).toContain('Which backoff?')
    expect(body).toContain('Use 2 s.')
    expect(body).toContain('1 s: the hub already retries at 1 s.')
    expect(answerDone(body, entry.threadId, entry.askedAt)).toBe(true)
  })

  it('adds under an existing `## Guesses` and leaves the next section in place', () => {
    const start = '## Guesses\n- earlier guess\n\n## Related\n- none found: x\n'
    const body = appendGuess(start, entry)
    expect(body.indexOf('earlier guess')).toBeLessThan(body.indexOf('Which backoff?'))
    expect(body.indexOf('Which backoff?')).toBeLessThan(body.indexOf('## Related'))
  })

  it('reads a question with no entry as not done', () => {
    expect(answerDone('## Guesses\n', entry.threadId, entry.askedAt)).toBe(false)
  })
})

describe('parseAnswer', () => {
  it('reads an answer with its rejected alternative', () => {
    expect(parseAnswer('{"decision":"answer","answer":"Use 2 s.","rejected":"1 s"}')).toEqual({ kind: 'answer', text: 'Use 2 s.', rejected: '1 s' })
  })
  it('reads a fenced reply', () => {
    expect(parseAnswer('```json\n{"decision":"answer","answer":"Yes.","rejected":"No"}\n```')).toMatchObject({ kind: 'answer', text: 'Yes.' })
  })
  it('reads a decline, and anything it cannot parse, as a decline', () => {
    expect(parseAnswer('{"decision":"decline","reason":"needs product input"}')).toEqual({ kind: 'decline', reason: 'needs product input' })
    expect(parseAnswer('I think maybe yes')).toMatchObject({ kind: 'decline' })
    expect(parseAnswer('{"decision":"answer","answer":"","rejected":"x"}')).toMatchObject({ kind: 'decline' })
    expect(parseAnswer('{"decision":"answer","answer":"Yes."}')).toMatchObject({ kind: 'decline' })
  })
  it('keeps a question the model itself marks owner-only', () => {
    expect(parseAnswer('{"decision":"owner-only","category":"secret"}')).toEqual({ kind: 'owner-only', category: 'secret' })
  })
})

describe('the owner-only tag and the extended default list', () => {
  const extra: Array<[string, string]> = [
    ['Approve the spec of story #2700 so it can start?', 'spec-approval'],
    ['PR #12 is labelled needs-review. Is it fine?', 'pr-review'],
    ['The build needs sudo on beta to install the package. Run it?', 'physical-action'],
  ]
  it.each(extra)('keeps "%s" for James (%s)', (question, category) => {
    expect(ownerOnlyMatch(question, OWNER_ONLY_DEFAULT)).toBe(category)
  })

  // docketship#3293: briefs write `Owner-only:`. #3361 drops the tag spelling that carried the owner's first name.
  it('reads a first line `Owner-only: <class>` as that class', () => {
    expect(ownerOnlyMatch('Owner-only: spend\nWhich of the two vendors should the story pick?', OWNER_ONLY_DEFAULT)).toBe('spend')
  })

  it('reads a first line `Owner-only: <class>` as that class, whatever the rest says', () => {
    expect(ownerOnlyMatch('Owner-only: spend\nWhich of the two vendors should the story pick?', OWNER_ONLY_DEFAULT)).toBe('spend')
    expect(ownerOnlyMatch('  Owner-only: epic-closure', OWNER_ONLY_DEFAULT)).toBe('epic-closure')
  })

  it('ignores a tag that names a class the repo list does not hold', () => {
    expect(ownerOnlyMatch('Owner-only: spend\nWhich vendor?', ['secret'])).toBeNull()
    expect(ownerOnlyMatch('Owner-only: banana\nWhich vendor?', OWNER_ONLY_DEFAULT)).toBeNull()
  })

  it('reads the tag on any line, so a tag below the ask still keeps the question', () => {
    expect(ownerOnlyMatch('Which vendor?\nOwner-only: owner-done-when', ['owner-done-when'])).toBe('owner-done-when')
  })

  it('lists the three added classes in the default', () => {
    expect(OWNER_ONLY_DEFAULT).toEqual(expect.arrayContaining(['spec-approval', 'pr-review', 'physical-action']))
  })
})

// docketship#2958 added five approval-rule classes; the owner, 2026-11-16, narrowed the list: "If it's not an executive decision or a major arch change or a major MechE impacting change, Claude should just be going forward."
describe('the approval-rule classes', () => {
  const classes = ['irreversible', 'architecture', 'partner', 'executive', 'mech-eng']

  it('are on the default list, and code-standard and outside-worktree questions are not', () => {
    for (const name of classes) expect(OWNER_ONLY_DEFAULT).toContain(name)
    expect(OWNER_ONLY_DEFAULT).not.toContain('standard')
    expect(OWNER_ONLY_DEFAULT).not.toContain('outside-worktree')
    expect(OWNER_ONLY_DEFAULT).toHaveLength(15)
  })

  it.each(classes)('a `Owner-only: %s` first line matches the class', (name) => {
    expect(ownerOnlyMatch(`Owner-only: ${name}\nWhich option should the story take?`, OWNER_ONLY_DEFAULT)).toBe(name)
  })

  const phrased: Array<[string, string]> = [
    ['Delete the 40 stale branches? The dry run lists each one.', 'irreversible'],
    ['This is an architecture change to how the hub stores rows. Proceed?', 'architecture'],
    ['Claude would email the partner about the webhook. Send it?', 'partner'],
    ['Is this a product decision: do free users get the export?', 'executive'],
    ['The new bracket changes the mechanical engineering load path. Proceed?', 'mech-eng'],
    ['Will James click the AWS confirmation email so SES can send from the domain?', 'physical-action'],
  ]
  it.each(phrased)('matches %j as %s', (question, name) => {
    expect(ownerOnlyMatch(question, OWNER_ONLY_DEFAULT)).toBe(name)
  })

  const claudes: string[] = [
    'Should Claude change the code pattern for service errors?',
    'The fix writes to ~/.config, outside the worktree. Go ahead?',
    'Does this change the hub throughput enough to matter?',
    'Open question: needs-decision label',
    'Run the script with --dry-run to preview the diff?',
    'Merge the PR in acme/spend-tool?',
    'Spend $10 on a one-off evaluation run?',
    'This one-off API check costs $0.75. Proceed?',
  ]
  it.each(claudes)('leaves %j to Claude', (question) => {
    expect(ownerOnlyMatch(question, OWNER_ONLY_DEFAULT)).toBeNull()
  })

  it('keeps explicit spend at or above $25 and recurring spend of any amount with the owner', () => {
    expect(ownerOnlyMatch('Run the one-off batch for $25?', OWNER_ONLY_DEFAULT)).toBe('spend')
    expect(ownerOnlyMatch('Spend $40 on the evaluation run?', OWNER_ONLY_DEFAULT)).toBe('spend')
    expect(ownerOnlyMatch('Add a $10/month seat to the workspace?', OWNER_ONLY_DEFAULT)).toBe('spend')
    expect(ownerOnlyMatch('Owner-only: spend\nRun a $5 check?', OWNER_ONLY_DEFAULT)).toBe('spend')
  })

  it('leaves a plain design question to the answer pass', () => {
    expect(ownerOnlyMatch('Which standard library function reads the file, readFile or readFileSync?', OWNER_ONLY_DEFAULT)).toBeNull()
  })
})

// reqts/answer-pass-reads-tag.md: prediction#764 asks for a key pair, a firewall rule and an IAM role in the dev AWS account. The thread tagged it `architecture`, the text matches no pattern, and the pass would have applied "Yes, create them".
describe('a class the thread tagged on its own question', () => {
  const ASK = 'Create a key pair, a firewall rule and an IAM role in the dev AWS account for the box. Yes, create them?'
  it('is not caught by the text alone (the gap)', () => {
    expect(ownerOnlyMatch(ASK, OWNER_ONLY_DEFAULT)).toBeNull()
  })

  const shapes: Array<[string, string]> = [
    ['a leading class and a period', `Architecture. ${ASK}`],
    ['a leading class and a newline', `architecture\n${ASK}`],
    ['a HIGH: lead', `HIGH: architecture\n${ASK}`],
    ['an Owner-only line below the ask', `${ASK}\nOwner-only: architecture`],
    ['an Owner-only line in the middle', `Context first.\nOwner-only: architecture\n${ASK}`],
    ['the owner-name-only spelling', `${ASK}\nJames-only: architecture`],
    ['the page label prefix', `Asking: Owner-only: architecture\n${ASK}`],
    ['a lower-case tag with a trailing sentence', `owner-only: architecture. ${ASK}`],
    ['a tag naming two classes where the second is on the list', `Owner-only: banana, architecture\n${ASK}`],
  ]
  it.each(shapes)('keeps the question with the owner: %s', (_shape, text) => {
    expect(ownerOnlyMatch(text, OWNER_ONLY_DEFAULT)).toBe('architecture')
  })

  it('keeps the question only when the repo list holds the tagged class', () => {
    expect(ownerOnlyMatch(`Architecture. ${ASK}`, ['spend'])).toBeNull()
    expect(ownerOnlyMatch(`${ASK}\nOwner-only: architecture`, ['spend'])).toBeNull()
    expect(ownerOnlyMatch(`Architecture. ${ASK}`, ['architecture'])).toBe('architecture')
  })

  it('ignores a class word that is part of the sentence, not a tag', () => {
    expect(ownerOnlyMatch('Architecture diagrams live in docs; which folder should the new one use, docs/a or docs/b?', OWNER_ONLY_DEFAULT)).toBeNull()
  })

  it('does not change the default list', () => {
    expect(OWNER_ONLY_DEFAULT).toHaveLength(15)
  })
})

// docketship#382: the live pass keeps a merge-hold question with the owner on a story thread as on a PR thread, so a recommended option never reads as the owner's merge approval.
describe('keptWithOwner and a merge hold', () => {
  const held = 'The PR sits under a merge hold. Merge it now?'
  it('returns merge hold for a story thread question that names a merge hold', () => {
    expect(keptWithOwner(held, OWNER_ONLY_DEFAULT)).toBe('merge hold')
  })
  it('reads merge_hold and merge-hold spellings the same way', () => {
    expect(keptWithOwner('merge_hold matched src/core. Merge anyway?', OWNER_ONLY_DEFAULT)).toBe('merge hold')
    expect(keptWithOwner('Merge-hold on the PR. Merge anyway?', OWNER_ONLY_DEFAULT)).toBe('merge hold')
  })
  it('leaves a question outside the list and with no merge hold to the pass', () => {
    expect(keptWithOwner('Which backoff, 1 s or 2 s?', OWNER_ONLY_DEFAULT)).toBeNull()
  })
})
