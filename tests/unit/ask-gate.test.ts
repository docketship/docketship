import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { evaluateAskGate, type AskGateFacts, type AskQuestion } from '../../src/core/ask-gate.js'
import { askGateMain, type AskGateIo } from '../../src/hooks/ask-gate.js'
import { tmpDir } from '../helpers/tmp.js'

const PLAIN =
  'Claude read the story record, the open pull request, and the test output. The change is finished on the branch and the checks ran against the head commit. ' +
  'One choice remains before the next step can start, and the details of that choice follow in this message so James can answer without opening anything else. ' +
  'The two outcomes differ in how long the work takes and in what the reader sees afterwards.'

const PAD = 'The change is finished on the branch and the checks ran against the head commit. One choice remains before the next step can start, and the two outcomes differ in how long the work takes and in what the reader sees afterwards.'

const CARD = [
  '**What and why**: Claude would update the production stack so the new queue exists before the release.',
  '**If yes**: the queue exists and the release proceeds today.',
  '**If no**: the release waits until the stack is updated by hand.',
  '**Who it affects**: production and the customers who read the dashboard.',
  '**Undo**: the stack update can be reverted by a second update.',
  '**Cost**: about ten minutes and a small monthly charge.',
  '**Claude recommends**: yes, with high confidence; Claude has not verified the IAM role.',
].join('\n\n')

function q(
  question: string,
  header = 'Scope',
  options: Array<[string, string]> = [
    ['Yes, go ahead', 'The work continues today and the next step starts as soon as the checks finish on the head commit.'],
    ['No, hold', 'The work waits for another day and nothing changes in the branch until James answers again.'],
  ],
): AskQuestion {
  return { question, header, options: options.map(([label, description]) => ({ label, description })) }
}

const high = (question: string): string => `${CARD}\n\n${question}`

function facts(over: Partial<AskGateFacts> & { question?: AskQuestion }): AskGateFacts {
  return {
    questions: [over.question ?? q('Which scope?')],
    visibleText: '',
    hasPolicyMergeTrue: false,
    priorDenials: 0,
    ...over,
  }
}

function denied(f: AskGateFacts): string {
  const d = evaluateAskGate(f)
  if (d.kind !== 'deny') throw new Error(`expected deny, got ${JSON.stringify(d)}`)
  return d.rule
}

describe('ask-gate rules', () => {
  it('5a denies a short question with short options and no preview file', () => {
    const f = facts({ question: q('Use the Done-when?', 'Scope', [['Yes', 'Go.'], ['No', 'Stop.']]) })
    expect(denied(f)).toBe('a')
  })

  it('5a denies a 40-char question when a long chat message came first', () => {
    const f = facts({ visibleText: PLAIN.repeat(3), question: q('Which of the two scopes should ship?', 'Scope', [['A', 'Short.'], ['B', 'Short.']]) })
    expect(denied(f)).toBe('a')
  })

  it('5a allows a short question that names a preview file', () => {
    const f = facts({ question: q('Use the body in docs/tmp/issue-5/body.md?', 'Scope', [['Yes', 'Go.'], ['No', 'Stop.']]) })
    expect(evaluateAskGate(f).kind).toBe('allow')
  })

  it('5a allows a short question that names a URL', () => {
    const f = facts({ question: q('Merge https://github.com/o/r/pull/5?', 'Scope', [['Yes', 'Go.'], ['No', 'Stop.']]) })
    expect(evaluateAskGate(f).kind).toBe('allow')
  })

  it('5b denies "those eight boxes" in the question', () => {
    expect(denied(facts({ question: q('Has James checked those eight boxes in the PR body?') }))).toBe('b')
  })

  it('5b denies "the Done-when drafted above"', () => {
    expect(denied(facts({ question: q('Use the Done-when drafted in chat above?') }))).toBe('b')
  })

  it('5b denies "use the draft above" even with a fenced block in chat', () => {
    const f = facts({ question: q('Use the draft above?'), visibleText: `${PLAIN}\n\n\`\`\`\n- [ ] one\n\`\`\`` })
    expect(denied(f)).toBe('b')
  })

  it('5c denies a /tmp path in the question', () => {
    expect(denied(facts({ question: q("Replace PR #660's body with /tmp/s42-2/pr-body-v4.md?") }))).toBe('c')
  })

  it('5c denies a /private/tmp path in an option', () => {
    const question = q('Which body?', 'Body', [['Use the draft body', 'Reads /private/tmp/x/body.md'], ['Keep it', 'No change.']])
    expect(denied(facts({ question: { ...question, options: [{ label: 'Draft', description: 'See /private/tmp/x/body.md for the full replacement body that Claude wrote for the pull request.' }, { label: 'Keep', description: 'No change to the body, and the pull request stays as it is today, with the old body and the old checklist.' }] } }))).toBe('c')
  })

  it('5d denies a merge question when the Policy line says merge=true, and allows it without one', () => {
    const question = q('Should Claude squash-merge PR #690 into develop?', 'Merge PR')
    expect(denied(facts({ question, hasPolicyMergeTrue: true }))).toBe('d')
    expect(evaluateAskGate(facts({ question, hasPolicyMergeTrue: false })).kind).toBe('allow')
  })

  it('5d lets a merge question reach James under a HIGH header even with merge=true', () => {
    const f = facts({ question: q(high('Should Claude squash-merge PR #690 into develop?'), 'HIGH: shared branch'), hasPolicyMergeTrue: true })
    expect(evaluateAskGate(f).kind).toBe('allow')
  })

  it('5d denies a merge question when the newest Merge line reads allowed, under any header (#818)', () => {
    const plain = q('Should Claude squash-merge PR #690 into develop?', 'Merge PR')
    expect(denied(facts({ question: plain, mergeVerdict: 'allowed' }))).toBe('d')
    const highQuestion = q(high('Should Claude squash-merge PR #690 into develop?'), 'HIGH: shared branch')
    expect(denied(facts({ question: highQuestion, mergeVerdict: 'allowed' }))).toBe('d')
  })

  it('5d allows a merge question when the newest Merge line reads held, even with Policy merge=true (#818)', () => {
    const question = q('Should Claude squash-merge PR #690 into develop?', 'Merge PR')
    expect(evaluateAskGate(facts({ question, mergeVerdict: 'held', hasPolicyMergeTrue: true })).kind).toBe('allow')
  })

  // docketship#380: #131's Answer thread asked about a held merge and rule d denied it ("Policy line says merge=true, so this merge is Tier 0"). A PR a merge hold matches is the owner's to merge.
  it.each([
    ['Merge hold in the question', 'Merge hold: PR #140 touches infra/**. Should Claude squash-merge it into develop?', 'Merge PR'],
    ['merge_hold in the question', 'PR #140 matches a merge_hold path. Should Claude merge it into develop?', 'Merge PR'],
    ['merge hold in the header', 'Should Claude squash-merge PR #140 into develop?', 'Merge hold'],
  ])('5d allows a merge question for a PR a merge hold matches, even with Policy merge=true: %s (#380)', (_shape, text, header) => {
    expect(evaluateAskGate(facts({ question: q(text, header), hasPolicyMergeTrue: true })).kind).toBe('allow')
  })

  it('5d still denies a merge question that names no merge hold when the Policy line says merge=true (#380)', () => {
    expect(denied(facts({ question: q('Should Claude squash-merge PR #140 into develop?', 'Merge PR'), hasPolicyMergeTrue: true }))).toBe('d')
  })

  it('5d lets the newest Merge line reading allowed outrank a merge hold named in the question (#818 beats #380)', () => {
    const question = q('Merge hold: PR #140 touches infra/**. Should Claude squash-merge it into develop?', 'Merge PR')
    expect(denied(facts({ question, mergeVerdict: 'allowed', hasPolicyMergeTrue: true }))).toBe('d')
  })

  it.each([
    ['Docker', 'May Claude start Docker for the test run?'],
    ['/record', 'Should Claude type /record skip for the hook?'],
    ['label', 'Should Claude add the agent-ready label to #42?'],
    ['status', 'Should Claude set the story status to blocked?'],
    ['guess', "Does James confirm Claude's guess about the scope?"],
  ])('5d denies the Tier 0 pattern: %s', (_name, question) => {
    expect(denied(facts({ question: q(question) }))).toBe('d')
  })

  it('5d allows a needs-review question that asks which story state to land on', () => {
    const f = facts({ question: q('Which status should story #42 get: deferred, blocked, ready, or active?') })
    expect(evaluateAskGate(f).kind).toBe('allow')
    expect(evaluateAskGate(facts({ question: q('Should Claude update the status to deferred, blocked, ready, or active?') })).kind).toBe('allow')
  })

  it('5d skips the Tier 0 patterns under a HIGH header', () => {
    const f = facts({ question: q(high('Should Claude add the customer-visible label to the SKU table?'), 'HIGH: customer numbers') })
    expect(evaluateAskGate(f).kind).toBe('allow')
  })

  it('5g allows plain-English "main" and denies the main branch under a plain header', () => {
    expect(evaluateAskGate(facts({ question: q('What is the main risk here?') })).kind).toBe('allow')
    expect(denied(facts({ question: q('Promote develop -> main now?', 'Release') }))).toBe('g')
    expect(denied(facts({ question: q('Should Claude push to `main` today?', 'Release') }))).toBe('g')
  })

  it('5e denies an option that assigns James a run step under a plain header', () => {
    const question = q('How should the infra change land?', 'Infra change', [['Manual apply', 'James runs `pulumi up` from the laptop and the stack updates within about ten minutes.'], ['Pipeline', 'The pipeline applies it after the next merge, which takes about an hour, so the release waits until the evening.']])
    expect(denied(facts({ question }))).toBe('e')
  })

  it('5e does not apply under a HIGH header', () => {
    const question = q(high('How should the change land?'), 'HIGH: prod infra', [['Manual apply', 'James runs the apply from the laptop.'], ['Pipeline', 'The pipeline applies it.']])
    expect(evaluateAskGate(facts({ question })).kind).toBe('allow')
  })

  it('5f denies a request for a secret and names request_secret', () => {
    const d = evaluateAskGate(facts({ question: q('Paste the client secret for the GitHub App here.') }))
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') {
      expect(d.rule).toBe('f')
      expect(d.reason).toContain('request_secret')
      expect(d.reason).toContain('ask-gate rule f')
    }
  })

  it('5g denies a Tier 2 trigger from the config under a plain header', () => {
    expect(denied(facts({ triggers: ['pulumi up'], question: q('Should Claude run `pulumi up --stack dev` now?', 'Infra') }))).toBe('g')
  })

  // docketship#3293: the default trigger list is empty, so a word only the owner's own config names does not trip rule g.
  it('5g leaves pulumi up, prod, DNS and IAM to the config, and keeps force-push, main, secrets and billing generic', () => {
    for (const text of ['Should Claude run `pulumi up --stack dev` now?', 'Should Claude restart the prod worker now?', 'Should Claude change the DNS record now?', 'Should Claude widen the IAM role now?']) {
      expect(evaluateAskGate(facts({ question: q(`${PAD} ${text}`, 'Infra') })).kind).toBe('allow')
    }
    for (const trigger of ['prod', 'DNS', 'IAM']) expect(denied(facts({ triggers: [trigger], question: q(`${PAD} Should Claude change the ${trigger} setting now?`, 'Infra') }))).toBe('g')
    for (const text of ['Should Claude force-push the branch now?', 'Should Claude rotate the secret now?', 'Should Claude change the billing plan now?', 'Should Claude merge into main now?']) expect(denied(facts({ question: q(`${PAD} ${text}`, 'Infra') }))).toBe('g')
  })

  it('5g matches a config trigger as a whole word, so "product" does not trip "prod"', () => {
    expect(evaluateAskGate(facts({ triggers: ['prod'], question: q(`${PAD} Should Claude rename the product page now?`, 'Infra') })).kind).toBe('allow')
  })

  it('5e denies an option that assigns Ada a paste step, and the message names Ada', () => {
    const question = q(`${PAD} How should the config change land?`, 'Config change', [['Manual', 'Ada pastes the new value into the settings file and the service reads it within about ten minutes of the change.'], ['Pipeline', 'The pipeline applies it.']])
    const d = evaluateAskGate(facts({ ownerName: 'Ada', question }))
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') {
      expect(d.rule).toBe('e')
      expect(d.reason).toContain('Ada')
      expect(d.reason).not.toContain('James')
    }
  })

  it('5e reads the owner name from the process owner when the facts carry none', () => {
    const question = q(`${PAD} How should the config change land?`, 'Config change', [['Manual', 'James pastes the new value into the settings file and the service reads it within about ten minutes.'], ['Pipeline', 'The pipeline applies it.']])
    expect(denied(facts({ question }))).toBe('e')
  })

  it('5e also catches "the owner" and "you" as the one who runs the step', () => {
    for (const who of ['the owner', 'you']) {
      const question = q(`${PAD} How should the config change land?`, 'Config change', [['Manual', `${who} runs the apply from the laptop and the service reads it within about ten minutes.`], ['Pipeline', 'The pipeline applies it.']])
      expect(denied(facts({ ownerName: 'Ada', question }))).toBe('e')
    }
  })

  it('5h denies a HIGH question whose card lacks Undo', () => {
    const noUndo = CARD.replace(/\*\*Undo\*\*[^\n]*\n\n/, '')
    expect(denied(facts({ question: q(`${noUndo}\n\nShould Claude run the stack update?`, 'HIGH: prod infra') }))).toBe('h')
  })

  it('5h denies a HIGH question whose card headings run together in one paragraph', () => {
    const oneParagraph = CARD.replace(/\n\n/g, ' ')
    const d = evaluateAskGate(facts({ question: q(`${oneParagraph}\n\nShould Claude run the stack update?`, 'HIGH: prod infra') }))
    expect(d).toMatchObject({ kind: 'deny', rule: 'h' })
    if (d.kind === 'deny') expect(d.reason).toContain('not at the start of a line: If yes, If no, Who it affects, Undo, Cost, Claude recommends')
  })

  it('5h denies a HIGH question whose card sits only in the chat message', () => {
    expect(denied(facts({ question: q('Should Claude run the stack update now, as described in the release notes for the queue?', 'HIGH: prod infra'), visibleText: CARD }))).toBe('h')
  })

  it('allows a HIGH question with a full card, even when it names prod', () => {
    const f = facts({ question: q(high('Should Claude update the prod stack before the release?'), 'HIGH: prod infra', [['Yes, update now', 'The queue exists and the release proceeds today.'], ['No, wait', 'The release waits for a manual update.']]) })
    expect(evaluateAskGate(f)).toEqual({ kind: 'allow' })
  })

  it('allows a HIGH question carrying the full card in its own text with no chat text', () => {
    const f = facts({ visibleText: '', question: q(high('Should Claude update the prod stack?'), 'HIGH: prod infra') })
    expect(evaluateAskGate(f)).toEqual({ kind: 'allow' })
  })

  it('allows the third identical broken question with additionalContext naming the rules', () => {
    const f = facts({ question: q('Replace the body with /tmp/s42-2/pr-body-v4.md?'), priorDenials: 2 })
    const d = evaluateAskGate(f)
    expect(d.kind).toBe('allow-after-denials')
    if (d.kind === 'allow-after-denials') {
      expect(d.additionalContext).toContain('allowed after 2 denials')
      expect(d.additionalContext).toContain('c')
    }
    expect(denied({ ...f, priorDenials: 1 })).toBe('c')
  })
})

describe('ask-gate CLI entry', () => {
  function run(stdin: string, stateDir: string, config?: NonNullable<ReturnType<NonNullable<AskGateIo['readConfig']>>>) {
    const out: string[] = []
    const err: string[] = []
    const io: AskGateIo = {
      readStdin: () => stdin,
      readTail: (p) => fs.readFileSync(p, 'utf8'),
      readHead: (p) => fs.readFileSync(p, 'utf8'),
      stateDir,
      ...(config === undefined ? {} : { readConfig: () => config }),
      out: (t) => out.push(t),
      err: (t) => err.push(t),
    }
    return { code: askGateMain([], io), out: out.join(''), err: err.join('') }
  }

  function transcript(dir: string, policy: boolean): string {
    const file = path.join(dir, 't.jsonl')
    const lines = [
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: policy ? 'Work story.\nPolicy: merge=true risk=low decide=guess' : 'Work story.' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: PLAIN }] } },
    ]
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
    return file
  }

  const input = (file: string, question: string, header = 'Merge PR') =>
    JSON.stringify({ transcript_path: file, session_id: 's1', tool_name: 'AskUserQuestion', tool_input: { questions: [q(question, header)] } })

  it('denies with the hook JSON, then allows the third identical call with additionalContext', () => {
    const dir = tmpDir('ask-gate-test-')
    const file = transcript(dir, true)
    const stdin = input(file, 'Should Claude squash-merge PR #690 into develop?')
    const first = run(stdin, path.join(dir, 'state'))
    expect(first.code).toBe(0)
    const parsed = JSON.parse(first.out)
    expect(parsed.hookSpecificOutput.hookEventName).toBe('PreToolUse')
    expect(parsed.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(parsed.hookSpecificOutput.permissionDecisionReason).toContain('ask-gate rule d')
    expect(JSON.parse(run(stdin, path.join(dir, 'state')).out).hookSpecificOutput.permissionDecision).toBe('deny')
    const third = JSON.parse(run(stdin, path.join(dir, 'state')).out)
    expect(third.hookSpecificOutput.permissionDecision).toBe('allow')
    expect(third.hookSpecificOutput.additionalContext).toContain('allowed after 2 denials')
  })

  // docketship#3293: the hook reads the owner name and the trigger list from config.
  it('names the configured owner in a deny reason and applies the configured triggers', () => {
    const dir = tmpDir('ask-gate-test-')
    const file = transcript(dir, false)
    const step = JSON.stringify({ transcript_path: file, session_id: 's2', tool_name: 'AskUserQuestion', tool_input: { questions: [q(`${PAD} How should the config change land?`, 'Config change', [['Manual', 'Ada pastes the new value into the settings file and the service reads it within about ten minutes.'], ['Pipeline', 'The pipeline applies it.']])] } })
    const denial = JSON.parse(run(step, path.join(dir, 'state'), { owner: { login: 'ada', name: 'Ada' } }).out)
    expect(denial.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(denial.hookSpecificOutput.permissionDecisionReason).toContain('an option assigns Ada a run, paste')
    const infra = input(file, `${PAD} Should Claude run \`pulumi up\` now?`, 'Infra')
    expect(run(infra, path.join(dir, 'state-a'))).toEqual({ code: 0, out: '', err: '' })
    expect(JSON.parse(run(infra, path.join(dir, 'state-b'), { triggers: ['pulumi up'] }).out).hookSpecificOutput.permissionDecisionReason).toContain('ask-gate rule g')
  })

  it('prints nothing for the same merge question when the transcript has no Policy line', () => {
    const dir = tmpDir('ask-gate-test-')
    const file = transcript(dir, false)
    expect(run(input(file, 'Should Claude squash-merge PR #690 into develop?'), path.join(dir, 'state'))).toEqual({ code: 0, out: '', err: '' })
  })

  describe('Merge line in the transcript (#818)', () => {
    const userText = (text: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })
    const assistant = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: PLAIN }] } }
    const write = (dir: string, entries: unknown[]): string => {
      const file = path.join(dir, 't.jsonl')
      fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
      return file
    }
    const ask = 'Should Claude squash-merge PR #690 into develop?'
    const decisionOf = (entries: unknown[]): string | null => {
      const dir = tmpDir('ask-gate-test-')
      const out = run(input(write(dir, entries), ask), path.join(dir, 'state')).out
      return out === '' ? null : (JSON.parse(out).hookSpecificOutput.permissionDecision as string)
    }
    const brief = userText('Work story.\nPolicy: merge=true risk=low decide=guess\nMerge: held (touches infra/**)')

    it('denies when the newest Merge line reads allowed, though the brief said held', () => {
      expect(decisionOf([brief, assistant, userText('Wake: checks finished: success on pr.\nMerge: allowed')])).toBe('deny')
    })

    it('allows when the newest Merge line reads held, though the brief said Policy merge=true', () => {
      expect(decisionOf([userText('Work story.\nPolicy: merge=true risk=low decide=guess\nMerge: allowed'), assistant, userText('Wake: x\nMerge: held (touches infra/**)')])).toBeNull()
    })

    it('reads a Merge line quoted inside an assistant message as nothing', () => {
      const quoted = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `${PLAIN}\nMerge: held (touches x)` }] } }
      expect(decisionOf([userText('Work story.\nPolicy: merge=true risk=low decide=guess'), quoted])).toBe('deny')
    })
  })

  it('allows (prints nothing) on unparseable stdin', () => {
    const r = run('not json', tmpDir('ask-gate-test-'))
    expect(r.code).toBe(0)
    expect(r.out).toBe('')
    expect(r.err).toContain('ask-gate: allowed on error')
  })
})
