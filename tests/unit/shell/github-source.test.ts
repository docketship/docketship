import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setStepMachine, stepMachineName } from '../../../src/core/step-machine.js'
import { doneCheckDigest } from '../../../src/core/done-when-items.js'
import { epicFacts } from '../../../src/core/facts.js'
import { storyFacts } from '../../helpers/story-oracle.js'
import { DEFAULT_REPO_POLICY, type IssueFacts } from '../../../src/core/model.js'
import { createGithubSource, issueFactsFromGraph, prSnapshotsFromWorkGraph, DONE_WHEN_RUNNABLE_SINCE, RELATED_REQUIRED_SINCE } from '../../../packages/hub/src/github-read/github-source.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import type { WorkGraph } from '../../../src/producer/work-graph/schema.js'
import type { OpenPr, RepoWork } from '../../../src/producer/pr-graph/fetch.js'
import { adoptOrphanText, orphansOf, pickAdoptOrphans } from '../../../src/core/adopt-orphans.js'
import type { Row } from '../../../src/core/model.js'

const REPO = 'o/r'
const NOW = new Date('2026-10-09T12:00:00.000Z')
const DONE_WHEN = '## Done when\n- test: it works\n'

function issue(number: number, change: Partial<GraphIssue> = {}): GraphIssue {
  return {
    number,
    title: `Issue ${number}`,
    state: 'OPEN',
    stateReason: null,
    body: DONE_WHEN,
    url: `https://github.com/${REPO}/issues/${number}`,
    updatedAt: '2026-10-08T00:00:00Z',
    createdAt: '2026-10-01T00:00:00Z',
    labels: [],
    author: { login: 'o', isBot: false, association: 'OWNER' },
    parent: null,
    blockedBy: { total: 0, nodes: [] },
    comments: [],
    prs: [],
    ...change,
  }
}

describe('docketship#4768: the issue facts the done-check pick reads', () => {
  const body = '## Done when\n\n- `cmd:` `pnpm test`\n'

  it('carry the body edit and a digest of the done-check items on an open issue, and no digest on a closed one', () => {
    const bodyEdit = { at: '2026-11-28T20:10:00Z', editor: { login: 'docketship', isBot: true } }
    const [open, closed] = issueFactsFromGraph(graphOf(issue(1, { body, bodyEdit }), issue(2, { body, state: 'CLOSED' })), { now: NOW })
    expect(open).toMatchObject({ bodyEdit, doneCheckDigest: doneCheckDigest(body) })
    expect(closed).not.toHaveProperty('doneCheckDigest')
    expect(closed).not.toHaveProperty('bodyEdit')
  })
})

describe('docketship#167: the paths an open story cites, read once with the issue', () => {
  it('carry the repo paths of the test: and cmd: Done-when items on an open issue, and none on a closed one', () => {
    const body = '## Done when\n\n- `test:` `tests/unit/a.test.ts` covers `src/core/a.ts`\n- `cmd:` `node dist/cli.js health` exits 0\n'
    const [open, closed] = issueFactsFromGraph(graphOf(issue(1, { body }), issue(2, { body, state: 'CLOSED' })), { now: NOW })
    expect(open?.doneWhenPaths).toEqual(['tests/unit/a.test.ts', 'src/core/a.ts', 'dist/cli.js'])
    expect(closed).not.toHaveProperty('doneWhenPaths')
  })
})

const epic = (number: number, change: Partial<GraphIssue> = {}): GraphIssue => issue(number, { labels: ['epic'], ...change })
const under = (number: number, parent: number, change: Partial<GraphIssue> = {}): GraphIssue =>
  issue(number, { parent: { number: parent, state: 'OPEN', labels: ['epic'] }, ...change })
const marker = (json: Record<string, unknown>): string => `<!-- conductor: ${JSON.stringify(json)} -->\n${DONE_WHEN}`
const graphOf = (...issues: GraphIssue[]): Graph => ({ repo: REPO, defaultBranch: 'develop', issues })

function facts(graph: Graph, lint?: ReadonlyMap<number, readonly string[]>): Map<number, IssueFacts> {
  return new Map(issueFactsFromGraph(graph, { now: NOW, ...(lint ? { lint } : {}) }).map((f) => [f.number, f]))
}

describe('docketship#5063: the orphan pick over the graph\'s facts', () => {
  const pickOf = (graph: Graph, number: number) => {
    const issues = issueFactsFromGraph(graph, { now: NOW })
    const rows = issues.map((i) => ({ key: i.key, kind: 'story', repo: i.repo, state: { kind: 'idle' } }) as unknown as Row)
    return pickAdoptOrphans({ issues, rows, automation: [], queued: () => false, gated: () => true }).find((p) => p.key === `story:${REPO}#${number}`)
  }

  it('names a sub-issue\'s unlabelled parent from the parent\'s record, though the child\'s stored copy of its labels says `epic`', () => {
    const pick = pickOf(graphOf(issue(1), under(2, 1)), 2)!
    expect(pick.parent).toBe(`${REPO}#1`)
    expect(adoptOrphanText(pick)).toContain(`parent is ${REPO}#1, and that parent lacks the \`epic\` label`)
  })

  it('counts the sub-issue as in the epic once the parent is labelled, though the child\'s copy still lacks the label', () => {
    const graph = graphOf(epic(1), issue(2, { parent: { number: 1, state: 'OPEN', labels: [] } }))
    expect(orphansOf(issueFactsFromGraph(graph, { now: NOW }))).toEqual([])
  })
})

describe('issueFactsFromGraph', () => {
  const installedStepMachine = stepMachineName()
  beforeEach(() => void setStepMachine('Beta'))
  afterEach(() => void setStepMachine(installedStepMachine))

  it('reads epic children from sub-issues and names unlinked, missing and malformed stories', () => {
    const subIssues = { nodes: [{ number: 2, state: 'OPEN' as const, body: DONE_WHEN, title: 'First', labels: [] }], hasNextPage: false }
    const parent = epic(1, { body: '## Stories\n- #2: First\n- #3: Missing', subIssues } as Partial<GraphIssue>)
    const f = facts(graphOf(parent, issue(2))).get(1)!
    expect(f.children).toEqual([{ ref: 'o/r#2', state: 'open' }])
    expect(f.epicChildren?.problems).toEqual(['#3 is not linked as a sub-issue'])
    const broken = epic(1, { body: '## Stories\n- #2: First', subIssues: { ...subIssues, nodes: [{ ...subIssues.nodes[0]!, body: 'No heading' }] } } as Partial<GraphIssue>)
    expect(facts(graphOf(broken)).get(1)?.epicChildren?.problems).toEqual(['#2 has no ## Done when heading'])
  })

  it('fails closed on incomplete connections, unfiled table rows, and missing story headings', () => {
    const subIssues = { nodes: [{ number: 2, state: 'OPEN' as const, body: DONE_WHEN, title: 'First', labels: [] }], hasNextPage: true }
    const f = facts(graphOf(epic(1, { body: '## Stories\n| Story | Outcome |\n|---|---|\n| #2 | First |\n| Second | Needed |', subIssues }))).get(1)!
    expect(f.epicChildren?.problems).toEqual(['sub-issue list is incomplete', 'unfiled story: | Second | Needed |'])
    expect(facts(graphOf(epic(1, { subIssues }))).get(1)?.epicChildren?.problems).toContain('no ## Stories heading')
  })

  it('uses an updated linked child', () => {
    const parent = epic(1, { author: { login: 'o', isBot: false, association: 'OWNER' }, body: '## Stories\n- #2: First', subIssues: { nodes: [{ number: 2, state: 'OPEN', body: DONE_WHEN, title: 'First', labels: [], updatedAt: '2026-10-08T00:00:00Z' }], hasNextPage: false } })
    const graph = graphOf(parent, under(2, 1, { state: 'CLOSED', updatedAt: '2026-10-09T00:00:00Z' }))
    const f = facts(graph).get(1)!
    expect(f.children).toEqual([{ ref: 'o/r#2', state: 'closed' }])
    expect(f.epicChildren?.problems).toEqual([])
  })
  it('keeps a missing close-wait ref unknown rather than treating it as closed', () => {
    const body = marker({ status: 'blocked', reason: 'WAITING ON #99 (thread t)', refs: ['o/r#99'], confirmedAt: NOW.toISOString() })
    const g: Graph = { ...graphOf(epic(1), under(2, 1, { body })), markerRefs: { 'o/r#99': null } }
    const f = facts(g).get(2)!
    expect(f.markerRefs).toEqual([{ ref: 'o/r#99', state: 'unknown' }])
    expect(storyFacts(f, DEFAULT_REPO_POLICY, NOW).disposition).toMatchObject({ kind: 'blocked' })
  })

  it.each(['o/r#7', 'x/y#7'])('ignores an after: %s line: no refs, no blocked disposition (#954)', (ref) => {
    const body = `after: ${ref}\n${DONE_WHEN}`
    for (const state of ['OPEN', 'CLOSED'] as const) {
      const g: Graph = { ...graphOf(epic(1), under(2, 1, { body })), markerRefs: { [ref]: state } }
      const f = facts(g).get(2)!
      expect('after' in f).toBe(false)
      expect(f.blockedBy).toEqual([])
      expect(storyFacts(f, DEFAULT_REPO_POLICY, NOW).disposition).toMatchObject({ kind: 'ready' })
    }
  })
  it('carries the status comment stamp from the held graph into the facts (#3494)', () => {
    const markerBy = { login: 'james', at: '2026-11-13T03:00:00Z' }
    const read = issueFactsFromGraph(graphOf(issue(1, { markerBy })), { now: NOW })[0]!
    expect(read.markerBy).toEqual(markerBy)
    expect(read.markerBy).not.toBe(markerBy)
    expect(issueFactsFromGraph(graphOf(issue(2)), { now: NOW })[0]).not.toHaveProperty('markerBy')
  })
  it('includes comment actors in the immutable facts from the held graph', () => {
    const actors = [{ login: 'Alice', createdAt: '2026-10-09T12:00:00Z', isBot: false }]
    const graph = graphOf(issue(1, { recentComments: actors }))
    const read = issueFactsFromGraph(graph, { now: NOW })[0]!
    expect(read.recentComments).toEqual(actors)
    expect(read.recentComments).not.toBe(actors)
  })

  it('carries the issue author into the facts (#3025)', () => {
    const author = { login: 'docketship[bot]', isBot: true, association: 'NONE' }
    expect(issueFactsFromGraph(graphOf(epic(1, { author })), { now: NOW })[0]?.author).toEqual(author)
  })
  it('maps the plain fields of an open story and its epic', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { labels: ['approved'], title: 'Do it', stateReason: null })))
    const story = f.get(2)!

    expect(story).toMatchObject({
      key: 'story:o/r#2',
      repo: REPO,
      number: 2,
      kind: 'story',
      title: 'Do it',
      url: 'https://github.com/o/r/issues/2',
      state: 'open',
      stateReason: null,
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-08T00:00:00Z',
      closedAt: null,
      labels: ['approved'],
      marker: null,
      blockedBy: [],
      markerRefs: [],
      hasDoneWhen: true,
      lint: [],
      parked: [],
      questions: [],
      reviewItems: [],
      children: [],
      epic: 'epic:o/r#1',
      dataFindings: [],
      closingPrs: [],
    })
    expect(f.get(1)).toMatchObject({ key: 'epic:o/r#1', kind: 'epic', epic: null })
  })

  it('reads a closed issue with its state reason and closedAt', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: '2026-10-05T00:00:00Z' }))).get(2)!

    expect(f).toMatchObject({ state: 'closed', stateReason: 'NOT_PLANNED', closedAt: '2026-10-05T00:00:00Z' })
  })

  it('lists the children of an epic from their parent links', () => {
    const f = facts(graphOf(epic(1), under(2, 1), under(3, 1, { state: 'CLOSED' }), issue(4)))

    expect(f.get(1)?.children).toEqual([
      { ref: 'o/r#2', state: 'open' },
      { ref: 'o/r#3', state: 'closed' },
    ])
    expect(f.get(4)?.children).toEqual([])
  })

  it('leaves a standing-labelled issue out of its epic children, so an open digest issue does not hold the epic from verify', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { state: 'CLOSED' }), under(3, 1, { labels: ['standing'] })))

    expect(f.get(1)?.children).toEqual([{ ref: 'o/r#2', state: 'closed' }])
    expect(epicFacts(f.get(1)!, DEFAULT_REPO_POLICY, NOW, null).disposition).toMatchObject({ kind: 'needs-owner', need: 'verify' })
  })

  it('parses a blocked marker and the issues its refs name, with their states', () => {
    const g = graphOf(epic(1), under(2, 1, { body: marker({ status: 'blocked', reason: 'waiting on #5 and #6', refs: ['o/r#5', 'o/r#6'] }) }), under(5, 1), under(6, 1, { state: 'CLOSED' }))
    const f = facts(g).get(2)!

    expect(f.marker).toEqual({ status: 'blocked', rawStatus: 'blocked', reason: 'waiting on #5 and #6', until: null, confirmedAt: null, refs: ['o/r#5', 'o/r#6'] })
    expect(f.markerRefs).toEqual([
      { ref: 'o/r#5', state: 'open' },
      { ref: 'o/r#6', state: 'closed' },
    ])
  })

  it('reads a marker ref outside the graph from graph.markerRefs, and unread when it was not looked up (#4487)', () => {
    const g: Graph = {
      ...graphOf(epic(1), under(2, 1, { body: marker({ status: 'blocked', reason: 'needs x/y#3, x/y#4 and #99', refs: ['x/y#3', 'x/y#4', 'o/r#99'] }) })),
      markerRefs: { 'x/y#3': 'CLOSED', 'x/y#4': 'OPEN' },
    }

    expect(facts(g).get(2)?.markerRefs).toEqual([
      { ref: 'x/y#3', state: 'closed' },
      { ref: 'x/y#4', state: 'open' },
      { ref: 'o/r#99', state: 'unread' },
    ])
  })

  it('treats an explicit marker ref that GitHub could not find as closed, as classify does', () => {
    const g: Graph = { ...graphOf(epic(1), under(2, 1, { body: marker({ status: 'blocked', reason: 'x/y#3', refs: ['x/y#3'] }) })), markerRefs: { 'x/y#3': null } }

    expect(facts(g).get(2)?.markerRefs).toEqual([{ ref: 'x/y#3', state: 'closed' }])
  })

  it('(#686) gives a blocked marker with no refs an empty markerRefs list even when its reason names an open issue', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { body: marker({ status: 'blocked', reason: 'the #5 relay fixed (secret re-set)' }) }), under(5, 1))).get(2)!

    expect(f.marker?.reason).toBe('the #5 relay fixed (secret re-set)')
    expect(f.markerRefs).toEqual([])
  })

  it('gives a blocked marker with no refs an empty markerRefs list', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { body: marker({ status: 'blocked', reason: 'waiting on legal' }) }))).get(2)!

    expect(f.marker?.status).toBe('blocked')
    expect(f.markerRefs).toEqual([])
  })

  it('keeps markerRefs empty when the marker is not blocked', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { body: marker({ status: 'needs-input', reason: 'see #5' }) }), under(5, 1))).get(2)!

    expect(f.markerRefs).toEqual([])
  })

  it('parses a deferred marker with its until day and a confirmedAt', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { body: marker({ status: 'deferred', until: '2026-11-01', reason: 'later', confirmedAt: '2026-10-02T10:00:00Z' }) }))).get(2)!

    expect(f.marker).toEqual({ status: 'deferred', rawStatus: 'deferred', reason: 'later', until: '2026-11-01', confirmedAt: '2026-10-02T10:00:00Z' })
  })

  it('keeps the as-written status of a needs-review marker in rawStatus', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { body: marker({ status: 'needs-review', reason: 'look' }) }))).get(2)!

    expect(f.marker).toMatchObject({ status: 'needs-input', rawStatus: 'needs-review' })
  })

  it('reads an invalid marker as no marker', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { body: `<!-- conductor: {not json} -->\n${DONE_WHEN}` }))).get(2)!

    expect(f.marker).toBeNull()
  })

  it('collects ## Parked bullets and a parked comment into parked', () => {
    const f = facts(
      graphOf(epic(1), under(2, 1, { body: `${DONE_WHEN}\n## Parked\n- which database?\n- which region?\n` }), under(3, 1, { comments: ['**Parked:** may I delete the table?'] })),
    )

    expect(f.get(2)?.parked).toEqual(['which database?', 'which region?'])
    expect(f.get(3)?.parked).toEqual(['may I delete the table?'])
  })

  // docketship#308: the owner's answer in the body reaches the row as `parkedAnswered`, so a thread's stale WAITING ON OWNER line does not outrank it.
  it('sets parkedAnswered when every ## Parked bullet carries an Answer child, and not while one is open or when the section answers nothing', () => {
    const parked = (section: string, change: Partial<GraphIssue> = {}) => under(2, 1, { body: `${DONE_WHEN}\n## Parked\n${section}`, ...change })
    const f = facts(
      graphOf(
        epic(1),
        parked('- which database?\n  - Answer: postgres\n'),
        under(3, 1, { body: `${DONE_WHEN}\n## Parked\n- which database?\n  - Answer: postgres\n- which region?\n` }),
        under(4, 1, { body: `${DONE_WHEN}\n## Parked\n- None\n` }),
        under(5, 1, { body: `${DONE_WHEN}\n## Parked\n- which database?\n  - Answer: postgres\n`, comments: ['**Parked:** may I delete the table?'] }),
        under(6, 1, { state: 'CLOSED', body: `${DONE_WHEN}\n## Parked\n- which database?\n  - Answer: postgres\n` }),
      ),
    )
    expect(f.get(2)?.parkedAnswered).toBe(true)
    expect(f.get(3)).not.toHaveProperty('parkedAnswered')
    expect(f.get(4)).not.toHaveProperty('parkedAnswered')
    expect(f.get(5)).not.toHaveProperty('parkedAnswered')
    expect(f.get(6)).not.toHaveProperty('parkedAnswered')
  })

  // docketship#2744: a brief's question is answered when the story body holds it under `## Answered`; core reads no markdown, so the facts carry each entry of that section as text.
  it('collects the top-level entries of ## Answered, each with its nested answer, into answered', () => {
    const body = `${DONE_WHEN}\n## Parked\n- still open?\n\n## Answered\n- Which backoff?\n  - Answer: 2 s\n- Cache on disk?\n  - Answer: no\n\n## Related\n- #2: agrees\n`
    const f = facts(graphOf(epic(1), under(2, 1, { body }), under(3, 1)))
    expect(f.get(2)?.answered).toEqual(['Which backoff? Answer: 2 s', 'Cache on disk? Answer: no'])
    expect(f.get(3)?.answered).toBeUndefined()
  })

  it('(#952) reproPosted is true once a comment opens with **Repro:**, and false for a defect with no such comment', () => {
    const f = facts(
      graphOf(
        epic(1),
        under(2, 1, { labels: ['defect'], comments: ['**Repro:** `tests/unit/x.test.ts` fails with `expected 1, got 2`'] }),
        under(3, 1, { labels: ['defect'], comments: ['I see this too', 'a note mentioning **Repro:** mid-line'] }),
        under(4, 1, { labels: ['defect'] }),
      ),
    )
    expect(f.get(2)?.reproPosted).toBe(true)
    expect(f.get(3)?.reproPosted).toBe(false)
    expect(f.get(4)?.reproPosted).toBe(false)
  })

  it('does not report a Parked section with no bullets, nor parked entries on a closed issue', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { body: `${DONE_WHEN}\n## Parked\nNone.\n` }), under(3, 1, { state: 'CLOSED', body: `${DONE_WHEN}\n## Parked\n- old question\n` })))

    expect(f.get(2)?.parked).toEqual([])
    expect(f.get(3)?.parked).toEqual([])
  })

  it('collects ## Questions for James bullets and needs: lines into questions, without repeating parked entries', () => {
    const body = `${DONE_WHEN}\n## Questions for James\n- ship it Friday?\n\nneeds: a design call\n\n## Parked\n- parked one\n`
    const f = facts(graphOf(epic(1), under(2, 1, { body }))).get(2)!

    expect(f.questions).toEqual(['ship it Friday?', 'a design call'])
    expect(f.parked).toEqual(['parked one'])
  })

  it('(#3189) reads the newest brief comment on the issue into brief, and none when no comment is a brief', () => {
    const block = '## For James\n\n- What: Needs the secret.\n- Why James: secret.\n- Evidence: none.\n- Recommendation: Add it.\n- Options: Reply when done.'
    const withBrief = facts(graphOf(issue(1, { body: DONE_WHEN, comments: ['chatter', `<!-- docketship:brief {} -->\n${block}`] }))).get(1)!
    expect(withBrief.brief).toEqual({ head: null, parts: { what: 'Needs the secret.', why: 'secret.', evidence: 'none.', recommendation: 'Add it.', options: 'Reply when done.' } })
    expect(facts(graphOf(issue(2, { body: DONE_WHEN, comments: ['chatter'] }))).get(2)).not.toHaveProperty('brief')
  })

  it('stamps the brief with the time the graph read for its comment, and leaves it unstamped without one', () => {
    const block = '## For James\n\n- What: Needs the secret.\n- Why James: secret.\n- Evidence: none.\n- Recommendation: Add it.\n- Options: Reply when done.'
    const comments = [`<!-- docketship:brief {} -->\n${block}`]
    expect(facts(graphOf(issue(1, { body: DONE_WHEN, comments, briefAt: '2026-11-14T10:00:00Z' }))).get(1)?.brief?.at).toBe('2026-11-14T10:00:00Z')
    expect(facts(graphOf(issue(2, { body: DONE_WHEN, comments }))).get(2)?.brief).not.toHaveProperty('at')
  })

  it('(#3257) reads the newest valid run comment into run, with the state of the PR it waits on', () => {
    const step = (pr: number) => `<!-- docketship:run ${JSON.stringify({ when: { kind: 'after-merge', pr, base: 'develop' }, where: { repo: REPO }, command: 'pulumi up', changes: 'a stack' })} -->`
    const prs = [{ number: 9, state: 'MERGED' as const, baseRefName: 'develop', body: '' }, { number: 10, state: 'OPEN' as const, baseRefName: 'develop', body: '' }, { number: 11, state: 'CLOSED' as const, baseRefName: 'develop', body: '' }, { number: 12, state: 'MERGED' as const, baseRefName: 'feature', body: '' }]
    const f = facts(graphOf(
      issue(1, { comments: ['chatter', step(9)], prs }), issue(2, { comments: [step(10)], prs }), issue(3, { comments: [step(11)], prs }),
      issue(4, { comments: [step(12)], prs }), issue(5, { comments: [step(77)], prs }), issue(6, { comments: ['<!-- docketship:run {oops -->'], prs }), issue(7, { comments: ['chatter'] }),
    ))
    expect(f.get(1)?.run).toMatchObject({ prState: 'merged', step: { command: 'pulumi up', where: { machine: 'Beta', ref: 'develop' } } })
    expect(f.get(2)?.run?.prState).toBe('open')
    expect(f.get(3)?.run?.prState).toBe('closed')
    expect(f.get(4)?.run?.prState).toBeNull()
    expect(f.get(5)?.run?.prState).toBeNull()
    expect(f.get(6)).not.toHaveProperty('run')
    expect(f.get(7)).not.toHaveProperty('run')
  })

  it('(#3274) reads the state of a named PR the story does not close from graph.runPrs, merged only into the step base', () => {
    const step = (pr: number, base = 'develop') => `<!-- docketship:run ${JSON.stringify({ when: { kind: 'after-merge', pr, base }, where: { repo: REPO }, command: 'pulumi up', changes: 'a stack' })} -->`
    const runPrs = {
      'o/r#77': { state: 'MERGED' as const, baseRefName: 'develop' },
      'o/r#78': { state: 'OPEN' as const, baseRefName: 'develop' },
      'o/r#79': { state: 'CLOSED' as const, baseRefName: 'develop' },
      'o/r#80': { state: 'MERGED' as const, baseRefName: 'feature' },
      'o/r#81': null,
    }
    const f = facts({ ...graphOf(issue(1, { comments: [step(77)] }), issue(2, { comments: [step(78)] }), issue(3, { comments: [step(79)] }), issue(4, { comments: [step(80)] }), issue(5, { comments: [step(81)] }), issue(6, { comments: [step(77, 'release')] }), issue(7, { comments: [step(99)] })), runPrs })
    expect(f.get(1)?.run?.prState).toBe('merged')
    expect(f.get(2)?.run?.prState).toBe('open')
    expect(f.get(3)?.run?.prState).toBe('closed')
    expect(f.get(4)?.run?.prState).toBeNull()
    expect(f.get(5)?.run?.prState).toBeNull()
    expect(f.get(6)?.run?.prState).toBeNull()
    expect(f.get(7)?.run?.prState).toBeNull()
  })

  it('(#3274) a closing PR the issue lists outranks graph.runPrs', () => {
    const step = `<!-- docketship:run ${JSON.stringify({ when: { kind: 'after-merge', pr: 9, base: 'develop' }, where: { repo: REPO }, command: 'x', changes: 'y' })} -->`
    const prs = [{ number: 9, state: 'MERGED' as const, baseRefName: 'develop', body: '' }]
    const f = facts({ ...graphOf(issue(1, { comments: [step], prs })), runPrs: { 'o/r#9': { state: 'OPEN', baseRefName: 'develop' } } })
    expect(f.get(1)?.run?.prState).toBe('merged')
  })

  it('(#3244) reads the questions comment inside the brief comment into brief.questions', () => {
    const block = '## For James\n\n- What: Needs the secret.\n- Why James: secret.\n- Evidence: none.\n- Recommendation: Add it.\n- Options: Reply when done.'
    const questions = [{ question: 'Is the secret added?', header: 'Secret', multiSelect: false, options: [{ label: 'Add it (Recommended)', description: 'James adds it.' }, { label: 'Skip', description: 'The story waits.' }] }]
    const withBrief = facts(graphOf(issue(1, { body: DONE_WHEN, comments: [`<!-- docketship:brief {} -->\n${block}\n<!-- docketship:questions ${JSON.stringify(questions)} -->`] }))).get(1)!
    expect(withBrief.brief?.questions).toEqual(questions)
    expect(withBrief.brief?.parts.options).toBe('Reply when done.')
  })

  it('(#1075) reads a typed docketship_report block on the issue into report', () => {
    const body = `${DONE_WHEN}\n\`\`\`docketship_report\n{"state":"waiting","waitsOn":"kiya-rah","ref":"#156","text":"your move"}\n\`\`\`\n`
    const f = facts(graphOf(issue(1, { body }))).get(1)!
    expect(f.report).toEqual({ state: 'waiting', waitsOn: 'kiya-rah', ref: '#156', text: 'your move' })
  })

  it('(#1075) reads an inline docketship_report line and keeps the newest report', () => {
    const body = `${DONE_WHEN}\ndocketship_report: {"state":"waiting","waitsOn":"ana-dev"}\ndocketship_report: {"state":"settled"}\n`
    const f = facts(graphOf(issue(1, { body }))).get(1)!
    expect(f.report).toEqual({ state: 'settled', waitsOn: null, ref: null, text: null })
  })

  it('(#1075) ignores a malformed docketship_report and reads no report when none is present', () => {
    expect(facts(graphOf(issue(1, { body: `${DONE_WHEN}\ndocketship_report: {not json}` }))).get(1)?.report).toBeNull()
    expect(facts(graphOf(issue(1, { body: `${DONE_WHEN}\n\`\`\`docketship_report\n{"state":"nonsense"}\n\`\`\`` }))).get(1)?.report).toBeNull()
    expect(facts(graphOf(issue(1))).get(1)?.report).toBeNull()
  })

  it('reads no fact from an after: line: open, unresolved and closed targets are all ignored (#954)', () => {
    const body = `${DONE_WHEN}\nafter: #5, #6, #77, x/y#8\n`
    const g = graphOf(epic(1), under(2, 1, { body }), under(5, 1), under(6, 1, { state: 'CLOSED' }))
    const f = facts(g).get(2)!

    expect('after' in f).toBe(false)
    expect(f.blockedBy).toEqual([])
  })

  it('maps blocked_by edges to blockedBy with their repo and state (#954)', () => {
    const g = graphOf(
      epic(1),
      under(2, 1, {
        blockedBy: {
          total: 2,
          nodes: [
            { number: 5, state: 'OPEN', repository: { nameWithOwner: 'O/R' } },
            { number: 9, state: 'CLOSED', stateReason: 'COMPLETED', repository: { nameWithOwner: 'x/y' } },
          ],
        },
      }),
      under(5, 1),
    )
    const f = facts(g).get(2)!

    expect(f.blockedBy).toEqual([
      { ref: 'o/r#5', state: 'open' },
      { ref: 'x/y#9', state: 'closed' },
    ])
  })

  it('lists the open PRs that close an issue as closingPrs', () => {
    const prs = [
      { number: 20, state: 'OPEN' as const, baseRefName: 'develop', body: '' },
      { number: 21, state: 'CLOSED' as const, baseRefName: 'develop', body: '' },
    ]
    const f = facts(graphOf(epic(1), under(2, 1, { prs }))).get(2)!

    expect(f.closingPrs).toEqual([{ repo: REPO, number: 20, url: 'https://github.com/o/r/pull/20' }])
  })

  it('sets hasDoneWhen false when the body has no Done when heading, and true for any heading depth', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { body: 'just words' }), under(3, 1, { body: '### Done when\n- x' })))

    expect(f.get(2)?.hasDoneWhen).toBe(false)
    expect(f.get(3)?.hasDoneWhen).toBe(true)
  })

  it('reads askFacts from a #1924-style body whose Done-when lines are all the owner\'s, and leaves an epic without them', () => {
    const body = 'Record the result of the manual Needs-page walk.\n\n## Done when\n- `James:` the walk is recorded on the issue\n- `James:` the result is accepted\n'
    const f = facts(graphOf(epic(1, { body }), under(2, 1, { body })))
    expect(f.get(2)?.askFacts).toEqual({
      outcome: 'Record the result of the manual Needs-page walk.',
      doneWhen: [{ tag: 'James', text: 'the walk is recorded on the issue', kind: 'owner' }, { tag: 'James', text: 'the result is accepted', kind: 'owner' }],
    })
    expect(f.get(1)?.askFacts).toBeUndefined()
  })

  it('#3696: a line-leading Done when: and a ## Done-when heading each read hasDoneWhen true', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { body: 'Why.\n\nDone when:\n- test: it works\n' }), under(3, 1, { body: '## Done-when\n- test: it works' }), under(4, 1, { body: 'Done when: `pnpm test` prints 0 failed' })))

    expect(f.get(2)?.hasDoneWhen).toBe(true)
    expect(f.get(3)?.hasDoneWhen).toBe(true)
    expect(f.get(4)?.hasDoneWhen).toBe(true)
  })

  it('story #718: a bold **Done when** line reads hasDoneWhen false and puts a lint naming that line first', () => {
    const body = 'Why: the page is slow.\n\n**Done when**\n- test: it is fast\n'
    const f = facts(graphOf(epic(1), under(2, 1, { body }), under(3, 1, { body: '**Done when:** it is fast' })), new Map([[2, ['story missing Done when:']]]))

    expect(f.get(2)?.hasDoneWhen).toBe(false)
    expect(f.get(2)?.lint).toEqual(['Done when is a bold line ("**Done when**" on line 3), not a "## Done when" heading', 'story missing Done when:'])
    expect(f.get(3)?.lint[0]).toContain('"**Done when:**" on line 1')
  })

  it('story #1207: the lint names a missing ## Related on a story created on or after RELATED_REQUIRED_SINCE, and stays quiet before it', () => {
    expect(RELATED_REQUIRED_SINCE).toBe('2026-10-30T00:00:00Z')
    const f = facts(graphOf(
      epic(1),
      under(2, 1, { createdAt: '2026-10-30T00:00:00Z' }),
      under(3, 1, { createdAt: '2026-10-29T23:59:59Z' }),
      under(4, 1, { createdAt: '2026-11-02T00:00:00Z', body: `${DONE_WHEN}\n## Related\n- none found: x\n` }),
      under(5, 1, { createdAt: '2026-11-02T00:00:00Z', state: 'CLOSED' }),
      epic(6, { createdAt: '2026-11-02T00:00:00Z' }),
      { ...under(7, 1, { updatedAt: '2026-11-02T00:00:00Z' }), createdAt: undefined },
    ))
    expect(f.get(2)?.lint).toEqual(['story missing a "## Related" section: run story related and list each candidate as agrees or conflicts'])
    expect(f.get(3)?.lint).toEqual([])
    expect(f.get(4)?.lint).toEqual([])
    expect(f.get(5)?.lint).toEqual([])
    expect(f.get(6)?.lint).toEqual([])
    // An old story edited after the cutoff, read without createdAt, stays out of Draft.
    expect(f.get(7)?.lint).toEqual([])
  })

  it('story #3878: an unrunnable cmd item lints a story created on or after DONE_WHEN_RUNNABLE_SINCE, and not an older one', () => {
    expect(DONE_WHEN_RUNNABLE_SINCE).toBe('2026-11-19T00:00:00Z')
    const bad = '## Done when\n- `cmd:` `gh pr create --title x`\n\n## Related\n- none found: x\n'
    const f = facts(graphOf(
      epic(1),
      under(2, 1, { createdAt: '2026-11-19T00:00:00Z', body: bad }),
      under(3, 1, { createdAt: '2026-11-18T23:59:59Z', body: bad }),
    ))
    expect(f.get(2)?.lint).toEqual(['Done-when cmd item 1 writes to GitHub or the tracker (gh pr create); done-check cannot run it'])
    expect(f.get(3)?.lint).toEqual([])
  })

  it('story #718: a story whose Done when is a bold line reads define, and the row detail is the lint naming the bold line', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { body: '**Done when**\n- test: x\n' })))
    const result = storyFacts(f.get(2)!, DEFAULT_REPO_POLICY, NOW)

    expect(result.disposition).toEqual({
      kind: 'needs-owner',
      need: 'define',
      detail: 'Done when is a bold line ("**Done when**" on line 1), not a "## Done when" heading',
    })
  })

  it('story #718: a ## Done when heading, or no Done when at all, adds no bold-line lint', () => {
    const f = facts(graphOf(epic(1), under(2, 1, { body: '## Done when\n- test: x\n\nA sentence with **Done when** in the middle.' }), under(3, 1, { body: 'just words' })))

    expect(f.get(2)?.lint).toEqual([])
    expect(f.get(3)?.lint).toEqual([])
  })

  it('passes lint lines through by issue number', () => {
    const f = facts(graphOf(epic(1), under(2, 1)), new Map([[2, ['story has no Won\'t']]]))

    expect(f.get(2)?.lint).toEqual(["story has no Won't"])
    expect(f.get(1)?.lint).toEqual([])
  })

  it('lists unaccepted owner: Done-when items only once a PR merged into the default branch and the issue stayed open', () => {
    const body = '## Done when\n- James: checks the page in `src/page/a.tsx`\n- James: confirms the colors by eye\n'
    const merged = [{ number: 9, state: 'MERGED' as const, baseRefName: 'develop', body: '' }]
    const toMain = [{ number: 9, state: 'MERGED' as const, baseRefName: 'feature', body: '' }]
    const f = facts(graphOf(epic(1), under(2, 1, { body, prs: merged }), under(3, 1, { body, prs: [] }), under(4, 1, { body, prs: toMain }), under(5, 1, { body, prs: merged, state: 'CLOSED' })))

    expect(f.get(2)?.reviewItems).toEqual([
      { text: 'checks the page in `src/page/a.tsx`', referencePath: 'src/page/a.tsx' },
      { text: 'confirms the colors by eye', referencePath: null },
    ])
    expect(f.get(3)?.reviewItems).toEqual([])
    expect(f.get(4)?.reviewItems).toEqual([])
    expect(f.get(5)?.reviewItems).toEqual([])
  })

  it('drops a review item whose accepted marker is on the body', async () => {
    const { reviewItemKey } = await import('../../../src/core/review-items.js')
    const body = `## Done when\n- James: confirms the colors by eye\n<!-- conductor-review-item:${reviewItemKey('confirms the colors by eye')} accepted -->\n`
    const merged = [{ number: 9, state: 'MERGED' as const, baseRefName: 'develop', body: '' }]

    expect(facts(graphOf(epic(1), under(2, 1, { body, prs: merged }))).get(2)?.reviewItems).toEqual([])
  })

  it('drops a review item whose accepted marker is in an issue comment (#903)', async () => {
    const { acceptedItemComment } = await import('../../../src/core/review-items.js')
    const body = '## Done when\n- James: confirms the colors by eye\n- James: checks the layout\n'
    const merged = [{ number: 9, state: 'MERGED' as const, baseRefName: 'develop', body: '' }]
    const comments = [acceptedItemComment('confirms the colors by eye')]

    expect(facts(graphOf(epic(1), under(2, 1, { body, comments, prs: merged }))).get(2)?.reviewItems).toEqual([{ text: 'checks the layout', referencePath: null }])
  })

  it('maps classify reason codes to dataFindings', () => {
    const g = graphOf(
      epic(1),
      under(2, 1, { blockedBy: { total: 1, nodes: [{ number: 3, state: 'OPEN' }] } }),
      under(3, 1, { blockedBy: { total: 1, nodes: [{ number: 2, state: 'OPEN' }] } }),
      under(4, 1, { blockedBy: { total: 1, nodes: [{ number: 8, state: 'CLOSED', stateReason: 'NOT_PLANNED' }] } }),
      under(5, 1, { body: `${DONE_WHEN}\nafter: #404\n` }),
      issue(6),
      under(7, 1, { blockedBy: { total: 3, nodes: [{ number: 3, state: 'OPEN' }] } }),
    )
    const f = facts(g)
    const codes = (n: number): string[] => (f.get(n)?.dataFindings ?? []).map((d) => d.code)

    expect(codes(2)).toEqual(['cycle'])
    expect(codes(3)).toEqual(['cycle'])
    expect(codes(4)).toEqual(['dropped-blocker'])
    expect(codes(5)).toEqual([])
    expect(codes(6)).toEqual(['no-epic'])
    expect(codes(7)).toEqual(['blocker-overflow'])
    expect(f.get(2)?.dataFindings[0]?.text).toBe('on a blocked_by cycle')
    expect(codes(1)).toEqual([])
  })

  it('#4779: a journey: line with words after the ref reaches the story as a dataFinding with no feature map, as the hub runs', () => {
    const line = '- `journey:` `work-graph/rows` loads the page twice'
    const f = facts(graphOf(epic(1), under(2, 1, { body: `## Done when\n${line}\n` })))
    expect(f.get(2)?.dataFindings).toEqual([{ code: 'unknown-journey', text: `journey: line cannot run; it holds only <feature>/<name>, and notes go on an indented line below it: ${line}` }])
  })

  // docketship#3327: the 2026-11-13 hub-resource profile spent about 1.7 s of 15 s in `epicChildrenOf`, which scanned every issue once per sub-issue, and `classify`'s epic prefixes scanned
  // every issue once per epic. The facts of one graph read each issue a fixed number of times, whatever the graph's size.
  it.each([[1400, 73], [2800, 146]])('reads each issue of a %i-issue graph with %i epics a bounded number of times', (size, epics) => {
    const issues: GraphIssue[] = []
    for (let n = 1; n <= size; n++) {
      if (n <= epics) issues.push(epic(n))
      else issues.push(under(n, 1 + (n % epics), { state: n % 3 === 0 ? 'OPEN' : 'CLOSED', updatedAt: '2026-10-08T00:00:00Z' }))
    }
    for (let e = 1; e <= epics; e++) {
      const kids = issues.filter((i) => i.parent?.number === e)
      issues[e - 1] = epic(e, {
        body: `## Stories\n${kids.map((k) => `- #${k.number}: story`).join('\n')}\n\n${DONE_WHEN}`,
        subIssues: { nodes: kids.map((k) => ({ number: k.number, state: k.state, body: k.body, title: k.title, labels: k.labels, updatedAt: k.updatedAt })), hasNextPage: false },
      })
    }
    let reads = 0
    const counted = new Proxy(issues, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1
        return Reflect.get(target, key, receiver)
      },
    })
    const read = issueFactsFromGraph({ ...graphOf(), issues: counted }, { now: NOW })
    expect(read).toEqual(issueFactsFromGraph(graphOf(...issues), { now: NOW }))
    expect(read.find((f) => f.number === 1)?.children).toHaveLength(issues.filter((i) => i.parent?.number === 1).length)
    expect(reads / size).toBeLessThanOrEqual(20)
  })
})

describe('prSnapshotsFromWorkGraph', () => {
  const workGraph: WorkGraph = {
    nodes: [
      { kind: 'epic', key: 'epic:o/r#1', repo: REPO, number: 1 },
      { kind: 'story', key: 'story:o/r#1', repo: REPO, id: '1', number: 1 },
      { kind: 'story', key: 'story:o/r#2', repo: REPO, id: '2', number: 2 },
      { kind: 'story', key: 'story:o/r#X-3', repo: REPO, id: 'X-3', number: null },
      {
        kind: 'pr',
        key: 'pr:o/r#20',
        repo: REPO,
        number: 20,
        title: 'feat: a thing',
        url: 'https://github.com/o/r/pull/20',
        isDraft: false,
        checks: 'success',
        headRef: 'story/2-a-thing',
        baseRef: 'develop',
        headSha: 'abc123',
        mergeable: 'MERGEABLE',
        labels: ['x'],
        createdAt: '2026-10-09T00:00:00Z',
        body: 'Closes #2',
        reviewDecision: 'APPROVED',
        files: ['a.ts'],
        filesTruncated: false,
      },
      {
        kind: 'pr',
        key: 'pr:o/r#21',
        repo: REPO,
        number: 21,
        title: 'old',
        url: 'https://github.com/o/r/pull/21',
        isDraft: true,
        checks: 'pending',
        headRef: 'x',
        baseRef: 'develop',
        mergeable: 'UNKNOWN',
        labels: [],
        createdAt: '2026-10-09T00:00:00Z',
        body: '',
        reviewDecision: null,
        files: [],
        filesTruncated: true,
      },
      { kind: 'env', key: 'env:o/r@develop', repo: REPO, branch: 'develop', sha: 'deadbeef', checks: 'failure' },
    ],
    edges: [
      { from: 'pr:o/r#20', to: 'story:o/r#2', kind: 'closes' },
      { from: 'pr:o/r#20', to: 'story:o/r#1', kind: 'closes' },
      { from: 'pr:o/r#20', to: 'story:o/r#X-3', kind: 'closes' },
      { from: 'pr:o/r#20', to: 'env:o/r@develop', kind: 'base' },
      { from: 'epic:o/r#1', to: 'story:o/r#2', kind: 'sub_issue' },
    ],
  }

  it('reads the newest brief comment and the file line counts onto the PR snapshot (#3189)', () => {
    const block = '## For James\n\n- What: Adds a column.\n- Why James: infra/** is held.\n- Evidence: CI green.\n- Recommendation: Merge.\n- Options: Merge lands it.'
    const withBrief: WorkGraph = {
      ...workGraph,
      nodes: workGraph.nodes.map((n) => (n.kind === 'pr' && n.number === 20 ? { ...n, comments: ['chatter', `<!-- docketship:brief {"head":"abc123"} -->\n${block}`], fileStats: [{ path: 'a.ts', additions: 5, deletions: 1 }] } : n)),
    }
    const pr = prSnapshotsFromWorkGraph(withBrief).prs.find((p) => p.number === 20)!
    expect(pr.brief).toEqual({ head: 'abc123', parts: { what: 'Adds a column.', why: 'infra/** is held.', evidence: 'CI green.', recommendation: 'Merge.', options: 'Merge lands it.' } })
    expect(pr.fileStats).toEqual([{ path: 'a.ts', additions: 5, deletions: 1 }])
    expect(prSnapshotsFromWorkGraph(withBrief).prs.find((p) => p.number === 21)).not.toHaveProperty('brief')
  })

  it('maps PrNodes to PrSnapshots with closes from the closes edges', () => {
    const { prs } = prSnapshotsFromWorkGraph(workGraph)
    const pr = prs.find((p) => p.number === 20)!

    expect(pr).toEqual({
      key: 'pr:o/r#20',
      repo: REPO,
      number: 20,
      title: 'feat: a thing',
      url: 'https://github.com/o/r/pull/20',
      isDraft: false,
      checks: 'success',
      mergeable: 'MERGEABLE',
      reviewDecision: 'APPROVED',
      headRef: 'story/2-a-thing',
      baseRef: 'develop',
      headSha: 'abc123',
      labels: ['x'],
      createdAt: '2026-10-09T00:00:00Z',
      body: 'Closes #2',
      files: ['a.ts'],
      filesTruncated: false,
      closes: ['story:o/r#2', 'epic:o/r#1'],
      reviewedSha: null,
    })
  })

  it('reads a missing headSha as null and a PR with no closes edge as closing nothing', () => {
    const pr = prSnapshotsFromWorkGraph(workGraph).prs.find((p) => p.number === 21)!

    expect(pr.headSha).toBeNull()
    expect(pr.closes).toEqual([])
    expect(pr.filesTruncated).toBe(true)
  })

  // docketship#2349: a review thread's findings block sits in a PR comment; the newest block that parses is the PR's review.
  describe('review findings block in the PR comments', () => {
    const block = (sha: string, findings: unknown[] = []): string => `Review done.\n<!-- docketship:review ${JSON.stringify({ procedure: 'moscow', sha, findings })} -->`
    const graphWith = (comments: string[] | undefined): WorkGraph => ({
      nodes: [
        {
          kind: 'pr', key: 'pr:o/r#40', repo: REPO, number: 40, title: 'feat', url: 'https://github.com/o/r/pull/40', isDraft: false, checks: 'success', headRef: 'story/x', baseRef: 'develop',
          headSha: 'abc123', mergeable: 'MERGEABLE', reviewDecision: null, labels: [], createdAt: '2026-10-09T00:00:00Z', body: '', files: [], filesTruncated: false, ...(comments === undefined ? {} : { comments }),
        },
      ],
      edges: [],
    })

    it('reads the block into the snapshot', () => {
      const findings = [{ id: 'f1', level: 'M', title: 'a', disposition: { kind: 'fixed' } }]
      expect(prSnapshotsFromWorkGraph(graphWith(['hello', block('abc123', findings)])).prs[0]?.review).toEqual({ procedure: 'moscow', sha: 'abc123', findings })
    })

    it('reads the newest block when two comments hold one', () => {
      const older = block('abc123', [{ id: 'f1', level: 'M', title: 'a' }])
      const newer = block('abc123', [{ id: 'f1', level: 'M', title: 'a', disposition: { kind: 'fixed' } }])
      expect(prSnapshotsFromWorkGraph(graphWith([older, 'between', newer])).prs[0]?.review?.findings[0]?.disposition).toEqual({ kind: 'fixed' })
    })

    it('skips a newer comment whose block does not parse and reads the one before it', () => {
      const good = block('abc123')
      expect(prSnapshotsFromWorkGraph(graphWith([good, '<!-- docketship:review {oops} -->'])).prs[0]?.review?.sha).toBe('abc123')
    })

    it('leaves review off a PR with no block, so a PR with no review thread reads as before', () => {
      expect('review' in prSnapshotsFromWorkGraph(graphWith(['just a comment'])).prs[0]!).toBe(false)
      expect('review' in prSnapshotsFromWorkGraph(graphWith(undefined)).prs[0]!).toBe(false)
    })
  })

  it('looks up the reviewed sha by pr key', () => {
    const { prs } = prSnapshotsFromWorkGraph(workGraph, (key) => (key === 'pr:o/r#20' ? 'abc123' : null))

    expect(prs.map((p) => p.reviewedSha)).toEqual(['abc123', null])
  })

  it('(#1091) sets failingChecks from the PR node\'s failing check contexts, the conclusion or state as the signature', () => {
    const graph: WorkGraph = {
      nodes: [
        {
          kind: 'pr', key: 'pr:o/r#30', repo: REPO, number: 30, title: 'red', url: 'https://github.com/o/r/pull/30',
          isDraft: false, checks: 'failure', headRef: 'story/1-x', baseRef: 'develop', headSha: 'sha30', mergeable: 'MERGEABLE',
          labels: [], createdAt: '2026-10-09T00:00:00Z', body: '', reviewDecision: null, files: [], filesTruncated: false,
          failingCheckContexts: [
            { name: 'build', conclusion: 'FAILURE', state: null },
            { name: 'ci/jenkins', conclusion: null, state: 'ERROR' },
          ],
        },
        {
          kind: 'pr', key: 'pr:o/r#31', repo: REPO, number: 31, title: 'old', url: 'https://github.com/o/r/pull/31',
          isDraft: false, checks: 'success', headRef: 'x', baseRef: 'develop', headSha: 'sha31', mergeable: 'MERGEABLE',
          labels: [], createdAt: '2026-10-09T00:00:00Z', body: '', reviewDecision: null, files: [], filesTruncated: false,
        },
      ],
      edges: [],
    }

    const prs = prSnapshotsFromWorkGraph(graph).prs

    expect(prs.find((p) => p.number === 30)!.failingChecks).toEqual([
      { name: 'build', signature: 'FAILURE' },
      { name: 'ci/jenkins', signature: 'ERROR' },
    ])
    // A work graph from before #1091 names no contexts, so the snapshot names no failing checks.
    expect(prs.find((p) => p.number === 31)!.failingChecks).toBeUndefined()
  })

  it('(docketship#4081) sets checkContexts from the PR node, and none for a work graph that names no contexts', () => {
    const node = (number: number, extra: Partial<Extract<WorkGraph['nodes'][number], { kind: 'pr' }>> = {}): WorkGraph['nodes'][number] => ({
      kind: 'pr', key: `pr:o/r#${number}`, repo: REPO, number, title: 'pr', url: `https://github.com/o/r/pull/${number}`,
      isDraft: false, checks: 'success', headRef: 'story/1-x', baseRef: 'develop', headSha: `sha${number}`, mergeable: 'MERGEABLE',
      labels: [], createdAt: '2026-10-09T00:00:00Z', body: '', reviewDecision: null, files: [], filesTruncated: false, ...extra,
    })
    const prs = prSnapshotsFromWorkGraph({ nodes: [node(50, { checkContexts: [{ name: 'typecheck', conclusion: 'SUCCESS', state: null }, { name: 'ci/x', conclusion: null, state: 'PENDING' }] }), node(51)], edges: [] }).prs
    expect(prs.find((p) => p.number === 50)!.checkContexts).toEqual([{ name: 'typecheck', conclusion: 'SUCCESS', state: null }, { name: 'ci/x', conclusion: null, state: 'PENDING' }])
    expect(prs.find((p) => p.number === 51)).not.toHaveProperty('checkContexts')
  })

  it('(#3488) sets doneWhenLine from the newest done-check comment on the PR node, and none when it has no such comment', () => {
    const body = (line: string): string => `docketship done-check at \`abcdef0123456789abcdef0123456789abcdef01\` (node 24): 0 passed, 1 failed, 0 unrunnable of 1\n\n- [ ] **fail**: exited 1, expected 0\n  - \`cmd:\` \`x\`\n\n  \`\`\`\n  [abcdef0] ${line}\n  \`\`\`\n`
    const node = (number: number, comments?: string[]): WorkGraph['nodes'][number] => ({
      kind: 'pr', key: `pr:o/r#${number}`, repo: REPO, number, title: 'red', url: `https://github.com/o/r/pull/${number}`,
      isDraft: false, checks: 'failure', headRef: 'story/1-x', baseRef: 'develop', headSha: `sha${number}`, mergeable: 'MERGEABLE',
      labels: [], createdAt: '2026-10-09T00:00:00Z', body: '', reviewDecision: null, files: [], filesTruncated: false, ...(comments === undefined ? {} : { comments }),
    })
    const prs = prSnapshotsFromWorkGraph({ nodes: [node(40, ['chatter', body('old'), body('sh: GET: command not found')]), node(41, ['chatter']), node(42)], edges: [] }).prs
    expect(prs.find((p) => p.number === 40)!.doneWhenLine).toBe('sh: GET: command not found')
    expect(prs.find((p) => p.number === 41)).not.toHaveProperty('doneWhenLine')
    expect(prs.find((p) => p.number === 42)).not.toHaveProperty('doneWhenLine')
  })

  it('(#4328) sets doneWhenUnrunnable when the newest done-check comment at the head sha counts 0 failed and an unrunnable item', () => {
    const sha = 'abcdef0123456789abcdef0123456789abcdef01'
    const comment = (counts: string): string => `docketship done-check at \`${sha}\` (node 24): ${counts}\n\n- [ ] **unrunnable**: placeholder <body-file> has no value before the merge\n  - \`cmd:\` \`x\`\n`
    const node = (number: number, headSha: string, comments: string[]): WorkGraph['nodes'][number] => ({
      kind: 'pr', key: `pr:o/r#${number}`, repo: REPO, number, title: 'red', url: `https://github.com/o/r/pull/${number}`,
      isDraft: false, checks: 'failure', headRef: 'story/1-x', baseRef: 'develop', headSha, mergeable: 'MERGEABLE',
      labels: [], createdAt: '2026-10-09T00:00:00Z', body: '', reviewDecision: null, files: [], filesTruncated: false, comments,
    })
    const prs = prSnapshotsFromWorkGraph({
      nodes: [node(50, sha, [comment('0 passed, 0 failed, 1 unrunnable of 1')]), node(51, sha, [comment('0 passed, 1 failed, 1 unrunnable of 2')]), node(52, 'f'.repeat(40), [comment('0 passed, 0 failed, 1 unrunnable of 1')])],
      edges: [],
    }).prs
    expect(prs.find((p) => p.number === 50)!.doneWhenUnrunnable).toBe(true)
    expect(prs.find((p) => p.number === 51)).not.toHaveProperty('doneWhenUnrunnable')
    expect(prs.find((p) => p.number === 52)).not.toHaveProperty('doneWhenUnrunnable')
  })

  it('maps EnvNodes to EnvSnapshots', () => {
    expect(prSnapshotsFromWorkGraph(workGraph).envs).toEqual([{ key: 'env:o/r@develop', repo: REPO, branch: 'develop', sha: 'deadbeef', checks: 'failure' }])
  })
})

const openPr = (number: number, over: Partial<OpenPr> = {}): OpenPr => ({
  number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, isDraft: false, mergeable: 'MERGEABLE', baseRef: 'develop', headRef: `feature/${number}`,
  headSha: `sha${number}`, labels: [], closingIssues: [], checks: 'success', createdAt: '2026-10-09T00:00:00Z', body: '', reviewDecision: null, files: [], filesTruncated: false, ...over,
})

describe('createGithubSource', () => {
  // #896: the work graph is built from the same issue graph the issue facts come from, so a PR that closes an epic names the epic.
  it("resolves a PR's closes edge against the held issue graph it was given", () => {
    const work: RepoWork[] = [{ repo: REPO, defaultBranch: 'develop', prs: [openPr(20, { closingIssues: [1, 2] })], branches: [] }]
    const src = createGithubSource({ graphs: () => [{ repo: REPO, graph: graphOf(epic(1), under(2, 1)) }], prWork: () => work, now: () => NOW })

    expect(src.snapshot().prs[0]?.closes).toEqual(['epic:o/r#1', 'story:o/r#2'])
  })

  // 2026-11-08: the hub's issue copy learns of a new PR only on its next whole read, so a story whose thread had just opened a PR read ready, and
  // close-claimed closed 10 stories with their PRs still open. The PR's own closingIssues names the story first.
  it("lists an open PR among a story's closingPrs when the PR names the story but the issue's own PR list does not have it yet", () => {
    const work: RepoWork[] = [{ repo: REPO, defaultBranch: 'develop', prs: [openPr(20, { closingIssues: [2] })], branches: [] }]
    const src = createGithubSource({ graphs: () => [{ repo: REPO, graph: graphOf(issue(2), issue(3)) }], prWork: () => work, now: () => NOW })
    const issues = new Map(src.snapshot().issues.map((i) => [i.number, i]))
    expect(issues.get(2)?.closingPrs).toEqual([{ repo: REPO, number: 20, url: 'https://github.com/o/r/pull/20' }])
    expect(issues.get(3)?.closingPrs).toEqual([])
  })

  it('lists a PR once when both the issue and the PR name the link', () => {
    const work: RepoWork[] = [{ repo: REPO, defaultBranch: 'develop', prs: [openPr(20, { closingIssues: [2] })], branches: [] }]
    const linked = issue(2, { prs: [{ number: 20, state: 'OPEN' as const, baseRefName: 'develop', body: '' }] })
    const src = createGithubSource({ graphs: () => [{ repo: REPO, graph: graphOf(linked) }], prWork: () => work, now: () => NOW })
    expect(src.snapshot().issues[0]?.closingPrs).toEqual([{ repo: REPO, number: 20, url: 'https://github.com/o/r/pull/20' }])
  })

  // docketship#3074 (prediction#1912): PR #1910 holds the story's work and says `refs #1912`, so GitHub lists no closing issue. The row read ready and autostart relaunched the story daily.
  it("lists an open PR among a story's closingPrs when the PR body names the story with refs #N", () => {
    const work: RepoWork[] = [{ repo: REPO, defaultBranch: 'develop', prs: [openPr(20, { body: 'Does the work.\n\nrefs #2' })], branches: [] }]
    const src = createGithubSource({ graphs: () => [{ repo: REPO, graph: graphOf(issue(2), issue(3)) }], prWork: () => work, now: () => NOW })
    const issues = new Map(src.snapshot().issues.map((i) => [i.number, i]))
    expect(issues.get(2)?.closingPrs).toEqual([{ repo: REPO, number: 20, url: 'https://github.com/o/r/pull/20' }])
    expect(issues.get(3)?.closingPrs).toEqual([])
  })

  it('reads Refs, Ref and a list of refs, and ignores a refs inside a word or a number inside another number', () => {
    const body = 'Refs #2, #3 and o/r#4. Ref: #5. prefs #6, refs #70, see #7'
    const work: RepoWork[] = [{ repo: REPO, defaultBranch: 'develop', prs: [openPr(20, { body })], branches: [] }]
    const all = [2, 3, 4, 5, 6, 7, 70].map((n) => issue(n))
    const src = createGithubSource({ graphs: () => [{ repo: REPO, graph: graphOf(...all) }], prWork: () => work, now: () => NOW })
    const named = src.snapshot().issues.filter((i) => i.closingPrs.length > 0).map((i) => i.number)
    expect(named).toEqual([2, 3, 4, 5, 70])
  })

  it("does not list a PR whose refs #N names an issue in another repo, and lists one that names this repo explicitly", () => {
    const work: RepoWork[] = [{ repo: REPO, defaultBranch: 'develop', prs: [openPr(20, { body: 'refs p/q#2 and refs o/r#3' })], branches: [] }]
    const src = createGithubSource({ graphs: () => [{ repo: REPO, graph: graphOf(issue(2), issue(3)) }], prWork: () => work, now: () => NOW })
    const issues = new Map(src.snapshot().issues.map((i) => [i.number, i]))
    expect(issues.get(2)?.closingPrs).toEqual([])
    expect(issues.get(3)?.closingPrs).toHaveLength(1)
  })

  it('leaves an epic with no closingPrs when a PR body says refs #N for it', () => {
    const work: RepoWork[] = [{ repo: REPO, defaultBranch: 'develop', prs: [openPr(20, { body: 'refs #1' })], branches: [] }]
    const src = createGithubSource({ graphs: () => [{ repo: REPO, graph: graphOf(epic(1), under(2, 1)) }], prWork: () => work, now: () => NOW })
    expect(src.snapshot().issues.find((i) => i.number === 1)?.closingPrs).toEqual([])
  })

  it("keeps the story's PR's closes list empty for a refs #N PR, so merging it does not close the story", () => {
    const work: RepoWork[] = [{ repo: REPO, defaultBranch: 'develop', prs: [openPr(20, { body: 'refs #2' })], branches: [] }]
    const src = createGithubSource({ graphs: () => [{ repo: REPO, graph: graphOf(issue(2)) }], prWork: () => work, now: () => NOW })
    expect(src.snapshot().prs[0]?.closes).toEqual([])
  })

  it('drops the story from closingPrs once the refs PR closes and leaves the PR read', () => {
    let work: RepoWork[] = [{ repo: REPO, defaultBranch: 'develop', prs: [openPr(20, { body: 'refs #2' })], branches: [] }]
    const src = createGithubSource({ graphs: () => [{ repo: REPO, graph: graphOf(issue(2)) }], prWork: () => work, now: () => NOW })
    expect(src.snapshot().issues[0]?.closingPrs).toHaveLength(1)
    work = [{ repo: REPO, defaultBranch: 'develop', prs: [], branches: [] }]
    expect(src.snapshot().issues[0]?.closingPrs).toEqual([])
  })

  it('assembles issues from every cached graph and PRs and envs from the held PR work', () => {
    const work: RepoWork = { repo: REPO, defaultBranch: 'main', prs: [], branches: [{ name: 'main', sha: 's', checks: 'success' }] }
    const other: Graph = { repo: 'p/q', defaultBranch: 'main', issues: [epic(1)] }
    const src = createGithubSource({
      graphs: () => [
        { repo: REPO, graph: graphOf(epic(1), under(2, 1)) },
        { repo: 'p/q', graph: other },
      ],
      prWork: () => [work],
      now: () => NOW,
    })
    const snap = src.snapshot()

    expect(snap.issues.map((i) => i.key)).toEqual(['epic:o/r#1', 'story:o/r#2', 'epic:p/q#1'])
    expect(snap.envs).toHaveLength(1)
    expect(snap.prs).toEqual([])
    expect(snap.problem).toBeNull()
  })

  it('returns no PRs or envs while no PR work is held, and passes per-repo lint through', () => {
    const src = createGithubSource({
      graphs: () => [{ repo: REPO, graph: graphOf(epic(1), under(2, 1)) }],
      prWork: () => null,
      lint: (repo) => (repo === REPO ? new Map([[2, ['bad']]]) : undefined),
      now: () => NOW,
    })
    const snap = src.snapshot()

    expect(snap.prs).toEqual([])
    expect(snap.envs).toEqual([])
    expect(snap.issues.find((i) => i.number === 2)?.lint).toEqual(['bad'])
  })

  describe('reuse between derives (#510)', () => {
    it('hands back the same issue facts while the graph object is unchanged', () => {
      const graph = graphOf(epic(1), under(2, 1))
      const src = createGithubSource({ graphs: () => [{ repo: REPO, graph }], now: () => NOW })

      const first = src.snapshot().issues
      const second = src.snapshot().issues

      expect(second[0]).toBe(first[0])
      expect(second[1]).toBe(first[1])
    })

    it('recomputes when the graph object is a new one', () => {
      let graph = graphOf(epic(1), under(2, 1))
      const src = createGithubSource({ graphs: () => [{ repo: REPO, graph }], now: () => NOW })
      const before = src.snapshot().issues
      graph = graphOf(epic(1), under(2, 1, { title: 'Renamed' }))

      const after = src.snapshot().issues

      expect(after[1]).not.toBe(before[1])
      expect(after[1]?.title).toBe('Renamed')
    })

    it('keeps the facts across minutes while no deferral is pending', () => {
      const graph = graphOf(epic(1), under(2, 1))
      let now = NOW
      const src = createGithubSource({ graphs: () => [{ repo: REPO, graph }], now: () => now })
      const before = src.snapshot().issues
      now = new Date(NOW.getTime() + 10 * 60_000)

      expect(src.snapshot().issues[0]).toBe(before[0])
    })

    it('recomputes once a deferred story`s until day has passed, because classify reads the time', () => {
      const deferred = marker({ status: 'deferred', until: '2026-10-09', reason: 'later' })
      const graph = graphOf(epic(1), under(2, 1, { body: `${DONE_WHEN}\n${deferred}` }))
      let now = NOW
      const src = createGithubSource({ graphs: () => [{ repo: REPO, graph }], now: () => now })
      const before = src.snapshot().issues
      now = new Date(NOW.getTime() + 60_000)
      expect(src.snapshot().issues[1]).toBe(before[1])
      // The 2026-10-09 deferral ends at local midnight starting 2026-10-10.
      now = new Date(2026, 9, 10, 0, 1)

      expect(src.snapshot().issues[1]).not.toBe(before[1])
    })

    it('keeps the PR snapshots for unchanged PR work but reads the reviewed sha fresh', () => {
      const work: RepoWork[] = [{ repo: REPO, defaultBranch: 'develop', prs: [openPr(20)], branches: [] }]
      const reviewed = new Map<string, string>()
      const src = createGithubSource({ graphs: () => [], prWork: () => work, reviewedSha: (key) => reviewed.get(key) ?? null, now: () => NOW })

      expect(src.snapshot().prs[0]?.reviewedSha).toBeNull()
      reviewed.set('pr:o/r#20', 'abc')

      expect(src.snapshot().prs[0]?.reviewedSha).toBe('abc')
    })
  })
})

describe('TEAM-2 (#43) addressing inputs', () => {
  it('copies an issue graph assignee list onto IssueFacts, and leaves assignees absent when the graph has none', () => {
    const byNumber = facts(graphOf(issue(1, { assignees: ['dana-dev'] }), issue(2)))
    expect(byNumber.get(1)?.assignees).toEqual(['dana-dev'])
    expect(byNumber.get(2)?.assignees).toBeUndefined()
  })

  it('copies a PR node author, bot flag and requested reviewers onto the PrSnapshot', () => {
    const workGraph: WorkGraph = {
      nodes: [
        {
          kind: 'pr', key: 'pr:o/r#30', repo: REPO, number: 30, title: 't', url: 'https://github.com/o/r/pull/30', isDraft: false, checks: 'success', headRef: 'h', baseRef: 'develop',
          mergeable: 'MERGEABLE', labels: [], createdAt: '2026-10-09T00:00:00Z', body: '', reviewDecision: null, files: [], filesTruncated: false,
          author: 'dependabot', authorIsBot: true, requestedReviewers: ['dana-dev'], reviewRequestedAt: '2026-11-01T10:00:00Z',
        },
      ],
      edges: [],
    }
    expect(prSnapshotsFromWorkGraph(workGraph).prs[0]).toMatchObject({ author: 'dependabot', authorIsBot: true, requestedReviewers: ['dana-dev'], reviewRequestedAt: '2026-11-01T10:00:00Z' })
  })
})

describe('the source problem (#1237)', () => {
  const unreadable = { kind: 'repo-unreadable', repo: REPO, tracker: `github ${REPO}`, message: 'HTTP 404' } as const
  const limited = { kind: 'rate-limited', resetAt: '2026-10-09T13:00:00Z' } as const
  const graphs = () => [{ repo: REPO, graph: graphOf(epic(1)) }]

  it('reports the reader problem on a snapshot read before the PR work exists and on one read after', () => {
    const before = createGithubSource({ graphs, now: () => NOW, problem: () => unreadable })
    expect(before.snapshot().problem).toEqual(unreadable)

    const work: RepoWork[] = [{ repo: REPO, defaultBranch: 'develop', prs: [], branches: [] }]
    const after = createGithubSource({ graphs, prWork: () => work, now: () => NOW, problem: () => limited })
    expect(after.snapshot().problem).toEqual(limited)
  })

  it('reports no problem when the bridge passes none', () => {
    expect(createGithubSource({ graphs, now: () => NOW }).snapshot().problem).toBeNull()
  })

  it('reads the problem on every snapshot, so a repo that recovers clears it', () => {
    let problem: typeof unreadable | null = unreadable
    const src = createGithubSource({ graphs, now: () => NOW, problem: () => problem })
    expect(src.snapshot().problem).toEqual(unreadable)
    problem = null
    expect(src.snapshot().problem).toBeNull()
  })

})
