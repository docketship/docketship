// docketship#2045: packages/core keeps private copies of three things in src/. Each test pins a copy to its original on a table of inputs.
import { describe, expect, it } from 'vitest'
import { STALE_PENDING_STATUS_MS, holdMatchText, prState } from '../../../packages/core/src/index.ts'
import { STALE_PENDING_STATUS_MS as SRC_STALE_MS, prFacts } from '../../../src/core/facts.js'
import { holdMatchText as srcHoldMatchText } from '../../../src/core/hold-text.js'
import { facts, lowRisk, now, openIssue, pr } from './helpers.ts'

const BODIES = [
  '',
  'plain text',
  '# Title\n\n- item one\n- item two\n\n**bold** and _em_',
  '<!-- docketship:reviewed abc123 -->\nbody',
  'text <!-- hidden WIP --> more text',
  '```ts\nconst x = 1\n```\nafter',
  '> quoted line\n> another\nplain',
  'see https://example.com/a?b=WIP&c=1 for details',
  'two urls http://a.test/x and https://b.test/y)',
  '== summary\npass lint\nFAIL tests\nskip e2e\nok build\nafter the block',
  '== Summary ==\n  pass one\nnot a result line\npass two',
  'before\n== summary\nok\n== summary\nfail\nend',
  'line one\r\nline two\r\n',
  '<details><summary>x</summary>y</details>',
  '| a | b |\n|---|---|\n| 1 | 2 |',
  'closes #12\n\n\n\nspaced',
  '== summary',
  'pass\nfail\nok',
]

const PAIRS: Array<[string, string]> = [
  ['src/a.ts', 'src/*.ts'], ['src/a/b.ts', 'src/*.ts'], ['src/a/b.ts', 'src/**/*.ts'], ['a.ts', '**/*.ts'], ['x/y/z.sql', '**/*.sql'], ['z.sql', '**/*.sql'],
  ['a.ts', '?.ts'], ['ab.ts', '?.ts'], ['a.ts', '[abc].ts'], ['d.ts', '[abc].ts'], ['d.ts', '[!abc].ts'], ['a.ts', '[!abc].ts'], ['a.ts', '[a-c].ts'],
  ['.env', '.env'], ['.env.local', '.env*'], ['aXts', 'a.ts'], ['docs/x.md', 'docs/*'], ['docs/a/x.md', 'docs/*'], ['docs', 'docs/*'], ['a/b', 'a/b/'],
  ['a[b', 'a[b'], ['a]b', 'a]b'], ['a]b', 'a[]]b'], ['file(1).ts', 'file(1).ts'], ['a+b', 'a+b'], ['a\\b', 'a\\b'], ['nothing', 'else'], ['', ''], ['', '*'],
  ['pkg/a.json', 'pkg/**/*.json'], ['services/api/migrations/x.py', 'services/api/**/migrations/**'], ['a/b/c.ts', 'a/**/b/**/c.ts'], ['foobar', 'foo**/bar'], ['a-b', 'a-b'], ['a$b', 'a$b'], ['x', '**/x'], ['d/x', '**/x'], ['src/x.ts', '**/src/*.ts'],
]

describe('private copies in packages/core', () => {
  it('holdMatchText equals src/core/hold-text.ts on 15 or more PR bodies', () => {
    expect(BODIES.length).toBeGreaterThanOrEqual(15)
    for (const body of BODIES) expect(holdMatchText(body), JSON.stringify(body)).toBe(srcHoldMatchText(body))
  })

  // prFacts uses a private fnmatch copy in src/core/facts.ts, so the port is pinned to prFacts: the only varying field is a hold path pattern.
  it('the fnmatch port gives the same holds as prFacts on 20 or more pattern and path pairs', () => {
    expect(PAIRS.length).toBeGreaterThanOrEqual(20)
    let held = 0
    for (const [path, pattern] of PAIRS) {
      const input = facts({ files: [path] }, lowRisk({ mergeHold: { hold: [], holdPaths: [pattern], labels: [] } }))
      const code = prFacts(input.pr, [], input.policy, now)
      expect(prState(input, now), `${path} ~ ${pattern}`).toEqual(code)
      if (code.kind === 'needs-review') held++
    }
    expect(held).toBeGreaterThan(5)
    expect(held).toBeLessThan(PAIRS.length)
  })

  it('holdsOf gives the same holds as prFacts on 20 or more inputs varying labels, hold regexes, hold paths and heads', () => {
    const base = { hold: [] as string[], holdPaths: [] as string[], labels: [] as string[] }
    const cases = [
      { pr: {}, mh: base },
      { pr: { labels: ['needs-review'] }, mh: base },
      { pr: { labels: ['other'] }, mh: base },
      { pr: { title: 'WIP: x' }, mh: { ...base, hold: ['wip'] } },
      { pr: { title: 'ok' }, mh: { ...base, hold: ['wip'] } },
      { pr: { headRef: 'thread/wip-thing' }, mh: { ...base, hold: ['^thread/wip'] } },
      { pr: { body: 'WIP in the body' }, mh: { ...base, hold: ['wip'] } },
      { pr: { body: 'see https://x.test/wip' }, mh: { ...base, hold: ['wip'] } },
      { pr: { body: '== summary\nfail wip\nend' }, mh: { ...base, hold: ['wip'] } },
      { pr: {}, mh: { ...base, hold: ['('] } },
      { pr: { title: 'a' }, mh: { ...base, hold: ['(', 'a', 'b'] } },
      { pr: { files: ['db/a.sql'] }, mh: { ...base, holdPaths: ['**/*.sql'] } },
      { pr: { files: ['a.sql'] }, mh: { ...base, holdPaths: ['**/*.sql'] } },
      { pr: { files: ['src/a.ts'] }, mh: { ...base, holdPaths: ['**/*.sql', 'docs/*'] } },
      { pr: { files: ['docs/a.md', 'db/a.sql'] }, mh: { ...base, holdPaths: ['**/*.sql', 'docs/*'] } },
      { pr: { filesTruncated: true }, mh: { ...base, holdPaths: ['docs/*'] } },
      { pr: { filesTruncated: true }, mh: base },
      { pr: { baseRef: 'main', headRef: 'develop' }, mh: base },
      { pr: { baseRef: 'main', headRef: 'pipecraft-promote/develop-to-main-1.0.0' }, mh: base },
      { pr: { baseRef: 'main', headRef: 'feature/x' }, mh: base },
      { pr: { baseRef: 'develop', headRef: 'pipecraft-promote/develop-to-main-1.0.0' }, mh: base },
      { pr: { checks: 'none' as const }, mh: base },
      { pr: { labels: ['needs-review'], title: 'wip', files: ['a.sql'], filesTruncated: true, checks: 'none' as const, baseRef: 'main', headRef: 'develop' }, mh: { hold: ['wip'], holdPaths: ['*.sql'], labels: [] } },
    ]
    expect(cases.length).toBeGreaterThanOrEqual(20)
    for (const [i, c] of cases.entries()) {
      for (const risk of ['low', 'some']) {
        const input = { pr: pr(c.pr), closedIssues: [], policy: lowRisk({ risk, mergeHold: c.mh }) }
        expect(prState(input, now), `case ${i} risk ${risk}`).toEqual(prFacts(input.pr, [], input.policy, now))
      }
    }
  })

  it('holdsOf gives the same story-label holds as prFacts', () => {
    const policy = lowRisk({ mergeHold: { hold: [], holdPaths: [], labels: ['sensitive', 'frozen'] } })
    for (const labels of [[], ['sensitive'], ['frozen', 'sensitive'], ['other']]) {
      const input = facts({ closes: ['story:o/r#5'] }, policy, [{ ...openIssue(5), labels }])
      expect(prState(input, now), labels.join()).toEqual(prFacts(input.pr, input.closedIssues, policy, now))
    }
  })

  it('holdsOf gives the same blocker holds as prFacts (docketship#4773)', () => {
    const on = (n: number, state: 'open' | 'closed' | 'unread') => ({ ref: `o/r#${n}`, state })
    const cases = [
      [{ ...openIssue(5), blockedBy: [on(9, 'open'), on(8, 'closed'), on(7, 'unread')] }],
      [{ ...openIssue(5), blockedBy: [on(9, 'closed')] }],
      [{ ...openIssue(5), blockedBy: [on(6, 'open')] }, openIssue(6)],
      [{ ...openIssue(5), blockedBy: [on(9, 'open')] }, { ...openIssue(6), blockedBy: [on(9, 'open')] }],
      [{ ...openIssue(5), blockedBy: [on(9, 'open')], unlistedBlockers: 1 }, { ...openIssue(6), unlistedBlockers: 2 }],
      [{ ...openIssue(5), unlistedBlockers: 0 }],
    ]
    let held = 0
    for (const [i, closedIssues] of cases.entries()) {
      const input = facts({ closes: closedIssues.map((c) => c.key) }, lowRisk(), closedIssues)
      const code = prFacts(input.pr, input.closedIssues, input.policy, now)
      expect(prState(input, now), `case ${i}`).toEqual(code)
      if (code.kind === 'needs-review') held++
    }
    expect(held).toBe(3)
  })

  // docketship#2349: the copy reads afterPr, the review block and the promotion branch as src/core/facts.ts does.
  it('prState gives the same state as prFacts across afterPr, review blocks and promotion branches', () => {
    const block = (sha: string, procedure: string, level: string, done: boolean) => ({ procedure, sha, findings: [{ id: 'f1', level, title: 't', ...(done ? { disposition: { kind: 'fixed' as const } } : {}) }] })
    const reviews = [undefined, null, block('abc123', 'moscow', 'M', false), block('abc123', 'moscow', 'M', true), block('abc123', 'moscow', 'C', false), block('old', 'moscow', 'M', true), block('abc123', 'adversarial', 'high', false)]
    let compared = 0
    for (const afterPr of ['checks', 'ai-review', 'none'] as const)
      for (const review of reviews)
        for (const checks of ['success', 'pending', 'failure', 'none'] as const)
          for (const promotionBranch of [null, 'main'])
            for (const [headRef, baseRef] of [['thread/x', 'develop'], ['develop', 'main'], ['pipecraft-promote/develop-to-main-1.0.0', 'main']]) {
              const policy = lowRisk({ afterPr, promotionBranch, reviewStandard: { procedure: 'moscow', required: ['M', 'S'] } })
              const input = facts({ checks, headRef, baseRef, ...(review === undefined ? {} : { review }) }, policy)
              expect(prState(input, now), JSON.stringify({ afterPr, review, checks, promotionBranch, headRef })).toEqual(prFacts(input.pr, input.closedIssues, policy, now))
              compared += 1
            }
    expect(compared).toBeGreaterThanOrEqual(20)
  })

  it('the stale-status constant equals the one in src/core/facts.ts', () => {
    expect(STALE_PENDING_STATUS_MS).toBe(SRC_STALE_MS)
  })
})
