// docketship#949: the journey grammar of the feature map, the `journey:` Done-when refs, and the read-only evaluation of one journey
// against a snapshot of the live picker page.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { DriveSnapshot } from '../../src/sandbox/drive-snapshot.js'
import { fakeGitHub, type FakeGitHub } from '../helpers/fakes/github.js'
import { evaluateJourney, journeyRefsForSha, journeyRefsOf, unreadableJourneyLines, parseJourneys, readJourneyMap, runLiveJourneys, unknownJourneyRefs } from '../../src/verify/journeys.js'

const FEATURE = `# Read the work graph

## Covers

- actions: start

## Journeys

- rows: rows >= 1
- calm: rows >= 1; banner none; section you:ready; action start

## End state

Rows render.
`

const snapshot = (over: Partial<DriveSnapshot> = {}): DriveSnapshot => ({
  url: 'http://127.0.0.1:8974/',
  rows: [{ key: 'story:acme/widgets#5', id: '#5', title: 'A story', state: 'Ready', section: 'you:ready', actions: [{ op: 'start', text: 'Start', disabled: false }] }],
  banners: [],
  ...over,
})

describe('parseJourneys', () => {
  it('reads each bullet of the Journeys section into a named journey with its checks', () => {
    expect(parseJourneys('work-graph', FEATURE)).toEqual([
      { feature: 'work-graph', name: 'rows', checks: [{ kind: 'rows', min: 1 }] },
      {
        feature: 'work-graph',
        name: 'calm',
        checks: [{ kind: 'rows', min: 1 }, { kind: 'banner-none' }, { kind: 'section', name: 'you:ready' }, { kind: 'action', op: 'start' }],
      },
    ])
  })

  it('reads a file with no Journeys section as no journeys', () => {
    expect(parseJourneys('health-banner', '# Banner\n\n## End state\n\nA banner.\n')).toEqual([])
  })

  it('rejects a step that is not a read-only check, so a journey cannot click the live picker', () => {
    const text = '## Journeys\n\n- start: click #5 start\n'
    expect(() => parseJourneys('start-thread', text)).toThrow(/start-thread\/start: .*click #5 start/)
  })
})

describe('journeyRefsOf', () => {
  it('lists the feature/name refs of the journey: items under Done when, backticked or plain', () => {
    const body = ['## Done when', '', '- `journey:` `work-graph/rows`', '- journey: health-banner/calm', '- `cmd:` `pnpm test`', '', '## Won\'t', '', '- `journey:` `ignored/outside`'].join('\n')
    expect(journeyRefsOf(body)).toEqual(['work-graph/rows', 'health-banner/calm'])
  })

  it('reads a journey written with a checkbox, ticked or not (#4795)', () => {
    expect(journeyRefsOf('## Done when\n- [ ] `journey:` `work-graph/rows`\n- [x] journey: health-banner/calm\n')).toEqual(['work-graph/rows', 'health-banner/calm'])
  })

  it('quotes a checkbox journey: line it cannot read, and not checkbox prose or a checkbox line it can read (#4795)', () => {
    const body = '## Done when\n- [ ] `journey:` `a/b` (on the sandbox)\n- [x] journey: c/d on the sandbox\n- [ ] `journey:` `e/f`\n- [ ] journey: the owner walks through it\n'
    expect(unreadableJourneyLines(body)).toEqual(['- [ ] `journey:` `a/b` (on the sandbox)', '- [x] journey: c/d on the sandbox'])
  })

  it('finds none in a body without journey: items', () => {
    expect(journeyRefsOf('## Done when\n\n- `test:` it passes\n')).toEqual([])
  })

  it('stops at a bold or setext Won\'t line (#4310)', () => {
    for (const wont of ['**Won\'t:**', 'Won\'t\n=====']) {
      expect(journeyRefsOf(`## Done when\n- journey: a/b\n\n${wont}\n- journey: c/d\n`)).toEqual(['a/b'])
    }
  })
})

describe('unknownJourneyRefs', () => {
  it('names each ref whose feature is not in the map, and keeps a ref whose feature is', () => {
    const body = '## Done when\n\n- `journey:` `work-graph/rows`\n- `journey:` `no-such-feature/rows`\n'
    expect(unknownJourneyRefs(body, new Set(['work-graph']))).toEqual(['no-such-feature/rows'])
  })
})

describe('evaluateJourney', () => {
  const [rows, calm] = parseJourneys('work-graph', FEATURE)

  it('passes when every check holds on the snapshot', () => {
    expect(evaluateJourney(calm!, snapshot())).toEqual({ ok: true, detail: 'rows >= 1; banner none; section you:ready; action start' })
  })

  it('fails naming the first check that does not hold', () => {
    expect(evaluateJourney(rows!, snapshot({ rows: [] }))).toEqual({ ok: false, detail: 'rows >= 1: the page lists 0 rows' })
    expect(evaluateJourney(calm!, snapshot({ banners: [{ kind: 'unreachable', text: 'T3 unreachable', title: '' }] })).detail).toBe('banner none: the page shows a banner: unreachable')
    expect(evaluateJourney(calm!, snapshot({ rows: [{ ...snapshot().rows[0]!, section: 'running', actions: [] }] })).detail).toBe('section you:ready: no row sits in the you:ready section')
  })
})

describe('runLiveJourneys', () => {
  const map = new Map(parseJourneys('work-graph', FEATURE).map((j) => [`${j.feature}/${j.name}`, j]))

  it('runs the journeys of the story the sha closes against one snapshot, one result per ref', async () => {
    let snapshots = 0
    const results = await runLiveJourneys({
      map,
      refs: async () => ['work-graph/rows', 'work-graph/calm'],
      snapshot: async () => {
        snapshots++
        return snapshot()
      },
    })
    expect(results).toEqual([
      { ref: 'work-graph/rows', ok: true, detail: 'rows >= 1' },
      { ref: 'work-graph/calm', ok: true, detail: 'rows >= 1; banner none; section you:ready; action start' },
    ])
    expect(snapshots).toBe(1)
  })

  it('opens no page when the story has no journey: item', async () => {
    let snapshots = 0
    const results = await runLiveJourneys({ map, refs: async () => [], snapshot: async () => (snapshots++, snapshot()) })
    expect(results).toEqual([])
    expect(snapshots).toBe(0)
  })

  it('fails a ref the map does not have, and every ref when the page cannot be read', async () => {
    const missing = await runLiveJourneys({ map, refs: async () => ['work-graph/nope'], snapshot: async () => snapshot() })
    expect(missing).toEqual([{ ref: 'work-graph/nope', ok: false, detail: 'the feature map has no journey work-graph/nope' }])
    const down = await runLiveJourneys({
      map,
      refs: async () => ['work-graph/rows'],
      snapshot: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8974')
      },
    })
    expect(down).toEqual([{ ref: 'work-graph/rows', ok: false, detail: 'cannot read the live page: connect ECONNREFUSED 127.0.0.1:8974' }])
  })
})

describe('journeyRefsForSha', () => {
  const SHA = '687d1774c0ffee1234567890abcdef1234567890'.slice(0, 40)
  const body = (ref: string): string => `## Done when\n\n- \`journey:\` \`${ref}\`\n`

  /** A gh that answers only the calls the lookup should make, each recorded. */
  const fakeGh = (answers: Record<string, string>): { calls: string[][]; gh: FakeGitHub } => {
    const calls: string[][] = []
    const gh = fakeGitHub({
      run: (args) => {
        calls.push([...args])
        const answer = answers[args.join(' ')]
        if (answer === undefined) throw new Error(`unexpected gh ${args.join(' ')}`)
        return answer
      },
    })
    return { calls, gh }
  }

  it('reads the journey: refs of each issue the merged PR closes', () => {
    const { gh, calls } = fakeGh({
      'repo view --json nameWithOwner --jq .nameWithOwner': 'acme/widgets\n',
      [`api repos/acme/widgets/commits/${SHA}/pulls`]: JSON.stringify([{ number: 12 }]),
      'pr view 12 --repo acme/widgets --json body,closingIssuesReferences': JSON.stringify({ body: 'Closes #5', closingIssuesReferences: [{ number: 5 }, { number: 6 }] }),
      'api repos/acme/widgets/issues/5 --jq .body': body('work-graph/rows'),
      'api repos/acme/widgets/issues/6 --jq .body': '## Done when\n\n- \`test:\` it passes\n',
    })
    expect(journeyRefsForSha(SHA, gh)).toEqual(['work-graph/rows'])
    expect(calls.every((c) => c[0] === 'repo' || c[0] === 'pr' || c[0] === 'api')).toBe(true)
  })

  it('reads no issue for a closing reference that names another repository (#4377)', () => {
    const { gh, calls } = fakeGh({
      'repo view --json nameWithOwner --jq .nameWithOwner': 'acme/widgets\n',
      [`api repos/acme/widgets/commits/${SHA}/pulls`]: JSON.stringify([{ number: 12 }]),
      'pr view 12 --repo acme/widgets --json body,closingIssuesReferences': JSON.stringify({
        body: 'Closes other/repo#5',
        closingIssuesReferences: [{ number: 5, repository: { name: 'repo', owner: { login: 'other' } } }, { number: 6, repository: { name: 'widgets', owner: { login: 'acme' } } }],
      }),
      'api repos/acme/widgets/issues/6 --jq .body': body('work-graph/rows'),
    })
    expect(journeyRefsForSha(SHA, gh)).toEqual(['work-graph/rows'])
    expect(calls.some((c) => c.includes('repos/acme/widgets/issues/5'))).toBe(false)
  })

  it('reads the PR body when the PR closes no issue, and finds none when no PR holds the commit', () => {
    const viaBody = fakeGh({
      'repo view --json nameWithOwner --jq .nameWithOwner': 'acme/widgets',
      [`api repos/acme/widgets/commits/${SHA}/pulls`]: JSON.stringify([{ number: 12 }]),
      'pr view 12 --repo acme/widgets --json body,closingIssuesReferences': JSON.stringify({ body: body('health-banner/calm'), closingIssuesReferences: [] }),
    })
    expect(journeyRefsForSha(SHA, viaBody.gh)).toEqual(['health-banner/calm'])
    const none = fakeGh({
      'repo view --json nameWithOwner --jq .nameWithOwner': 'acme/widgets',
      [`api repos/acme/widgets/commits/${SHA}/pulls`]: '[]',
    })
    expect(journeyRefsForSha(SHA, none.gh)).toEqual([])
  })
})

describe('the repo feature map', () => {
  const dir = join(import.meta.dirname, '..', '..', 'verify', 'features')

  it('parses, and every feature file has a journey', () => {
    const map = readJourneyMap(dir)
    const features = readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md').map((f) => f.replace(/\.md$/, ''))
    expect(features.length).toBeGreaterThan(0)
    for (const feature of features) {
      expect([...map.keys()].some((ref) => ref.startsWith(`${feature}/`)), `${feature} has no journey`).toBe(true)
    }
  })
})

describe('start-thread/queued-row-buttons (#1635)', () => {
  const journey = readJourneyMap('verify/features').get('start-thread/queued-row-buttons')
  const queuedRow = (ops: string[]): DriveSnapshot['rows'][number] => ({
    key: 'story:acme/widgets#10', id: '#10', title: 'A queued story', state: 'Queued', section: 'nothing:working',
    actions: ops.map((op) => ({ op, text: op, disabled: false })),
  })

  it('passes on a page whose queued row offers cancel, move-to-top and start-now', () => {
    expect(journey).toBeDefined()
    expect(evaluateJourney(journey as NonNullable<typeof journey>, snapshot({ rows: [queuedRow(['cancel', 'move-to-top', 'start-now'])] }))).toEqual({ ok: true, detail: 'action cancel; action move-to-top; action start-now' })
  })

  it('fails on the page of a sandbox with no queued row, naming the missing cancel action', () => {
    expect(evaluateJourney(journey as NonNullable<typeof journey>, snapshot()).detail).toBe('action cancel: no row offers the cancel action')
  })
})
