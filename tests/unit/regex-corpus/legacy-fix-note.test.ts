// REGEX-246: the corpus for src/core/legacy-fix-note.ts, which scripts/lint-regex-baseline.json allowlists. A Fix note of a known shape must match its reader, and a look-alike must match none.
import { describe, expect, it } from 'vitest'
import { ATTEMPTS_SPENT, BRIDGE_WAIT, BUDGET_PARK, DONE_WHEN_REWRITE, LAUNCH_FAULT, NO_PUSH, PR_LABEL, PROCESS_WAIT, SPENT, STACKED, STORY_WAIT } from '../../../src/core/legacy-fix-note.js'

describe('positive: notes each reader targets', () => {
  const MATCHES: ReadonlyArray<readonly [string, RegExp, string]> = [
    ['STORY_WAIT reads a held story', STORY_WAIT, 'story #652 held'],
    ['STORY_WAIT reads a story with a reason', STORY_WAIT, 'story #12 blocked: waits on #9'],
    ['NO_PUSH reads a Fix that settled with no push', NO_PUSH, 'Fix settled with no push'],
    ['SPENT reads the launch cap', SPENT, '3 Fix launches spent'],
    ['SPENT reads the conflict-only cap', SPENT, '3 conflict-only Fix launches in a row'],
    ['ATTEMPTS_SPENT reads the three attempts', ATTEMPTS_SPENT, 'Fix attempts: first; retry; escalated'],
    ['LAUNCH_FAULT reads a failed thread', LAUNCH_FAULT, 'Fix thread failed: boom'],
    ['STACKED reads a stacked PR', STACKED, 'stacked on an open PR'],
    ['PR_LABEL reads a blocking label', PR_LABEL, 'PR #9 needs-decision'],
    ['PROCESS_WAIT reads a person', PROCESS_WAIT, 'process checks wait on ana: hygiene, review'],
    ['DONE_WHEN_REWRITE reads an unrunnable Done-when', DONE_WHEN_REWRITE, "story #2261's Done-when has only unrunnable items: it needs the rewrite"],
    ['BRIDGE_WAIT reads a full bridge', BRIDGE_WAIT, 'bridge full 3 of 3'],
    ['BRIDGE_WAIT reads a spent hourly budget', BRIDGE_WAIT, 'autostart hourly budget spent'],
  ]
  for (const [title, pattern, text] of MATCHES) it(title, () => expect(pattern.test(text)).toBe(true))

  it('BUDGET_PARK takes the budget clause of a Parked comment', () => {
    expect(BUDGET_PARK.exec('docketship stopped spending on this story: its hour budget ran out (196.5 of 72 hours)')?.[1]).toBe('its hour budget ran out (196.5 of 72 hours)')
  })
})

describe('negative: look-alikes no reader accepts', () => {
  const MISSES: ReadonlyArray<readonly [string, RegExp, string]> = [
    ['STORY_WAIT leaves a shipped story', STORY_WAIT, 'story #652 shipped'],
    ['NO_PUSH leaves a Fix that pushed', NO_PUSH, 'Fix settled with a push'],
    ['SPENT leaves a launch count with no cap words', SPENT, '3 Fix launches'],
    ['ATTEMPTS_SPENT leaves the bare label', ATTEMPTS_SPENT, 'Fix attempts'],
    ['LAUNCH_FAULT leaves a running thread', LAUNCH_FAULT, 'Fix thread ran'],
    ['STACKED leaves a longer sentence', STACKED, 'stacked on an open PR and more'],
    ['PR_LABEL leaves a PR with no number sign', PR_LABEL, 'PR 9 needs-decision'],
    ['PROCESS_WAIT leaves a note with no checks', PROCESS_WAIT, 'process checks wait on ana'],
    ['DONE_WHEN_REWRITE leaves another Done-when note', DONE_WHEN_REWRITE, "story #2261's Done-when is fine"],
    ['BRIDGE_WAIT leaves an unknown wait', BRIDGE_WAIT, 'bridge sleeping'],
  ]
  for (const [title, pattern, text] of MISSES) it(title, () => expect(pattern.test(text)).toBe(false))

  it('BUDGET_PARK leaves a Parked comment that names no budget', () => {
    expect(BUDGET_PARK.exec('Parked: waiting on the owner')).toBeNull()
  })
})
