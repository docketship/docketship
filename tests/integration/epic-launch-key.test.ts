// #315 review fix 2: a launch on an epic row is recorded and bound under the epic's own subject key (`epic:o/r#N`), so the epic row turns busy.
// `subjectKey` returned `story:o/r#N` for an epic, which no row has, so the epic never showed `starting`.
// docketship#2292: the launch's epic-row Starting state is tested at the hub's verbs (tests/integration/hub/row-parity.test.ts).
import { describe, expect, it } from 'vitest'
import { subjectKey, neighborKeys } from '../../src/templates/context-bundle.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'

const target = (over: Partial<ActionTarget>): ActionTarget => ({ id: 'o/r#1', project: '/p', rung: 'story', title: 't', status: 'ready', parentId: null, blockedBy: [], ...over })

describe('subjectKey and neighborKeys', () => {
  it('names an epic target by its epic key and a story target by its story key', () => {
    expect(subjectKey(target({ rung: 'epic' }))).toBe('epic:o/r#1')
    expect(subjectKey(target({ kind: 'story' }))).toBe('story:o/r#1')
  })

  it('names the parent epic of a story by its epic key', () => {
    expect(neighborKeys(target({ parentId: 'o/r#9' }))).toContain('epic:o/r#9')
  })
})

