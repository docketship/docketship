import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPorts, ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import { parseArgs } from '../../src/cli.js'
import { evaluateGoalStop, fetchGoalState, goalIssueRef, goalStopCapMain, type FingerprintStore, trailingStopRejections, type GoalStopCapIo, type IssueText } from '../../src/hooks/goal-stop-cap.js'
import type { TranscriptEntry } from '../../src/hooks/stop-transcript.js'
import { tmpDir } from '../helpers/tmp.js'

const ISSUE_URL = 'https://github.com/acme/widgets/issues/42'
const CONDITION = `- \`cmd:\` an unsatisfiable check.\n\nThe GitHub issue is this story's record: ${ISSUE_URL}. Read it first.`

function human(text: string): TranscriptEntry {
  return { type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }
}
function goalStatus(): TranscriptEntry {
  return { type: 'attachment', attachment: { type: 'goal_status', met: false, condition: CONDITION } }
}
function stopFeedback(): TranscriptEntry {
  return { type: 'user', isMeta: true, message: { role: 'user', content: `Stop hook feedback:\n[${CONDITION}]: not met` } }
}
function assistantText(text: string): TranscriptEntry {
  return { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }
}
function assistantToolUse(name: string, input?: Record<string, unknown>): TranscriptEntry {
  return { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } }
}

// #897: the story status is the newest `docketship:status` comment; a legacy body marker still reads when the issue has no status comment.
function body(status: string): IssueText {
  return { body: 'Story text.\n', comments: ['a human comment', `<!-- docketship:status {"status":"${status}","reason":"waits on #41"} -->\nStory status: ${status}.`] }
}
function legacyBody(status: string): IssueText {
  return { body: `Story text.\n\n<!-- conductor: {"status":"${status}","reason":"waits on #41"} -->\n`, comments: [] }
}

/**
 * One session: a /goal prompt, a thread that parks its story and replies one line, and the
 * goal hook rejecting every stop. Each Stop event sees the transcript as it stands at that
 * stop; the harness appends a rejection and the thread's next one-line reply before the next.
 */
function runSession(status: string, stops: number) {
  const entries: TranscriptEntry[] = [human('/goal ...'), goalStatus(), assistantToolUse('Bash'), assistantText('Story #42 is parked: waits on #41.')]
  const fetched: string[] = []
  const decisions = []
  for (let i = 0; i < stops; i++) {
    const snapshot = entries.map((e) => JSON.stringify(e)).join('\n')
    decisions.push(
      evaluateGoalStop(
        { transcript_path: '/t.jsonl', stop_hook_active: i > 0 },
        () => snapshot,
        (ref) => {
          fetched.push(`${ref.owner}/${ref.repo}#${ref.number}`)
          return body(status)
        },
      ),
    )
    entries.push(stopFeedback(), goalStatus(), assistantText('Story #42 is still parked; nothing changed.'))
  }
  return { decisions, fetched }
}

describe('goal stop cap', () => {
  it('allows the third consecutive Stop while the story marker reads blocked', () => {
    const { decisions, fetched } = runSession('blocked', 3)
    expect(decisions[0]).toEqual({ stop: false })
    expect(decisions[1]).toEqual({ stop: false })
    expect(decisions[2]?.stop).toBe(true)
    const third = decisions[2]
    if (third?.stop) expect(third.reason).toContain('blocked')
    expect(fetched).toEqual(['acme/widgets#42'])
  })

  it.each(['needs-input', 'needs-review'])('allows the third consecutive Stop while the story marker reads %s', (status) => {
    expect(runSession(status, 3).decisions[2]?.stop).toBe(true)
  })

  it.each(['active', 'ready', 'deferred'])('never allows a stop through the cap while the story marker reads %s', (status) => {
    const { decisions } = runSession(status, 12)
    expect(decisions.every((d) => d.stop === false)).toBe(true)
  })

  it('reads a legacy body marker when the issue has no status comment, and the newest status comment outranks it', () => {
    const entries = [human('/goal'), goalStatus(), assistantText('a'), stopFeedback(), assistantText('b'), stopFeedback(), assistantText('c')]
    const raw = entries.map((e) => JSON.stringify(e)).join('\n')
    expect(evaluateGoalStop({ transcript_path: '/t' }, () => raw, () => legacyBody('blocked'))).toMatchObject({ stop: true })
    const moved = { body: legacyBody('blocked').body, comments: body('active').comments }
    expect(evaluateGoalStop({ transcript_path: '/t' }, () => raw, () => moved)).toEqual({ stop: false })
  })

  it('does not cap when the marker is missing or the fetch fails', () => {
    const entries = [human('/goal'), goalStatus(), assistantText('a'), stopFeedback(), assistantText('b'), stopFeedback(), assistantText('c')]
    const raw = entries.map((e) => JSON.stringify(e)).join('\n')
    expect(evaluateGoalStop({ transcript_path: '/t' }, () => raw, () => ({ body: 'no marker here', comments: [] }))).toEqual({ stop: false })
    expect(
      evaluateGoalStop({ transcript_path: '/t' }, () => raw, () => {
        throw new Error('network down')
      }),
    ).toEqual({ stop: false })
  })

  it('restarts the count after a tool call or a human prompt', () => {
    const afterTool = [human('/goal'), stopFeedback(), stopFeedback(), assistantToolUse('Bash'), stopFeedback()]
    expect(trailingStopRejections(afterTool)).toBe(1)
    const afterHuman = [human('/goal'), stopFeedback(), stopFeedback(), human('blocked by what?'), assistantText('x')]
    expect(trailingStopRejections(afterHuman)).toBe(0)
  })

  it('reads the story issue from the goal condition', () => {
    expect(goalIssueRef([human('/goal'), goalStatus()])).toEqual({ owner: 'acme', repo: 'widgets', number: 42 })
    expect(goalIssueRef([human('/goal'), assistantText('no goal')])).toBeNull()
    const twoUrls: TranscriptEntry = {
      type: 'attachment',
      attachment: { type: 'goal_status', condition: `- test: see https://github.com/acme/other/issues/7.\n\nThe GitHub issue is this story's record: ${ISSUE_URL}.` },
    }
    expect(goalIssueRef([human('/goal'), twoUrls])).toEqual({ owner: 'acme', repo: 'widgets', number: 42 })
    const twoUrlsNoRecord: TranscriptEntry = {
      type: 'attachment',
      attachment: { type: 'goal_status', condition: `Per https://github.com/acme/other/issues/7, finish ${ISSUE_URL}.` },
    }
    expect(goalIssueRef([human('/goal'), twoUrlsNoRecord])).toBeNull()
  })

  it('reads the story issue from an owner/repo#N shorthand in the goal condition', () => {
    // Live incident, docketship#969: the condition said "a comment on acme/widgets#42" and carried no URL, so the cap never read the story and 10 rejections ran.
    const shorthand: TranscriptEntry = {
      type: 'attachment',
      attachment: { type: 'goal_status', met: false, condition: 'Done when James posts a comment on acme/widgets#42 recording the result and the date.' },
    }
    expect(goalIssueRef([human('/goal'), shorthand])).toEqual({ owner: 'acme', repo: 'widgets', number: 42 })
    const twoShorthands: TranscriptEntry = {
      type: 'attachment',
      attachment: { type: 'goal_status', condition: 'See acme/other#7, then comment on acme/widgets#42.' },
    }
    expect(goalIssueRef([human('/goal'), twoShorthands])).toBeNull()
  })

  it('falls back to the record URL in the picker start prompt when the goal names no issue', () => {
    // Live incident, docketship#946: the condition named no issue, so 20 rejections ran on a parked story.
    const start = human(`Work story 42. The GitHub issue is this story's record: ${ISSUE_URL}. Read it first.`)
    const bare: TranscriptEntry = { type: 'attachment', attachment: { type: 'goal_status', condition: 'Done when the check passes.' } }
    expect(goalIssueRef([start, bare])).toEqual({ owner: 'acme', repo: 'widgets', number: 42 })
    expect(goalIssueRef([human('/goal'), bare])).toBeNull()
  })

  it('stops a parked story whose goal names the issue only as owner/repo#N', () => {
    const feedback: TranscriptEntry = { type: 'user', isMeta: true, message: { role: 'user', content: 'Stop hook feedback:\n[Comment on acme/widgets#42.]: not met' } }
    const entries = [human('/goal'), assistantText('a'), feedback, assistantText('b'), feedback, assistantText('c')]
    const decision = evaluateGoalStop({ transcript_path: '/t' }, () => entries.map((e) => JSON.stringify(e)).join('\n'), () => body('needs-input'))
    expect(decision.stop).toBe(true)
  })
})

describe('goal stop cap: armed wake', () => {
  const push = assistantToolUse('Bash', { command: 'git push origin HEAD' })
  const waiting = assistantText('PR is up.\n\nWAITING ON CHECKS: PR 12 (watch_pull_request armed)\n')
  function decide(entries: TranscriptEntry[], issueBody: IssueText = body('active')) {
    const raw = entries.map((e) => JSON.stringify(e)).join('\n')
    return evaluateGoalStop({ transcript_path: '/t' }, () => raw, () => issueBody)
  }

  it('allows the first rejection when a WAITING ON line follows a wake armed after the last push', () => {
    const entries = [human('/goal'), goalStatus(), push, assistantToolUse('mcp__t3-code__watch_pull_request'), waiting, stopFeedback()]
    expect(decide(entries).stop).toBe(true)
    const bg = [human('/goal'), goalStatus(), push, assistantToolUse('t3_background_wait'), assistantText('WAITING ON: suite'), stopFeedback()]
    expect(decide(bg).stop).toBe(true)
  })

  it('allows a wake in a transcript with no push', () => {
    const entries = [human('/goal'), goalStatus(), assistantToolUse('watch_pull_request'), waiting, stopFeedback()]
    expect(decide(entries).stop).toBe(true)
  })

  it('still refuses a WAITING ON ending with no armed wake', () => {
    expect(decide([human('/goal'), goalStatus(), push, waiting, stopFeedback()])).toEqual({ stop: false })
  })

  // docketship#4581: a quoted argument to a text search is text, so `rg "git push"` is no push and keeps the wake.
  it('keeps a wake armed before a text search that names git push in quotes', () => {
    for (const command of ['rg -c "git push" README.md', "git grep 'git push' -- src", 'FOO=1 grep -n "git push" README.md | head']) {
      const entries = [human('/goal'), goalStatus(), push, assistantToolUse('watch_pull_request'), assistantToolUse('Bash', { command }), waiting, stopFeedback()]
      expect(decide(entries).stop, command).toBe(true)
    }
  })

  it('still reads a real push after a wake as a push, however the command is shaped', () => {
    for (const command of ['git push', 'git push origin HEAD', 'rg -c "git push" README.md && git push', 'bash -c "git push origin HEAD"', 'rg --pre "git push" x README.md']) {
      const entries = [human('/goal'), goalStatus(), assistantToolUse('watch_pull_request'), assistantToolUse('Bash', { command }), waiting, stopFeedback()]
      expect(decide(entries), command).toEqual({ stop: false })
    }
  })

  it('still refuses when the wake was armed before the last push', () => {
    const entries = [human('/goal'), goalStatus(), assistantToolUse('watch_pull_request'), push, waiting, stopFeedback()]
    expect(decide(entries)).toEqual({ stop: false })
  })

  it('still refuses when the last assistant message does not end with a WAITING ON line', () => {
    const entries = [human('/goal'), goalStatus(), push, assistantToolUse('watch_pull_request'), assistantText('WAITING ON CHECKS: x\nbut also done'), stopFeedback()]
    expect(decide(entries)).toEqual({ stop: false })
  })

  it('does not apply before any rejection', () => {
    expect(decide([human('/goal'), goalStatus(), push, assistantToolUse('watch_pull_request'), waiting])).toEqual({ stop: false })
  })
})

// #1080: live incident, #1006. James accepted the PR's evidence, the story went back to active, and the goal (worded before the evidence)
// could no longer be met. The thread ended on the settle banner, then on `WAITING ON JAMES:`, and the cap never fired.
describe('goal stop cap: an ending only James can act on', () => {
  const settle = assistantText('Done.\n\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________\n')
  const waitingOnJames = assistantText('PR is up.\n\nWAITING ON JAMES: run /goal clear in this thread (Claude cannot clear a goal)')
  function decide(ending: TranscriptEntry, rejections: number, status = 'active') {
    const entries: TranscriptEntry[] = [human('/goal'), goalStatus(), assistantToolUse('Bash'), ending]
    for (let i = 0; i < rejections; i++) entries.push(stopFeedback(), goalStatus(), ending)
    const raw = entries.map((e) => JSON.stringify(e)).join('\n')
    return evaluateGoalStop({ transcript_path: '/t' }, () => raw, () => body(status))
  }

  it.each([
    ['the settle banner', settle],
    ['a WAITING ON JAMES line', waitingOnJames],
  ])('allows the third consecutive Stop of an active story that ends on %s', (_name, ending) => {
    expect(decide(ending, 1)).toEqual({ stop: false })
    const third = decide(ending, 2)
    expect(third.stop).toBe(true)
    if (third.stop) expect(third.reason).toContain('goal-stop-cap')
  })

  it('reads no issue for that ending, so a failed fetch does not keep the loop', () => {
    const entries: TranscriptEntry[] = [human('/goal'), goalStatus(), settle, stopFeedback(), settle, stopFeedback(), settle]
    const raw = entries.map((e) => JSON.stringify(e)).join('\n')
    const decision = evaluateGoalStop({ transcript_path: '/t' }, () => raw, () => {
      throw new Error('network down')
    })
    expect(decision.stop).toBe(true)
  })

  it('still refuses an active story whose ending is plain text or another WAITING ON kind', () => {
    expect(decide(assistantText('Still working on item 2.'), 6)).toEqual({ stop: false })
    expect(decide(assistantText('WAITING ON CHECKS: CI for #12 (watch_pull_request)'), 6)).toEqual({ stop: false })
    expect(decide(assistantText('YOU CAN SETTLE THIS ISSUE NOW.\n\nBut item 2 still fails.'), 6)).toEqual({ stop: false })
  })
})

describe('docketship hook goal-stop-cap (CLI boundary)', () => {
  it('routes `hook <name>` with the rest of argv', () => {
    expect(parseArgs(['hook', 'goal-stop-cap'])).toEqual({ command: 'hook', args: ['goal-stop-cap'] })
  })

  async function run(status: string, rejections: number, stdin?: string) {
    const entries = [human('/goal'), goalStatus(), assistantText('parked')]
    for (let i = 0; i < rejections; i++) entries.push(stopFeedback(), assistantText('still parked'))
    const raw = entries.map((e) => JSON.stringify(e)).join('\n')
    const out: string[] = []
    const err: string[] = []
    const io: GoalStopCapIo = {
      readStdin: () => stdin ?? JSON.stringify({ transcript_path: '/t.jsonl', stop_hook_active: rejections > 0 }),
      readTranscript: () => raw,
      readIssue: () => body(status),
      out: (text) => out.push(text),
      err: (text) => err.push(text),
    }
    const code = await goalStopCapMain([], io)
    return { code, out: out.join(''), err: err.join('') }
  }

  it('prints continue:false on the third Stop of a blocked story and nothing for an active one', async () => {
    expect(await run('blocked', 1)).toEqual({ code: 0, out: '', err: '' })
    const capped = await run('blocked', 2)
    expect(capped.code).toBe(0)
    expect(JSON.parse(capped.out)).toMatchObject({ continue: false })
    expect(JSON.parse(capped.out).stopReason).toContain('acme/widgets#42')
    expect(await run('active', 2)).toEqual({ code: 0, out: '', err: '' })
  })

  it('exits 0 with one stderr line on unparseable stdin and adds no cap', async () => {
    const r = await run('blocked', 2, 'not json')
    expect(r.code).toBe(0)
    expect(r.out).toBe('')
    expect(r.err).toContain('goal-stop-cap: no cap on error')
  })
})

// Live cost, October 2026: 3,946 goal rejections re-prompted threads whose checked state had not moved.
describe('goal stop cap: unchanged checked state', () => {
  function memoryStore(): FingerprintStore {
    const map = new Map<string, string>()
    return { readFingerprint: (key) => map.get(key), writeFingerprint: (key, value) => void map.set(key, value) }
  }
  /** Two Stops of one thread: the first with no rejection yet, the second after one goal rejection with no tool call between. */
  function twoStops(stateAtSecond: string, stateAtFirst = 'head=aaa checks=pending') {
    const store = memoryStore()
    const first = [human('/goal'), goalStatus(), assistantToolUse('Bash'), assistantText('Waiting on review.')]
    const second = [...first, stopFeedback(), goalStatus(), assistantText('Nothing changed.')]
    const input = { transcript_path: '/t', session_id: 's1' }
    const at = (entries: TranscriptEntry[], state: string) =>
      evaluateGoalStop(input, () => entries.map((e) => JSON.stringify(e)).join('\n'), () => body('active'), { readState: () => state, store })
    return { firstDecision: at(first, stateAtFirst), secondDecision: at(second, stateAtSecond) }
  }

  it('lets the second Stop through when the checked state matches the first', () => {
    const { firstDecision, secondDecision } = twoStops('head=aaa checks=pending')
    expect(firstDecision).toEqual({ stop: false })
    expect(secondDecision.stop).toBe(true)
    if (secondDecision.stop) expect(secondDecision.reason).toContain('unchanged')
  })

  it('re-prompts when the head sha changed between the Stops', () => {
    expect(twoStops('head=bbb checks=pending').secondDecision).toEqual({ stop: false })
  })

  it('re-prompts when a read of the state fails', () => {
    const entries = [human('/goal'), goalStatus(), assistantText('a'), stopFeedback(), assistantText('b')]
    const raw = entries.map((e) => JSON.stringify(e)).join('\n')
    const readState = (): string => {
      throw new Error('network down')
    }
    expect(evaluateGoalStop({ transcript_path: '/t', session_id: 's1' }, () => raw, () => body('active'), { readState, store: memoryStore() })).toEqual({ stop: false })
  })
})

// #1368, #1388: the filter in `fetchGoalState` runs here through the real `jq` against a GitHub-shaped GraphQL payload, one fake `gh` call.
describe('fetchGoalState jq filters', () => {
  const SHA = '1111111111111111111111111111111111111111'
  const check = (name: string, status: string, conclusion: string | null) => ({ __typename: 'CheckRun', name, status, conclusion })
  function payload(checks: Array<ReturnType<typeof check>> = [check('test', 'COMPLETED', 'SUCCESS'), check('lint', 'IN_PROGRESS', null)]) {
    const pr = (number: number, body: string | null, sha: string, contexts: unknown[]) => ({
      number,
      body,
      headRefOid: sha,
      commits: { nodes: [{ commit: { statusCheckRollup: contexts.length === 0 ? null : { contexts: { nodes: contexts } } } }] },
    })
    return {
      data: {
        repository: {
          issue: { state: 'OPEN', stateReason: null, body: 'Story text.', comments: { totalCount: 2, nodes: [{ databaseId: 7, updatedAt: '2026-10-31T10:00:00Z' }] } },
          pullRequests: {
            nodes: [
              pr(90, 'Closes #42', SHA, [...checks, { __typename: 'StatusContext', context: 'ci/legacy', state: 'SUCCESS' }]),
              pr(91, 'Refs #420', '2'.repeat(40), [check('test', 'COMPLETED', 'FAILURE')]),
              pr(92, null, '3'.repeat(40), []),
            ],
          },
        },
      },
    }
  }

  function withFakeGh<T>(response: () => unknown, run: (calls: string[][]) => T): T {
    const real = createPorts()
    const dir = tmpDir('goal-state-jq-')
    const calls: string[][] = []
    const base = { ...ports() }
    const previous = installPorts({
      ...base,
      github: {
        ...base.github,
        runSync: (args) => {
          calls.push([...args])
          if (args[1] !== 'graphql') throw new Error(`no recorded payload for ${args[1]}`)
          const filter = args[args.indexOf('--jq') + 1] as string
          const file = join(dir, `${calls.length}.json`)
          writeFileSync(file, JSON.stringify(response()))
          return real.env.runSync('jq', ['-r', filter, file])
        },
      },
    })
    try {
      return run(calls)
    } finally {
      installPorts(previous)
    }
  }
  const REF = { owner: 'acme', repo: 'widgets', number: 42 }

  it('lists only the open PR whose body names the issue, with its check conclusions', () => {
    const state = withFakeGh(() => payload(), () => fetchGoalState(REF))
    expect(state).toContain(`90 ${SHA} lint:IN_PROGRESS:null,test:COMPLETED:SUCCESS`)
    expect(state).not.toContain('91 ')
    expect(state).not.toContain('92 ')
  })

  it('returns the same state on two calls', () => {
    const [first, second] = withFakeGh(() => payload(), () => [fetchGoalState(REF), fetchGoalState(REF)])
    expect(first).toBe(second)
  })

  it('reads the state of a story with one open PR in one gh call', () => {
    const calls = withFakeGh(() => payload(), (seen) => {
      fetchGoalState(REF)
      return seen
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual(expect.arrayContaining(['api', 'graphql', 'owner=acme', 'repo=widgets', 'number=42']))
  })

  it('returns a state for a story with no open PR', () => {
    const empty = { data: { repository: { issue: payload().data.repository.issue, pullRequests: { nodes: [] } } } }
    const state = withFakeGh(() => empty, () => fetchGoalState(REF))
    expect(state).toContain('"OPEN"')
  })

  it('changes the state when a check conclusion changes', () => {
    const [passing, failing] = withFakeGh(() => payload(), () => [fetchGoalState(REF)]).concat(
      withFakeGh(() => payload([check('test', 'COMPLETED', 'FAILURE'), check('lint', 'IN_PROGRESS', null)]), () => [fetchGoalState(REF)]),
    )
    expect(failing).not.toBe(passing)
  })
})

// #1388: the Stop after a check result changed re-prompts; the Stop with the same checks lets the thread stop. Both read the state through `fetchGoalState`.
describe('goal stop cap: fingerprint from the fetched state', () => {
  const entries = [human('/goal'), goalStatus(), assistantText('a'), stopFeedback(), assistantText('b')]
  const raw = entries.map((e) => JSON.stringify(e)).join('\n')
  const response = (conclusion: string) => ({
    data: {
      repository: {
        issue: { state: 'OPEN', stateReason: null, body: 'Story text.', comments: { totalCount: 0, nodes: [] } },
        pullRequests: { nodes: [{ number: 90, body: 'Closes #42', headRefOid: 'a'.repeat(40), commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion }] } } } }] } }] },
      },
    },
  })

  function stopAfter(first: string, second: string) {
    const real = createPorts()
    const dir = tmpDir('goal-fp-')
    const map = new Map<string, string>()
    const store: FingerprintStore = { readFingerprint: (k) => map.get(k), writeFingerprint: (k, v) => void map.set(k, v) }
    let conclusion = first
    const base = { ...ports() }
    const previous = installPorts({
      ...base,
      github: {
        ...base.github,
        runSync: (args) => {
          const file = join(dir, 'p.json')
          writeFileSync(file, JSON.stringify(response(conclusion)))
          return real.env.runSync('jq', ['-r', args[args.indexOf('--jq') + 1] as string, file])
        },
      },
    })
    try {
      const at = () => evaluateGoalStop({ transcript_path: '/t', session_id: 's1' }, () => raw, () => body('active'), { readState: fetchGoalState, store })
      at()
      conclusion = second
      return at()
    } finally {
      installPorts(previous)
    }
  }

  it('re-prompts when a check conclusion changed between the Stops', () => {
    expect(stopAfter('SUCCESS', 'FAILURE')).toEqual({ stop: false })
  })

  it('lets the Stop through when the checks are the same', () => {
    expect(stopAfter('SUCCESS', 'SUCCESS').stop).toBe(true)
  })
})
