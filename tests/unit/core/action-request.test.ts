// Row lifecycle (reqts/row-lifecycle.md §7.1): a row action's body is a discriminated union on `op`.
import { describe, expect, it } from 'vitest'
import { ACTION_OPS } from '../../../src/core/model.js'
import { LAUNCH_OPS } from '../../../src/core/action-spec.js'
import { parseActionRequest } from '../../../src/core/action-request.js'

const MODEL = { instanceId: 'fable', model: 'fable-5.1' }

describe('parseActionRequest', () => {
  it('accepts every op that takes no arguments with just the op', () => {
    const withArgs = new Set(['answer-with-text', 'accept-item', 'file-follow-up', 'answer-input', 'flag', 'reply', 'bind', 'comment-line', 'start-attempts', 'keep-attempt'])
    for (const op of ACTION_OPS.filter((o) => !withArgs.has(o))) {
      const parsed = parseActionRequest({ op })
      expect(parsed, op).toMatchObject({ ok: true, request: { op } })
    }
  })

  it('rejects a body with no op, an unknown op, or a body that is not an object', () => {
    for (const body of [{}, { op: 'detonate' }, null, 'start', 7, []]) {
      const parsed = parseActionRequest(body)
      expect(parsed.ok, JSON.stringify(body)).toBe(false)
      if (!parsed.ok) expect(parsed.error).toMatch(/\S/)
    }
  })

  it('keeps modelSelection and runtimeMode on a launch op and rejects a malformed one', () => {
    for (const op of LAUNCH_OPS.filter((o) => o !== 'answer-with-text')) {
      expect(parseActionRequest({ op, modelSelection: MODEL, runtimeMode: 'full-access' }), op).toMatchObject({
        ok: true,
        request: { op, modelSelection: MODEL, runtimeMode: 'full-access' },
      })
      expect(parseActionRequest({ op, runtimeMode: 'yolo' }).ok, op).toBe(false)
      expect(parseActionRequest({ op, modelSelection: { instanceId: '', model: 'm' } }).ok, op).toBe(false)
    }
  })

  it('ENV-3 (#743), docketship#1398: start, start-new, answer and review keep a non-blank environmentId, and other launch ops drop it', () => {
    for (const op of ['start', 'start-new', 'answer', 'review']) {
      expect(parseActionRequest({ op, environmentId: 'beta' }), op).toMatchObject({ ok: true, request: { op, environmentId: 'beta' } })
      expect(parseActionRequest({ op, environmentId: '  ' }).ok, op).toBe(false)
    }
    const define = parseActionRequest({ op: 'define', environmentId: 'beta' })
    expect(define.ok && 'environmentId' in define.request).toBe(false)
  })

  it('answer-with-text needs non-blank text and also takes the launch fields', () => {
    expect(parseActionRequest({ op: 'answer-with-text', text: '  yes  ', modelSelection: MODEL })).toMatchObject({ ok: true, request: { text: 'yes', modelSelection: MODEL } })
    expect(parseActionRequest({ op: 'answer-with-text', text: '   ' }).ok).toBe(false)
    expect(parseActionRequest({ op: 'answer-with-text' }).ok).toBe(false)
  })

  it('thread-on-this takes optional non-blank text with the launch fields', () => {
    expect(parseActionRequest({ op: 'thread-on-this', text: '  rebase and fix  ', modelSelection: MODEL })).toMatchObject({ ok: true, request: { op: 'thread-on-this', text: 'rebase and fix', modelSelection: MODEL } })
    expect(parseActionRequest({ op: 'thread-on-this' })).toMatchObject({ ok: true, request: { op: 'thread-on-this' } })
    expect(parseActionRequest({ op: 'thread-on-this', text: '   ' }).ok).toBe(false)
  })

  it('comment-line needs a path, a whole line of 1 or more, a LEFT or RIGHT side and a non-blank text (docketship#4104)', () => {
    expect(parseActionRequest({ op: 'comment-line', path: 'a.ts', line: 42, side: 'RIGHT', text: ' rename this ' })).toMatchObject({ ok: true, request: { op: 'comment-line', path: 'a.ts', line: 42, side: 'RIGHT', text: 'rename this' } })
    for (const bad of [{ path: '' }, { line: 0 }, { line: 1.5 }, { side: 'MIDDLE' }, { text: '  ' }]) expect(parseActionRequest({ op: 'comment-line', path: 'a.ts', line: 42, side: 'RIGHT', text: 'x', ...bad }).ok, JSON.stringify(bad)).toBe(false)
  })

  it('reply needs non-blank text, and bind needs a non-blank threadId', () => {
    expect(parseActionRequest({ op: 'reply', text: '  go on  ' })).toMatchObject({ ok: true, request: { op: 'reply', text: 'go on' } })
    expect(parseActionRequest({ op: 'reply' }).ok).toBe(false)
    expect(parseActionRequest({ op: 'reply', text: '   ' }).ok).toBe(false)
    expect(parseActionRequest({ op: 'bind', threadId: 't-1' })).toMatchObject({ ok: true, request: { op: 'bind', threadId: 't-1' } })
    expect(parseActionRequest({ op: 'bind' }).ok).toBe(false)
    expect(parseActionRequest({ op: 'bind', threadId: ' ' }).ok).toBe(false)
  })

  it('retry is a launch op and takes the launch fields', () => {
    expect(LAUNCH_OPS).toContain('retry')
    expect(parseActionRequest({ op: 'retry', modelSelection: MODEL })).toMatchObject({ ok: true, request: { op: 'retry', modelSelection: MODEL } })
  })

  it('snooze takes an optional nullable until', () => {
    expect(parseActionRequest({ op: 'snooze' })).toMatchObject({ ok: true })
    expect(parseActionRequest({ op: 'snooze', until: null })).toMatchObject({ ok: true, request: { until: null } })
    expect(parseActionRequest({ op: 'snooze', until: '2099-01-01T00:00:00Z' })).toMatchObject({ ok: true, request: { until: '2099-01-01T00:00:00Z' } })
    expect(parseActionRequest({ op: 'snooze', until: 5 }).ok).toBe(false)
  })

  it('accept-item and file-follow-up need a non-blank itemText; file-follow-up also needs text', () => {
    expect(parseActionRequest({ op: 'accept-item', itemText: ' James: it works ' })).toMatchObject({ ok: true, request: { itemText: 'James: it works' } })
    expect(parseActionRequest({ op: 'accept-item' }).ok).toBe(false)
    expect(parseActionRequest({ op: 'accept-item', itemText: ' ' }).ok).toBe(false)
    expect(parseActionRequest({ op: 'file-follow-up', itemText: 'item', text: 'follow up' })).toMatchObject({ ok: true })
    expect(parseActionRequest({ op: 'file-follow-up', itemText: 'item' }).ok).toBe(false)
    expect(parseActionRequest({ op: 'file-follow-up', text: 'follow up' }).ok).toBe(false)
  })

  it('close takes an optional as of done or dropped', () => {
    expect(parseActionRequest({ op: 'close' })).toMatchObject({ ok: true })
    expect(parseActionRequest({ op: 'close', as: 'dropped' })).toMatchObject({ ok: true, request: { as: 'dropped' } })
    expect(parseActionRequest({ op: 'close', as: 'done' })).toMatchObject({ ok: true, request: { as: 'done' } })
    expect(parseActionRequest({ op: 'close', as: 'banana' }).ok).toBe(false)
  })

  it('carries an optional requestId and subject', () => {
    expect(parseActionRequest({ op: 'merge', requestId: 'r-1', subject: 'pr:a/b#1' })).toMatchObject({ ok: true, request: { requestId: 'r-1', subject: 'pr:a/b#1' } })
    expect(parseActionRequest({ op: 'merge', requestId: '' }).ok).toBe(false)
    expect(parseActionRequest({ op: 'merge', headSha: 'abc' })).toMatchObject({ ok: true, request: { headSha: 'abc' } })
    expect(parseActionRequest({ op: 'merge-now', headSha: 'abc' })).toMatchObject({ ok: true, request: { headSha: 'abc' } })
    expect(parseActionRequest({ op: 'merge', headSha: '' }).ok).toBe(false)
  })

  it('names the failing field in the error', () => {
    const parsed = parseActionRequest({ op: 'accept-item', itemText: '' })
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.error).toContain('itemText')
  })
})
