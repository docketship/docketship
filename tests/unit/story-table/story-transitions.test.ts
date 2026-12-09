// The story's transitions are data: STORY_TRANSITIONS lists every move between two story states with the event and the actor that causes it.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { renderStoryTransitionsDiagram, STORY_STATES, STORY_TRANSITIONS } from '../../../packages/core/src/index.ts'

const committedPath = new URL('../../../packages/core/diagrams/story-transitions.mmd', import.meta.url)
const edgeOf = (t: (typeof STORY_TRANSITIONS)[number]): string => `  ${t.from} --> ${t.to}: [${t.actor}] ${t.event}`

describe('STORY_TRANSITIONS', () => {
  it('gives every state in STORY_STATES at least one incoming transition', () => {
    const withoutIncoming = STORY_STATES.filter((state) => !STORY_TRANSITIONS.some((t) => t.to === state))
    expect(withoutIncoming).toEqual([])
  })
})

describe('packages/core/diagrams/story-transitions.mmd', () => {
  it('equals renderStoryTransitionsDiagram() byte for byte (run `pnpm --filter @docketship/core gen:diagrams` to refresh)', () => {
    expect(readFileSync(committedPath, 'utf8')).toBe(renderStoryTransitionsDiagram())
  })

  it('draws one edge per transition, in table order, labelled `[<actor>] <event>`', () => {
    const lines = renderStoryTransitionsDiagram().trimEnd().split('\n')
    expect(lines[0]).toBe('stateDiagram-v2')
    expect(lines.slice(1)).toEqual(STORY_TRANSITIONS.map(edgeOf))
  })

  it('keeps one `:` per edge line (a Mermaid state-diagram label cannot hold a second colon) and no `:` in any event', () => {
    const edges = renderStoryTransitionsDiagram().trimEnd().split('\n').slice(1)
    expect(edges.filter((line) => line.split(':').length !== 2)).toEqual([])
    expect(STORY_TRANSITIONS.filter((t) => t.event.includes(':'))).toEqual([])
  })

  it('draws all 50 transitions in the committed file, each edge carrying its actor', () => {
    const edges = readFileSync(committedPath, 'utf8').trimEnd().split('\n').slice(1)
    expect(edges).toHaveLength(50)
    expect(STORY_TRANSITIONS).toHaveLength(50)
    for (const edge of edges) expect(edge).toMatch(/^ {2}\w+ --> \w+: \[(owner|person|thread|hub|event)\] .+$/)
    expect(edges).toEqual(STORY_TRANSITIONS.map(edgeOf))
  })
})
