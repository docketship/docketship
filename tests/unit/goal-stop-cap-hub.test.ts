// docketship#2363: the goal Stop hook posts its turn to the hub when DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN name one; docketship#4012: with no hub it records nothing.
import { describe, expect, it, vi } from 'vitest'
import { goalStopCapMain, turnRecorderFor, type GoalStopCapIo } from '../../src/hooks/goal-stop-cap.js'
import type { TranscriptEntry } from '../../src/hooks/stop-transcript.js'

const HUB = { url: 'https://hub.example.test:8975/', token: 'hub-token' }
const ISSUE_URL = 'https://github.com/acme/widgets/issues/42'
const CONDITION = `- \`cmd:\` an unsatisfiable check.\n\nThe GitHub issue is this story's record: ${ISSUE_URL}. Read it first.`
const REF = { owner: 'acme', repo: 'widgets', number: 42 }
const ANSWER = { stop: true, reason: 'the turn budget ran out (50 of 50 turns)', spend: { launches: 0, turns: 50, hours: 1 }, budget: { launches: 8, turns: 50, hours: 72 } }

const fakeFetch = (answer: Response | Error = Response.json(ANSWER)) =>
  vi.fn(async (_url: string, _init: RequestInit): Promise<Response> => {
    if (answer instanceof Error) throw answer
    return answer
  })

describe('turnRecorderFor (docketship#2363)', () => {
  it('posts the story to the hub\'s budget verb with the bearer token when a hub is configured', async () => {
    const fetcher = fakeFetch()
    const verdict = await turnRecorderFor({ hub: HUB, fetcher })?.(REF)
    expect(verdict).toMatchObject({ stop: true, reason: ANSWER.reason })
    expect(fetcher).toHaveBeenCalledTimes(1)
    const [url, init] = fetcher.mock.calls[0] ?? []
    expect(url).toBe('https://hub.example.test:8975/api/limits/budget:turn')
    expect(init?.method).toBe('POST')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer hub-token')
    expect(JSON.parse(String(init?.body))).toEqual({ story: 'acme/widgets#42' })
  })

  it('records nothing when no hub is configured, even when a bridge URL is passed', async () => {
    const fetcher = fakeFetch()
    const staleTarget: Parameters<typeof turnRecorderFor>[0] & { bridgeUrl: string } = { hub: null, bridgeUrl: 'http://127.0.0.1:8974', fetcher }
    const record = turnRecorderFor(staleTarget)
    expect(record).toBeUndefined()
    await record?.(REF)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('exits as it does for a thread with no recorder when no hub is configured', async () => {
    const out: string[] = []
    const io: GoalStopCapIo = {
      readStdin: () => JSON.stringify({ transcript_path: '/t.jsonl', stop_hook_active: false }),
      readTranscript: () => '',
      readIssue: () => ({ body: 'Story text.\n', comments: [] }),
      recordTurn: turnRecorderFor({ hub: null, fetcher: fakeFetch() }),
      out: (text) => out.push(text),
      err: () => undefined,
    }
    expect(await goalStopCapMain([], io)).toBe(0)
    expect(out.join('')).toBe('')
  })

  it('answers null when the hub is down, refuses, or answers another shape, and counts no turn elsewhere', async () => {
    for (const answer of [new TypeError('fetch failed'), Response.json({ message: 'no' }, { status: 403 }), Response.json({ nope: 1 })]) {
      const fetcher = fakeFetch(answer)
      expect(await turnRecorderFor({ hub: HUB, fetcher })?.(REF)).toBeNull()
      expect(fetcher).toHaveBeenCalledTimes(1)
    }
  })

  it('stops the goal thread through goalStopCapMain when the hub answers stop', async () => {
    const entries: TranscriptEntry[] = [
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '/goal ...' }] } },
      { type: 'attachment', attachment: { type: 'goal_status', met: false, condition: CONDITION } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Working.' }] } },
    ]
    const out: string[] = []
    const io: GoalStopCapIo = {
      readStdin: () => JSON.stringify({ transcript_path: '/t.jsonl', stop_hook_active: false }),
      readTranscript: () => entries.map((e) => JSON.stringify(e)).join('\n'),
      readIssue: () => ({ body: 'Story text.\n', comments: ['<!-- docketship:status {"status":"active"} -->\nStory status: active.'] }),
      recordTurn: turnRecorderFor({ hub: HUB, fetcher: fakeFetch() }),
      out: (text) => out.push(text),
      err: () => undefined,
    }
    expect(await goalStopCapMain([], io)).toBe(0)
    expect(JSON.parse(out.join(''))).toMatchObject({ continue: false })
  })
})
