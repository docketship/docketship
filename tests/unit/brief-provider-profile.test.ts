import { describe, expect, it } from 'vitest'
import { threadMessage } from '../../src/templates/context-bundle.js'
import { DEFAULT_TABLE } from '../../src/model-select/table.js'
import { LANES, CATEGORIES } from '../../src/model-select/types.js'
import { BARE_PROFILE, FULL_PROFILE, profileFor, type ProviderProfile } from '../../src/core/provider-profile.js'
import { answerMessage, approveMessage, defineMessage, firstMessage, reproMessage, reviewMessage, unblockMessage, verifyMessage } from '../../src/templates/briefs.js'
import { ruleVars } from '../../src/templates/templates.js'
import { ROWS } from '../fixtures/brief/rows.js'

// Each list names the phrases one missing capability must remove from a brief.
const ASK = ['AskUserQuestion']
const MCP = ['t3_background_wait', 'watch_pull_request', 'unwatch_pull_request', 'request_secret', 'list_scheduled_tasks', 'schedule_task', 'preview_open']
const HOOK = ['Stop-hook', 'Stop hook', 'ask-gate hook']
const GOAL = ['/goal']

const epic = { ...ROWS['start-issue'], rung: 'epic' as const }
const pr = { ...ROWS['review-issue'], kind: 'pr' as const }

/** The briefs a model-table route can reach: Start (plain, goal, autostart), Verify (plain, autostart), the six conversation builders (docketship#1096) and the shared fragments every Fix and Thread ends with. */
const briefs = (profile: ProviderProfile): Record<string, string> => ({
  'start': firstMessage(ROWS['start-issue'], [], [], { profile }),
  'start-goal': firstMessage(ROWS['start-goal-issue'], [], [], { profile }),
  'start-autostart': firstMessage(ROWS['start-issue'], [], [], { autostart: true, profile }),
  'verify': verifyMessage(epic, [], [], { profile }),
  'verify-autostart': verifyMessage(epic, [], [], { autostart: true, profile }),
  'answer': answerMessage(ROWS['answer-issue'], [], [], { profile }),
  'review': reviewMessage(ROWS['review-issue'], [], [], { profile }),
  'review-pr': reviewMessage(pr, [], [], { profile }),
  'unblock': unblockMessage(ROWS['unblock-issue'], [], [], { profile }),
  'define': defineMessage(ROWS['define-issue'], [], [], { profile }),
  'repro': reproMessage(ROWS['define-issue'], [], [], { profile }),
  'approve': approveMessage(ROWS['approve-issue'], { profile }),
  'thread': threadMessage(ROWS['start-issue'], [], [], undefined, profile),
  'work rules': ruleVars(undefined, false, profile).workRules,
  'contract': ruleVars(undefined, false, profile).contract,
  'contract-autostart': ruleVars(undefined, true, profile).contract,
})

describe('a brief renders from the provider capability profile (docketship#1076)', () => {
  it('a full profile renders every brief as it rendered before the profile existed', () => {
    const full = briefs(FULL_PROFILE)
    expect(full['start']).toBe(firstMessage(ROWS['start-issue']))
    expect(full['start-goal']).toBe(firstMessage(ROWS['start-goal-issue']))
    expect(full['start-autostart']).toBe(firstMessage(ROWS['start-issue'], [], [], { autostart: true }))
    expect(full['verify']).toBe(verifyMessage(epic))
    expect(full['answer']).toBe(answerMessage(ROWS['answer-issue']))
    expect(full['review']).toBe(reviewMessage(ROWS['review-issue']))
    expect(full['review-pr']).toBe(reviewMessage(pr))
    expect(full['unblock']).toBe(unblockMessage(ROWS['unblock-issue']))
    expect(full['define']).toBe(defineMessage(ROWS['define-issue']))
    expect(full['repro']).toBe(reproMessage(ROWS['define-issue']))
    expect(full['approve']).toBe(approveMessage(ROWS['approve-issue']))
    expect(full['thread']).toBe(threadMessage(ROWS['start-issue'], []))
    expect(full['work rules']).toBe(ruleVars().workRules)
    expect(full['contract']).toBe(ruleVars().contract)
    expect(full['contract-autostart']).toBe(ruleVars(undefined, true).contract)
  })

  const lacks: Array<[keyof ProviderProfile, string[]]> = [['askTool', ASK], ['mcp', MCP], ['stopHook', HOOK], ['slashGoal', GOAL]]
  for (const [capability, phrases] of lacks) {
    it(`a profile with ${capability} off names none of ${phrases.join(', ')} in any brief`, () => {
      const profile = { ...FULL_PROFILE, [capability]: false }
      for (const [name, text] of Object.entries(briefs(profile))) {
        for (const phrase of phrases) expect(text, `${name} brief`).not.toContain(phrase)
      }
    })
  }

  it('a profile with askTool off ends a question as a ## Parked bullet, and a profile with it on ends it as AskUserQuestion', () => {
    const bare = briefs({ ...FULL_PROFILE, askTool: false })
    expect(bare['start']).toContain('`## Parked`')
    expect(bare['start']).toContain('`needs-decision`')
    expect(briefs(FULL_PROFILE)['start']).toContain('AskUserQuestion')
  })

  it('a profile with slashGoal off opens a goal brief with the goal text, not a /goal command', () => {
    const text = briefs({ ...FULL_PROFILE, slashGoal: false })['start-goal'] as string
    expect(text.startsWith('/goal')).toBe(false)
    expect(text).toContain('- test: the golden test passes')
  })

  it('a profile with mcp off tells the thread the bridge watches every PR, in place of arming a wake', () => {
    const text = briefs({ ...FULL_PROFILE, mcp: false })['contract'] as string
    expect(text).toContain('`WAITING ON CHECKS: <what> (<wake>)`')
    expect(text).toContain('the bridge watches every PR')
  })

  it('every cell of the model table renders briefs that promise only what its provider has', () => {
    for (const tier of CATEGORIES) for (const lane of LANES) {
      const cell = DEFAULT_TABLE[tier][lane]
      const profile = profileFor(cell)
      for (const [name, text] of Object.entries(briefs(profile))) {
        const where = `${tier}/${lane} ${name}`
        if (!profile.askTool) for (const phrase of ASK) expect(text, where).not.toContain(phrase)
        if (!profile.mcp) for (const phrase of MCP) expect(text, where).not.toContain(phrase)
        if (!profile.stopHook) for (const phrase of HOOK) expect(text, where).not.toContain(phrase)
        if (!profile.slashGoal) for (const phrase of GOAL) expect(text, where).not.toContain(phrase)
      }
    }
  })

  it('a bare profile keeps the shared steps (triage, Done-when) of a full profile', () => {
    expect(briefs(BARE_PROFILE)['start']).not.toBe(briefs(FULL_PROFILE)['start'])
    expect(briefs(BARE_PROFILE)['start']).toContain('Triage: <size>')
    expect(briefs(BARE_PROFILE)['start']).toContain('## Done when')
  })

  // docketship#1096: the six conversation builders name Claude-only tools in their own text and in the steps they pick.
  it('the seven conversation briefs rendered with the bare profile name none of the Claude-only tools', () => {
    const phrases = ['AskUserQuestion', 'watch_pull_request', 't3_background_wait', '/goal', 'Stop hook']
    for (const name of ['answer', 'review', 'review-pr', 'unblock', 'define', 'repro', 'approve', 'thread']) {
      const text = briefs(BARE_PROFILE)[name] as string
      for (const phrase of phrases) expect(text, `${name} brief`).not.toContain(phrase)
    }
  })

  it('a bare profile parks the seven conversation briefs where James answers in the issue', () => {
    const bare = briefs(BARE_PROFILE)
    for (const name of ['answer', 'review', 'unblock', 'repro', 'approve', 'thread']) {
      expect(bare[name], `${name} brief`).toContain('`## Parked`')
      expect(bare[name], `${name} brief`).toContain('needs-decision')
    }
  })
})
