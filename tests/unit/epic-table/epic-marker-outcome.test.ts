// docketship#2044: the blocked-marker rows copy the marker logic and the two WAITING ON regexes from src/core/facts.ts (blockedMarkerDisposition).
// Each case runs epicFacts (the source) and epicState (the table) on a minimal epic and checks both give the same disposition, and the state the case names.
import { describe, expect, it } from 'vitest'
import { epicState, epicStateName, type EpicStateName } from '../../../packages/core/src/index.ts'
import { epicFacts } from '../../../src/core/facts.js'
import type { IssueFacts } from '../../../src/core/model.js'
import { epicIssue, marker, NO_PROGRESS, now, policy, ref } from './helpers.ts'
import { NO_STORIES_HEADING } from '../../../src/core/model.js'

const blocked = (reason: string | null, refs: string[] = []) => marker({ status: 'blocked', rawStatus: 'blocked', reason, refs })
const CHILDREN = 'WAITING ON #children (thread t1)'
const open2 = ref(2, 'open')
const closed2 = ref(2, 'closed')
const noProblems = { problems: [] as string[] }

interface Case { name: string; over: Partial<IssueFacts>; state: EpicStateName }

const CASES: Case[] = [
  { name: 'a blocked marker with no refs and a reason holds', over: { marker: blocked('waiting') }, state: 'HeldMarker' },
  { name: 'a blocked marker with no refs and no reason holds', over: { marker: blocked(null) }, state: 'HeldMarker' },
  { name: 'a plain reason with an open ref blocks', over: { marker: blocked('waiting', ['o/r#2']), markerRefs: [open2] }, state: 'Blocked' },
  { name: 'a plain reason with a closed ref falls through to Ready', over: { marker: blocked('waiting', ['o/r#2']), markerRefs: [closed2] }, state: 'Ready' },
  { name: 'a plain reason lists each open ref once', over: { marker: blocked('waiting', ['o/r#2', 'o/r#2']), markerRefs: [open2, open2] }, state: 'Blocked' },
  { name: 'WAITING ON #2 (thread t1) with an open ref blocks', over: { marker: blocked('WAITING ON #2 (thread t1)', ['o/r#2']), markerRefs: [open2] }, state: 'Blocked' },
  { name: 'WAITING ON #2 (thread t1) with a closed ref falls through', over: { marker: blocked('WAITING ON #2 (thread t1)', ['o/r#2']), markerRefs: [closed2] }, state: 'Ready' },
  { name: 'WAITING ON o/r#2 (thread t1) with a closed ref falls through', over: { marker: blocked('WAITING ON o/r#2 (thread t1)', ['o/r#2']), markerRefs: [closed2] }, state: 'Ready' },
  { name: 'WAITING ON o/r#2 (thread t1) with an open ref blocks', over: { marker: blocked('WAITING ON o/r#2 (thread t1)', ['o/r#2']), markerRefs: [open2] }, state: 'Blocked' },
  { name: 'WAITING ON #2 without a thread suffix is a plain reason: a closed ref still falls through', over: { marker: blocked('WAITING ON #2 thread t1', ['o/r#2']), markerRefs: [closed2] }, state: 'Ready' },
  { name: 'a children wait with unread children holds', over: { marker: blocked(CHILDREN, ['o/r#2']), children: [open2] }, state: 'HeldMarker' },
  { name: 'a children wait with a children problem holds on the first problem', over: { marker: blocked(CHILDREN, ['o/r#2']), children: [open2], epicChildren: { problems: ['no ## Stories', 'second'] } }, state: 'HeldMarker' },
  { name: 'a children wait ignores a missing ## Stories heading and blocks on the open child (#4615)', over: { marker: blocked(CHILDREN, ['o/r#2']), children: [open2], epicChildren: { problems: [NO_STORIES_HEADING] } }, state: 'Blocked' },
  { name: 'a children wait with a missing ## Stories heading and a real problem holds on the real problem', over: { marker: blocked(CHILDREN, ['o/r#2']), children: [open2], epicChildren: { problems: [NO_STORIES_HEADING, 'unfiled story: write the docs'] } }, state: 'HeldMarker' },
  { name: 'a children wait with matching open children blocks', over: { marker: blocked(CHILDREN, ['o/r#2']), children: [open2], epicChildren: noProblems }, state: 'Blocked' },
  { name: 'a children wait names only the open children', over: { marker: blocked(CHILDREN, ['o/r#2', 'o/r#3']), children: [open2, ref(3, 'closed')], epicChildren: noProblems }, state: 'Blocked' },
  { name: 'a children wait with every child closed falls through to Verify', over: { marker: blocked(CHILDREN, ['o/r#9']), children: [closed2], epicChildren: noProblems }, state: 'Verify' },
  { name: 'a children wait with no children holds', over: { marker: blocked(CHILDREN, ['o/r#2']), children: [], epicChildren: noProblems }, state: 'HeldMarker' },
  { name: 'a children wait with a child missing from the refs holds', over: { marker: blocked(CHILDREN, ['o/r#3']), children: [open2], epicChildren: noProblems }, state: 'HeldMarker' },
  { name: 'a children wait with an extra ref holds', over: { marker: blocked(CHILDREN, ['o/r#2', 'o/r#3']), children: [open2], epicChildren: noProblems }, state: 'HeldMarker' },
  { name: 'a children wait matches refs case-insensitively', over: { marker: blocked(CHILDREN, ['O/R#2']), children: [open2], epicChildren: noProblems }, state: 'Blocked' },
  { name: 'a children wait ignores markerRefs and reads the children', over: { marker: blocked(CHILDREN, ['o/r#2']), markerRefs: [closed2], children: [open2], epicChildren: noProblems }, state: 'Blocked' },
  { name: 'an empty thread id is not a children wait: the plain path holds with no refs', over: { marker: blocked('WAITING ON #children (thread )') }, state: 'HeldMarker' },
  { name: 'a lower-case reason is not a children wait: the plain path holds with no refs', over: { marker: blocked('waiting on #children (thread t1)') }, state: 'HeldMarker' },
  { name: 'a #children reason with a closed marker ref falls through on the plain path', over: { marker: blocked('WAITING ON #children thread t1', ['o/r#2']), markerRefs: [closed2] }, state: 'Ready' },
  { name: 'a blocked marker that falls through still yields to an open blocked_by edge', over: { marker: blocked('waiting', ['o/r#2']), markerRefs: [closed2], blockedBy: [ref(5, 'open')] }, state: 'Blocked' },
  { name: 'an active marker is Ready', over: { marker: marker({ status: 'active', rawStatus: 'active' }) }, state: 'Ready' },
]

describe('blocked marker rows equal blockedMarkerDisposition', () => {
  for (const c of CASES) {
    it(c.name, () => {
      const issue = epicIssue(c.over)
      const code = epicFacts(issue, policy(), now, null).disposition
      const table = epicState({ issue, policy: policy(), progress: NO_PROGRESS }, now).disposition
      expect(table).toEqual(code)
      expect(epicStateName(table)).toBe(c.state)
    })
  }

  it('covers at least 15 cases and reaches HeldMarker, Blocked, Verify and Ready', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(15)
    expect(new Set(CASES.map((c) => c.state))).toEqual(new Set(['HeldMarker', 'Blocked', 'Verify', 'Ready']))
  })
})

