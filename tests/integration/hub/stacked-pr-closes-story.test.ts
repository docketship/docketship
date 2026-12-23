// docketship#358: a story whose open PR says `Closes #N` and targets another feature branch (a stacked PR) reads in-review, and autostart does not press Start on it.
// GitHub fills a PR's closing list only for a PR into the default branch, so the stacked PR's `closes` stays empty; the hub reads the body's closing keyword for a PR into any other branch.
// The path under test: mirror records, the same mappers the bridge uses, `createGithubSource`, `deriveRows`, `pickAutostarts`. No `gh` call, no network.
import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import type { LedgerSnapshot } from '../../../src/core/model.js'
import { graphFromMirror, workFromMirror } from '../../../src/github-mirror/adapters/picker.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { createGithubSource } from '../../../packages/hub/src/github-read/github-source.js'
import { pickAutostarts } from '../../helpers/pick-autostarts.js'

const REPO = 'acme/app'
const NOW = new Date('2026-12-23T12:00:00.000Z')
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const STORY = `story:${REPO}#7`

const story: MirrorIssue = {
  number: 7,
  title: 'A ready story',
  state: 'open',
  stateReason: null,
  body: 'A paragraph about the story.\n\n## Done when\n- `test:` it works\n\n## Related\n\n- none found: story related searched the repo paths\n',
  url: `https://github.com/${REPO}/issues/7`,
  updatedAt: '2026-12-20T08:00:00Z',
  createdAt: '2026-12-19T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }],
  comments: [],
  parent: { number: 1, state: 'open', labels: ['epic'] },
}
const epic: MirrorIssue = {
  number: 1,
  title: 'EPIC: the parent',
  state: 'open',
  stateReason: null,
  body: 'Outcome.\n\n## Done when\n- `owner:` it ships\n',
  url: `https://github.com/${REPO}/issues/1`,
  updatedAt: '2026-12-20T08:00:00Z',
  createdAt: '2026-12-01T08:00:00Z',
  labels: [{ name: 'epic', color: '0e8a16' }],
  comments: [],
}

/** An open PR with a complete `ext`, so GitHub's own (empty) closing list is in force: `closingIssues: []` whatever the body says. */
const pr = (body: string, baseRef: string): MirrorPr => ({
  number: 40, title: 'feat: does the work', state: 'open', draft: false, baseRef, headRef: 'story/7-the-work', headSha: 'a'.repeat(40), updatedAt: '2026-12-22T09:00:00Z', labels: [], checks: 'success',
  ext: { url: `https://github.com/${REPO}/pull/40`, mergeable: 'MERGEABLE', closingIssues: [], body, reviewDecision: null, files: [], filesTruncated: false, author: 'dana-dev', authorIsBot: false },
})

function readStory(prs: MirrorPr[]) {
  const graph = graphFromMirror(META, [epic, story])
  const work = workFromMirror(META, prs).work
  const github = createGithubSource({ graphs: () => [{ repo: REPO, graph }], prWork: () => [work], now: () => NOW }).snapshot()
  const ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [] }
  const rows = deriveRows({ github, t3: { threads: [], problem: null }, ledger, policy: { repos: {} } }, NOW).rows
  const row = rows.find((r) => r.key === STORY)
  const picks = pickAutostarts({ rows, issues: github.issues, maxThreads: 4, queued: () => false, now: NOW, policyOf: () => ({ autostart: { max: 3, labels: ['approved'] } }) })
  return { row, picks, kind: row?.state.kind === 'idle' ? row.state.facts.kind : row?.state.kind }
}

describe('a story whose open PR says Closes #N and targets another feature branch (docketship#358)', () => {
  it('reads ready and autostart picks it while no PR names it', () => {
    const { kind, picks } = readStory([])
    expect(kind).toBe('ready')
    expect(picks).toEqual([STORY])
  })

  it('reads in-review, not ready, while a PR into a feature branch says Closes #7', () => {
    const { kind } = readStory([pr('Does the story work.\n\nCloses #7', 'story/6-the-base')])
    expect(kind).toBe('in-review')
  })

  it('sends no launch in one autostart pass over that state', () => {
    const { picks } = readStory([pr('Does the story work.\n\nCloses #7', 'story/6-the-base')])
    expect(picks).toEqual([])
  })

  it('reads ready again, and autostart picks it again, once that PR closes unmerged', () => {
    const { kind, picks } = readStory([])
    expect(kind).toBe('ready')
    expect(picks).toEqual([STORY])
  })

  it('keeps GitHub\'s empty closing list for a PR into the default branch that says Closes #7', () => {
    const { kind } = readStory([pr('Does the story work.\n\nCloses #7', 'develop')])
    expect(kind).toBe('ready')
  })

  it('ignores a closing keyword inside a code block of a stacked PR body', () => {
    const { kind } = readStory([pr('Does the story work.\n\n```\nCloses #7\n```\n', 'story/6-the-base')])
    expect(kind).toBe('ready')
  })

  it('ignores a closing keyword that names a PR in another repo', () => {
    const { kind } = readStory([pr('Does the story work.\n\nCloses other/lib#7', 'story/6-the-base')])
    expect(kind).toBe('ready')
  })
})
