// #1098: a model-table cell whose thread ends with no assistant message names, in the nightly log, what T3's thread
// detail holds. This file tests the summary (tests/helpers/model-table-detail.ts) against scripted detail bodies.
import { describe, expect, it } from 'vitest'
import { assistantTextOf, summarizeDetail } from '../helpers/model-table-detail.js'

describe('summarizeDetail', () => {
  it('counts each projection list and quotes the newest messages, items and activities', () => {
    const text = summarizeDetail({
      projection: {
        messages: [{ id: 'm1', role: 'user', text: 'probe' }, { id: 'm2', role: 'assistant', text: 'Not logged in.', streaming: false }],
        turnItems: [{ type: 'assistant_message' }, { type: 'error', message: 'provider exited 1' }],
        activities: [{ kind: 'runtime.error', summary: 'session closed' }],
        runtimeRequests: [],
      },
    })
    expect(text).toContain('messages=2 turnItems=2 activities=1 runtimeRequests=0')
    expect(text).toContain('assistant: Not logged in.')
    expect(text).toContain('provider exited 1')
    expect(text).toContain('runtime.error: session closed')
  })

  it('cuts a long body to 600 characters', () => {
    const text = summarizeDetail({ projection: { messages: [{ id: 'm', role: 'assistant', text: 'y'.repeat(2000) }] } })
    expect(text.length).toBeLessThanOrEqual(600)
  })

  it('reports a body with no projection', () => {
    expect(summarizeDetail({ error: 'nope' })).toBe('detail has no projection')
  })
})

describe('assistantTextOf', () => {
  it('returns the newest assistant message text', () => {
    const body = { projection: { messages: [{ id: 'm1', role: 'user', text: 'probe' }, { id: 'm2', role: 'assistant', text: 'first' }, { id: 'm3', role: 'assistant', text: 'YOU CAN SETTLE THIS ISSUE NOW.' }] } }
    expect(assistantTextOf(body)).toBe('YOU CAN SETTLE THIS ISSUE NOW.')
  })

  it('returns null when no assistant message has text', () => {
    expect(assistantTextOf({ projection: { messages: [{ id: 'm1', role: 'user', text: 'probe' }, { id: 'm2', role: 'assistant', text: '' }] } })).toBeNull()
    expect(assistantTextOf({ projection: {} })).toBeNull()
    expect(assistantTextOf({ error: 'nope' })).toBeNull()
  })
})
