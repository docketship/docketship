import { describe, expect, it, vi } from 'vitest'
import type { ActionTarget as WorkOption } from '../../packages/hub/src/rows/action-target.js'
import { answerMessage, firstMessage } from '../../src/templates/briefs.js'
import { createStarter } from '../../src/launch/runners.js'
import { option, config, t3Of, fakeGit, TRIAGE_INSTRUCTION, issueOption } from '../helpers/start-fixtures.js'

describe('firstMessage', () => {
  it('uses /goal when the option has a goal', () => {
    const lines = firstMessage(option).split('\n')
    expect(lines[0]).toMatch(/^\/goal This goal is satisfied when EITHER/)
    expect(lines[1]).toBe(`EP-1 is done ${TRIAGE_INSTRUCTION}`)
  })

  it('asks the thread to write the Done-when when goal is null', () => {
    const first = firstMessage({ ...option, goal: null }).split('\n')[0]!
    expect(first.startsWith('Work story prediction:EP:EP-1 "Login retry" (parent prediction:EP). Read the GitHub issue first and fill in its Done-when there, then end your reply with a final line `GOAL: <condition>`')).toBe(true)
    expect(first.endsWith(TRIAGE_INSTRUCTION)).toBe(true)
  })

  it('omits the parent clause when parentId is null', () => {
    const first = firstMessage({ ...option, goal: null, rung: 'epic', id: 'prediction:EP', parentId: null }).split('\n')[0]!
    expect(first.startsWith('Work epic prediction:EP "Login retry". Read the GitHub issue first')).toBe(true)
    expect(first).not.toContain('(parent')
  })
})

describe('firstMessage autostart parking (docketship#724)', () => {
  it('tells an autostarted thread to park questions under ## Parked, add needs-decision, and end its turn', () => {
    const text = firstMessage({ ...option, goal: null }, [], [], { autostart: true })
    expect(text).toContain('started by the bridge')
    expect(text).toContain('## Parked')
    expect(text).toContain('gh issue edit https://github.com/example-org/example-app/issues/1 --add-label needs-decision')
    expect(text).toContain('gh api repos/example-org/example-app/issues/1 -X PATCH -F body=@file')
    expect(text).toContain('end your turn')
  })

  it('adds nothing to a goal row or to a Start without the option', () => {
    expect(firstMessage(option, [], [], { autostart: true })).toContain('started by the bridge')
    expect(firstMessage(option)).not.toContain('started by the bridge')
    expect(firstMessage({ ...option, goal: null })).not.toContain('started by the bridge')
  })
})

describe('autostart brief (docketship#726)', () => {
  const PARKED_EXIT = '`## Parked` written and `needs-decision` added'

  async function launchedText(overrides?: { autostart?: true }): Promise<string> {
    const { t3, launched } = t3Of()
    let n = 0
    const run = createStarter({ t3, config, git: fakeGit(), newId: () => `id-${++n}`, now: () => '2026-10-22T12:00:00.000Z', sleep: async () => undefined, threads: { record: vi.fn(), history: () => [] } }, 'story')
    await run(option, overrides)
    return launched[0]!.text
  }

  it('names the autostart tick as the presser in the Intent line', async () => {
    const text = await launchedText({ autostart: true })
    expect(text).toMatch(/\nIntent: start \(the bridge's autostart tick pressed Start on this story/)
    expect(text).not.toContain('James pressed Start')
  })

  it('a click-started Start still reads "James pressed Start"', async () => {
    const text = await launchedText()
    expect(text).toContain('Intent: start (James pressed Start on this story)')
    expect(text).not.toContain('autostart tick')
  })

  for (const [name, row] of [['goal row', option], ['no-goal row', { ...option, goal: null }]] as const) {
    it(`${name}: the blocked exit and the GOAL condition accept the parked exit`, () => {
      const text = firstMessage(row, [], [], { autostart: true })
      expect(text).toContain(`OR ${PARKED_EXIT}`)
      expect(text).toContain('This goal is satisfied when EITHER the story status is `blocked`')
    })

    it(`${name}: the autostart brief holds no instruction to end on AskUserQuestion`, () => {
      expect(firstMessage(row, [], [], { autostart: true })).not.toContain('AskUserQuestion')
    })

    it(`${name}: a click-started brief still ends on AskUserQuestion and has no parked exit`, () => {
      const text = firstMessage(row)
      expect(text).toContain('carries the AskUserQuestion call')
      expect(text).not.toContain(PARKED_EXIT)
    })
  }
})

describe('firstMessage entry triage (PICKER-37)', () => {
  it('tells a goal thread to run entry triage and write Triage into the story record, with /goal still first', () => {
    const text = firstMessage(option)
    expect(text.startsWith('/goal ')).toBe(true)
    expect(text).toContain(TRIAGE_INSTRUCTION)
  })

  it('tells a no-goal thread to run entry triage and write Triage into the story record', () => {
    const text = firstMessage({ ...option, goal: null })
    expect(text).toContain(TRIAGE_INSTRUCTION)
  })
})

describe('firstMessage first line for a GitHub-issue row', () => {
  it('says to read the issue and fill in Done-when there', () => {
    expect(firstMessage(issueOption).split('\n')[0]).toBe(
      `Work story prediction:EP:EP-1 "Login retry" (parent prediction:EP). Read the GitHub issue first and fill in its Done-when there, then end your reply with a final line \`GOAL: <condition>\` holding that condition, where the condition opens with: "This goal is satisfied when EITHER the story status is \`blocked\` or \`needs-input\` and the final message names the reason and carries the AskUserQuestion call, OR every item below holds:". ${TRIAGE_INSTRUCTION}`,
    )
  })
})

describe('answerMessage', () => {
  it('numbers the option questions in order', () => {
    const message = answerMessage({ ...option, questions: ['a', 'b'] })
    const indexA = message.indexOf('1. a')
    const indexB = message.indexOf('2. b')
    expect(indexA).toBeGreaterThanOrEqual(0)
    expect(indexB).toBeGreaterThan(indexA)
  })
})


describe('GitHub issue instructions', () => {
  const messages: Array<[string, (o: WorkOption) => string, WorkOption]> = [
    ['firstMessage', firstMessage, issueOption],
    ['answerMessage', answerMessage, { ...issueOption, questions: ['a'] }],
  ]
  for (const [name, build, withUrl] of messages) {
    it(`${name} tells the thread the issue is the record, with exact commands`, () => {
      const text = build(withUrl)
      expect(text).toContain('https://github.com/example-org/example-app/issues/42')
      expect(text).toContain('## Done when')
      expect(text).toContain("## Won't")
      expect(text).toContain('gh api repos/example-org/example-app/issues/42 -X PATCH -F body=@file')
      expect(text).toContain('docketship issue-status example-org/example-app 42 needs-input "<question>"')
      expect(text).toContain('docketship issue-status example-org/example-app 42 active')
      expect(text).toContain('story/')
      expect(text).toContain('Closes #42')
    })

    it(`${name} does not point a GitHub-issue row at docs/goals or the task file`, () => {
      const text = build(withUrl)
      expect(text).not.toContain('docs/goals')
      expect(text).not.toContain('task file')
      expect(text).not.toContain('ladder line')
    })

    it(`${name} throws naming the missing issue url for a row with no url (docketship#425)`, () => {
      const { url: _url, ...rest } = withUrl
      expect(() => build(rest)).toThrow(/has no issue url/)
    })

    it(`${name} throws naming the missing issue url for a url that is not a GitHub issue (docketship#425)`, () => {
      expect(() => build({ ...withUrl, url: 'https://github.com/example-org/example-app/blob/develop/docs/goals/epic-EP.md#L3' })).toThrow(/has no issue url/)
    })
  }

  describe('Stop-hook exit clauses (#424)', () => {
    const goalText = firstMessage({ ...issueOption, goal: 'EP-1 is done' })

    it('says the goal is also satisfied when the story status is blocked or needs-input and the final message names the reason', () => {
      expect(goalText).toContain('also satisfied when the story status is `blocked` or `needs-input`')
      expect(goalText).toContain('final message names the reason')
    })

    it('allows Refs #N in place of Closes #N when the story record lists a parked remainder', () => {
      expect(goalText).toContain('Closes #42')
      expect(goalText).toContain('Refs #42')
      expect(goalText).toContain('## Parked')
    })

    it('step 2 sets needs-input first, then ends the turn with one batched AskUserQuestion call (#91)', () => {
      const step2 = goalText.split('\n').find((line) => line.startsWith('2. ')) ?? ''
      expect(step2).toContain('needs-input "<question>"')
      expect(step2).toContain('then end the turn with one batched AskUserQuestion call')
      expect(step2.indexOf('docketship issue-status')).toBeLessThan(step2.indexOf('AskUserQuestion'))
    })

    it('step 6 and the goal clause say a blocked or needs-input final message carries the AskUserQuestion call (#91)', () => {
      const step6 = goalText.split('\n').find((line) => line.startsWith('6. ')) ?? ''
      expect(step6).toContain('final message names the reason and carries the AskUserQuestion call')
      expect(goalText.split('\n')[0]).toContain('the final message names the reason and carries the AskUserQuestion call, OR')
    })

    it('carries the same clauses in a Work-story message that has no goal', () => {
      const text = firstMessage(issueOption)
      expect(text).toContain('also satisfied when the story status is `blocked` or `needs-input`')
      expect(text).toContain('Refs #42')
    })
  })

  describe('goal-text structure (#488)', () => {
    const goal = '- `cmd:` the rg lists only core/git.ts\n- `test:` a unit test pins it'
    const goalText = firstMessage({ ...issueOption, goal })
    const clause = 'This goal is satisfied when EITHER the story status is `blocked` or `needs-input` and the final message names the reason and carries the AskUserQuestion call, OR every item below holds:'

    it('opens the /goal condition with the blocked/needs-input clause, before the first cmd: line', () => {
      expect(goalText.startsWith(`/goal ${clause}\n${goal}`)).toBe(true)
      expect(goalText.indexOf(clause)).toBeLessThan(goalText.indexOf('`cmd:`'))
    })

    it('tells a no-goal issue thread to open its /goal condition with the same clause', () => {
      expect(firstMessage(issueOption)).toContain(`holding that condition, where the condition opens with: "${clause}"`)
    })

    it('throws for a goal row with no issue url (docketship#425)', () => {
      const { url: _url, ...rest } = issueOption
      expect(() => firstMessage({ ...rest, goal })).toThrow(/has no issue url/)
    })
  })

  it('firstMessage for a row that has a goal opens with /goal and still names the issue and PATCH command', () => {
    const text = firstMessage({ ...issueOption, goal: 'EP-1 is done' })
    expect(text.startsWith('/goal This goal is satisfied when EITHER')).toBe(true)
    expect(text).toContain('EP-1 is done')
    expect(text).toContain('https://github.com/example-org/example-app/issues/42')
    expect(text).toContain('gh api repos/example-org/example-app/issues/42 -X PATCH -F body=@file')
    expect(text).not.toContain('docs/goals')
  })
})
