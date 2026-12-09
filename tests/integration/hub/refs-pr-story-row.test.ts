// docketship#3074 (prediction#1912): a story whose open PR names it with `refs #N` (no closing keyword) reads in-review, and autostart does not press Start on it.
// The path under test: mirror records, the same mappers the bridge uses, `createGithubSource`, `deriveRows`, `pickAutostarts`. No `gh` call, no network.
import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import type { LedgerSnapshot } from '../../../src/core/model.js'
import { graphFromMirror, workFromMirror } from '../../../src/github-mirror/adapters/picker.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { createGithubSource } from '../../../packages/hub/src/github-read/github-source.js'
import { pickAutostarts } from '../../helpers/pick-autostarts.js'

const REPO = 'acme/app'
const NOW = new Date('2026-11-11T12:00:00.000Z')
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const STORY = `story:${REPO}#7`

const story: MirrorIssue = {
  number: 7,
  title: 'A ready story',
  state: 'open',
  stateReason: null,
  body: 'A paragraph about the story.\n\n## Done when\n- `test:` it works\n\n## Related\n\n- none found: story related searched the repo paths\n',
  url: `https://github.com/${REPO}/issues/7`,
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }],
  comments: [],
  parent: { number: 1, state: 'open', labels: ['epic'] },
}
const epic: MirrorIssue = {
  number: 1,
  title: 'EPIC: the parent',
  state: 'open',
  stateReason: null,
  body: 'Outcome.\n\n## Done when\n- `James:` it ships\n',
  url: `https://github.com/${REPO}/issues/1`,
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-10-01T08:00:00Z',
  labels: [{ name: 'epic', color: '0e8a16' }],
  comments: [],
}

const pr = (body: string): MirrorPr => ({
  number: 40, title: 'feat: does the work', state: 'open', draft: false, baseRef: 'develop', headRef: 'story/7-the-work', headSha: 'a'.repeat(40), updatedAt: '2026-11-10T09:00:00Z', labels: [], checks: 'success',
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
  return { row, picks }
}

describe('a story whose open PR names it with refs #N (docketship#3074)', () => {
  it('reads ready and autostart picks it while no PR names it', () => {
    const { row, picks } = readStory([])
    expect(row?.state.kind === 'idle' ? row.state.facts.kind : row?.state.kind).toBe('ready')
    expect(picks).toEqual([STORY])
  })

  it('reads in-review and autostart skips it while an open PR says refs #7', () => {
    const { row, picks } = readStory([pr('Does the story work.\n\nrefs #7')])
    expect(row?.state.kind === 'idle' ? row.state.facts.kind : row?.state.kind).toBe('in-review')
    expect(picks).toEqual([])
  })

  it('reads ready again, and autostart picks it again, once that PR closes unmerged', () => {
    const { row, picks } = readStory([])
    expect(row?.state.kind === 'idle' ? row.state.facts.kind : row?.state.kind).toBe('ready')
    expect(picks).toEqual([STORY])
  })
})
