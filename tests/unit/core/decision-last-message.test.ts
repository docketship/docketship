// docketship#24: a waiting-on card with no current brief carries the commands, paths and links of the thread's last message; a current brief keeps the card to its own steps.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import { OWNER_WAIT, type Presentation, type RowState, type ThreadFacts } from '../../../src/core/model.js'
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

// docketship#233: an epic card that offers Accept links the document its owner item names, even when the thread's closing message cited nothing.
describe('decisionFor lastMessage on an epic Accept card (docketship#233)', () => {
  const VERIFIED = 'epic verification passed (accept each remaining owner check to close the epic)'
  const wait = (steps?: { commands: string[]; paths: string[]; links: string[] }): RowState => ({
    kind: 'busy',
    work: { kind: 'ended', thread: { threadId: 't1' }, draining: false, ending: { kind: 'waiting-on', pr: null, text: VERIFIED, wait: { kind: OWNER_WAIT }, ...(steps === undefined ? {} : { steps }) } },
    facts: { kind: 'needs-owner', need: 'verify', detail: 'held for the owner' },
  } as unknown as RowState)
  const accept = { section: 'needs-you', need: 'answer', label: 'Accept', actions: [{ op: 'reply' }, { op: 'settle' }, { op: 'accept-item' }] } as unknown as Presentation
  const ITEM = 'the tutorial in `docs/tutorial.md` takes a new user from install to one finished sample story; the page is https://docs.example.test/tutorial.'

  it('carries the path and link an owner item cites when the closing message cited none', () => {
    expect(decisionFor(wait(), accept, { ownerItems: [ITEM] }).lastMessage).toEqual({ commands: [], paths: ['docs/tutorial.md'], links: ['https://docs.example.test/tutorial'] })
  })

  it('merges the items steps into the closing message steps, each once', () => {
    const steps = { commands: ['pnpm build'], paths: ['docs/tutorial.md', 'docs/other.md'], links: [] }
    expect(decisionFor(wait(steps), accept, { ownerItems: [ITEM] }).lastMessage).toEqual({ commands: ['pnpm build'], paths: ['docs/tutorial.md', 'docs/other.md'], links: ['https://docs.example.test/tutorial'] })
  })

  it('carries nothing when no owner item cites a path or link', () => {
    expect(decisionFor(wait(), accept, { ownerItems: ['the sample story finishes'] })).not.toHaveProperty('lastMessage')
  })
})
