// docketship#24: a waiting-on card with no current brief carries the commands, paths and links of the thread's last message; a current brief keeps the card to its own steps.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import type { Presentation, RowState, ThreadFacts } from '../../../src/core/model.js'
import { classifyEnding } from '../../../src/core/work.js'

const FENCE = '```'
const pres = (): Presentation => ({ section: 'needs-you', need: 'answer', label: 'Waiting on you: run the commands', actions: [{ op: 'reply' }, { op: 'settle' }] } as unknown as Presentation)
const message = (text: string): ThreadFacts => ({ threadId: 't1', createdAt: '', updatedAt: '', settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: '', branch: null, relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [], openUserInput: null, subagents: [], messages: [{ id: 'm1', role: 'assistant', createdAt: '2026-12-10T10:00:00Z', text, streaming: false, createdBy: null }] } as unknown as ThreadFacts)
const WITH = `Run this:\n\n${FENCE}bash\ngh issue edit 24 --add-label needs-decision\n${FENCE}\n\nSee /srv/app/notes.md and https://github.com/o/r/issues/24.\n\nWAITING ON OWNER: run the commands`
const state = (text: string): RowState => ({
  kind: 'busy',
  work: { kind: 'ended', thread: { threadId: 't1' }, draining: false, ending: classifyEnding(message(text), null, { nudgeCapReached: false }) },
  facts: { kind: 'ready' },
} as unknown as RowState)
const brief = { head: null, parts: { what: 'Run one command.', why: 'It labels the story.', evidence: 'None.', recommendation: 'Run it.', options: 'Run it; or reply.' } }

describe('decisionFor lastMessage (docketship#24)', () => {
  it('carries the message steps when no brief exists', () => {
    expect(decisionFor(state(WITH), pres(), {}).lastMessage).toEqual({ commands: ['gh issue edit 24 --add-label needs-decision'], paths: ['/srv/app/notes.md'], links: ['https://github.com/o/r/issues/24'] })
  })

  it('carries nothing when the message held no steps', () => {
    expect(decisionFor(state('WAITING ON OWNER: run the commands'), pres(), {})).not.toHaveProperty('lastMessage')
  })

  it('carries nothing when a current brief exists', () => {
    const d = decisionFor(state(WITH), pres(), { brief })
    expect(d.brief).toBeDefined()
    expect(d).not.toHaveProperty('lastMessage')
  })
})
