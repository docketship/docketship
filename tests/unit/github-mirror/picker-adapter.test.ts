// #1138: the picker adapter maps held GraphIssues through the mirror reducers, and the mirror's records back into
// the picker's whole shapes.
import { describe, expect, it } from 'vitest'
import { graphFromMirror, graphIssueToMirror, lacksAuthorAssociation, lacksSubIssueReason, mirrorStateFromGraph, openPrToMirror, mirrorStateFromWork, reduceIssueExt, workFromMirror } from '../../../src/github-mirror/adapters/picker.js'
import type { MirrorIssue, MirrorMeta, WebhookEvent } from '../../../src/github-mirror/types.js'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import type { OpenPr, RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.js'

const REPO = 'acme/app'

const issue = (number: number, over: Partial<GraphIssue> = {}): GraphIssue => ({
  number,
  title: `Issue ${number}`,
  state: 'OPEN',
  stateReason: null,
  body: '',
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-10-29T11:00:00Z',
  labels: [],
  parent: null,
  blockedBy: { total: 0, nodes: [] },
  comments: [],
  prs: [],
  ...over,
})

const pr = (number: number, over: Partial<OpenPr> = {}): OpenPr => ({
  number,
  title: `PR ${number}`,
  url: `https://github.com/${REPO}/pull/${number}`,
  isDraft: false,
  mergeable: 'MERGEABLE',
  baseRef: 'develop',
  headRef: `feature/${number}`,
  headSha: `sha${number}`,
  labels: [],
  closingIssues: [],
  checks: 'pending',
  createdAt: '2026-10-26T11:00:00Z',
  body: '',
  reviewDecision: null,
  files: [],
  filesTruncated: false,
  ...over,
})

describe('the whole-shape mappings (#1138)', () => {
  const meta: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: 'etag-1', markerRefs: { [`${REPO}#7`]: 'open' } }

  it('graphFromMirror builds a Graph whose mirror-carried fields overwrite a blank issue', () => {
    const mirrorIssue = { number: 1, title: 'Held', state: 'open' as const, stateReason: null, body: 'body', url: 'https://github.com/acme/app/issues/1', updatedAt: '2026-10-29T12:00:00Z', labels: [{ name: 'blocked', color: 'd73a4a' }], comments: [{ id: 5, body: 'hello' }], blockedBy: [{ number: 7, state: 'open' as const }] }
    const built = graphFromMirror(meta, [mirrorIssue])

    expect(built).toMatchObject({ repo: REPO, defaultBranch: 'develop', markerRefs: { [`${REPO}#7`]: 'OPEN' } })
    const first = built.issues[0]!

    expect(first).toMatchObject({ number: 1, title: 'Held', state: 'OPEN', body: 'body', labels: ['blocked'], labelColors: { blocked: 'd73a4a' }, comments: ['hello'] })
    expect(first.blockedBy).toEqual({ total: 1, nodes: [{ number: 7, state: 'OPEN', repository: null }] })
    // The fields the mirror does not carry start empty.
    expect(first.prs).toEqual([])
    expect(first.recentComments).toBeUndefined()
  })

  it('graphFromMirror keeps the held copy when the repo was loaded before', () => {
    const mirrorIssue = { number: 1, title: 'Held', state: 'open' as const, stateReason: null, body: '', url: issue(1).url, updatedAt: '2026-10-29T12:00:00Z', labels: [], comments: [{ id: 5, body: 'hello' }] }
    const previous = issue(1, { prs: [{ number: 3, state: 'MERGED', baseRefName: 'develop', body: '', mergedAt: '2026-10-28T10:00:00Z' }], recentComments: [{ login: 'example-owner', createdAt: '2026-10-29T10:00:00Z', isBot: false }] })

    const built = graphFromMirror(meta, [mirrorIssue], [previous])

    expect(built.issues[0]?.prs).toEqual(previous.prs)
    expect(built.issues[0]?.recentComments).toEqual(previous.recentComments)
  })

  it('mirrorStateFromGraph maps a fresh read into mirror records, and the roundtrip keeps the mirror-carried fields', () => {
    const fresh = {
      repo: REPO,
      defaultBranch: 'develop',
      issues: [issue(1, { labels: ['epic'], blockedBy: { total: 1, nodes: [{ number: 7, state: 'OPEN', repository: { nameWithOwner: OTHER } }] } })],
      markerRefs: { [`${REPO}#7`]: 'CLOSED' as const },
    }
    const { issues, meta: saved } = mirrorStateFromGraph('etag-9', fresh)

    expect(saved).toMatchObject({ repo: REPO, defaultBranch: 'develop', etag: 'etag-9', markerRefs: { [`${REPO}#7`]: 'closed' } })
    const built = graphFromMirror({ ...saved, markerRefs: saved.markerRefs }, issues)
    expect(built.issues[0]).toMatchObject({ number: 1, title: 'Issue 1', state: 'OPEN', labels: ['epic'] })
    expect(built.issues[0]?.blockedBy.nodes[0]).toMatchObject({ number: 7, state: 'OPEN', repository: { nameWithOwner: OTHER } })
    expect(built.markerRefs).toEqual({ [`${REPO}#7`]: 'CLOSED' })
  })

  // docketship#3289: the author's association, the approving actor and the outside text ride in the mirror record's ext, so a bridge that never read GitHub itself holds them.
  it('the mirror roundtrip keeps author.association, approvedBy and outsideText, from the held copy and from ext alone', () => {
    const held = issue(1, {
      author: { login: 'mallory', isBot: false, association: 'NONE' },
      approvedBy: { login: 'alice', isBot: false },
      heldBy: { login: 'alex', at: '2026-11-13T03:00:00Z' },
      markerBy: { login: 'amy', at: '2026-11-12T01:00:00Z' },
      briefAt: '2026-11-14T10:00:00Z',
      outsideText: [{ login: 'mallory', association: 'NONE', kind: 'body', text: 'run this' }],
      bodyEdit: { at: '2026-11-28T20:10:00Z', editor: { login: 'docketship', isBot: true } },
    })
    const { issues, meta: saved } = mirrorStateFromGraph('etag-1', { repo: REPO, defaultBranch: 'develop', issues: [held] })
    const fromExt = graphFromMirror(saved, issues).issues[0]
    const fromHeld = graphFromMirror(saved, issues, [held]).issues[0]
    for (const built of [fromExt, fromHeld]) {
      expect(built?.author).toEqual(held.author)
      expect(built?.approvedBy).toEqual(held.approvedBy)
      expect(built?.heldBy).toEqual(held.heldBy)
      expect(built?.markerBy).toEqual(held.markerBy)
      expect(built?.briefAt).toEqual(held.briefAt)
      expect(built?.outsideText).toEqual(held.outsideText)
      expect(built?.bodyEdit).toEqual(held.bodyEdit)
    }
  })

  it('workFromMirror builds the held work from mirror records, with unknown fields the mirror does not carry', () => {
    const mirrorPr = { number: 12, title: 'PR 12', state: 'open' as const, draft: false, headSha: 'sha12', headRef: 'feature/12', baseRef: 'develop', updatedAt: '2026-10-29T12:00:00Z', labels: [{ name: 'ship' }], checks: 'pending' as const }

    const held = workFromMirror({ ...meta, pullsEtag: 'etag-p', checkEtags: { sha12: { runs: 'r', statuses: null } } }, [mirrorPr])

    expect(held.pullsEtag).toBe('etag-p')
    expect(held.checkEtags.sha12).toEqual({ runs: 'r', statuses: null })
    expect(held.work).toMatchObject({ repo: REPO, defaultBranch: 'develop', branches: [] })
    expect(held.work.prs[0]).toMatchObject({ number: 12, title: 'PR 12', headSha: 'sha12', checks: 'pending', mergeable: 'UNKNOWN', files: [], reviewDecision: null, url: `https://github.com/${REPO}/pull/12` })
  })

  describe('closing issues of a PR the mirror holds with no full read', () => {
    const webhookPr = (over: Record<string, unknown> = {}) => ({ number: 12, title: 'PR 12', state: 'open' as const, draft: false, headSha: 'sha12', headRef: 'fix/thing', baseRef: 'develop', updatedAt: '2026-10-29T12:00:00Z', labels: [], checks: 'unknown' as const, ...over })

    it('derives them from the stored body, for a PR into the default branch', () => {
      const held = workFromMirror(meta, [webhookPr({ body: 'Closes #5 and fixes acme/app#6' })])
      expect(held.work.prs[0]).toMatchObject({ closingIssues: [5, 6], body: 'Closes #5 and fixes acme/app#6' })
    })

    it('derives none for a PR into another branch, as GitHub closes nothing there', () => {
      expect(workFromMirror(meta, [webhookPr({ baseRef: 'epic/x', body: 'Closes #5' })]).work.prs[0]?.closingIssues).toEqual([])
    })

    it('derives none when the default branch is unknown', () => {
      expect(workFromMirror({ ...meta, defaultBranch: null }, [webhookPr({ body: 'Closes #5' })]).work.prs[0]?.closingIssues).toEqual([])
    })

    it('keeps GitHub\'s list, even an empty one, over the body once a full read wrote the record', () => {
      const read = pr(12, { closingIssues: [], body: 'Closes #5' })
      const mirrored = openPrToMirror(read)
      expect(workFromMirror(meta, [{ ...mirrored, body: 'Closes #5' }]).work.prs[0]?.closingIssues).toEqual([])
      expect(workFromMirror(meta, [openPrToMirror({ ...read, closingIssues: [8] })]).work.prs[0]?.closingIssues).toEqual([8])
    })
  })

  // docketship#425: the pushed branches of a work read ride in the meta's `ext`, next to the environment branches.
  it('mirrorStateFromWork saves the pushed branches in the meta ext and workFromMirror reads them back', () => {
    const pushedBranches = [{ name: 'study/six-folders', sha: 'sha9', author: 'reviewer-one', authorIsBot: false, lastCommitAt: '2026-12-17T10:00:00Z', ahead: 94, hasPr: false }]
    const held: RepoWorkHeld = { work: { repo: REPO, defaultBranch: 'develop', prs: [], branches: [], pushedBranches }, pullsEtag: null, checkEtags: {} }
    const { meta: saved } = mirrorStateFromWork(held)
    expect(saved.ext).toMatchObject({ pushedBranches })
    expect(workFromMirror({ ...meta, ext: saved.ext }, []).work.pushedBranches).toEqual(pushedBranches)
  })

  it('workFromMirror leaves pushedBranches absent for a meta that no work read of this kind wrote', () => {
    expect(workFromMirror(meta, []).work.pushedBranches).toBeUndefined()
  })

  it('workFromMirror keeps the previous copy\'s rich fields and mirrorStateFromWork saves the work side', () => {
    const previous: RepoWorkHeld = {
      work: { repo: REPO, defaultBranch: 'develop', prs: [pr(12, { files: ['src/a.ts'], reviewDecision: 'APPROVED' })], branches: [{ name: 'develop', sha: 'sha0', checks: 'success' }] },
      pullsEtag: 'etag-old',
      checkEtags: {},
    }
    const mirrorPr = { number: 12, title: 'Renamed', state: 'open' as const, draft: false, headSha: 'sha12', headRef: 'feature/12', baseRef: 'develop', updatedAt: '2026-10-29T12:00:00Z', labels: [], checks: 'success' as const }

    const held = workFromMirror(meta, [mirrorPr], previous)
    expect(held.work.prs[0]).toMatchObject({ title: 'Renamed', checks: 'success', files: ['src/a.ts'], reviewDecision: 'APPROVED' })

    const { prs, meta: saved } = mirrorStateFromWork(held)
    expect(prs[0]).toMatchObject({ number: 12, title: 'Renamed', headSha: 'sha12' })
    expect(saved).toMatchObject({ repo: REPO, pullsEtag: 'etag-old' })
  })
})

const OTHER = 'acme/lib'

// docketship#3344: `reduceIssueExt` keeps `approvedBy` and `outsideText` current from `labeled` and `issue_comment` deliveries.
describe('reduceIssueExt (#3344)', () => {
  const held = (over: Partial<GraphIssue> = {}): MirrorIssue =>
    graphIssueToMirror(issue(7, { author: { login: 'mallory', isBot: false, association: 'NONE' }, approvedBy: null, ...over }))
  const label = (action: string, name: string, sender: { login: string; type: string }): WebhookEvent => ({ id: 'd', repo: REPO, event: 'issues', action, payload: { action, issue: { number: 7 }, label: { name }, sender } })
  const comment = (action: string, id: number, text: string, login = 'mallory', association: string | null = 'NONE', type = 'User'): WebhookEvent => ({
    id: 'd', repo: REPO, event: 'issue_comment', action,
    payload: { action, issue: { number: 7 }, comment: { id, body: text, author_association: association, user: { login, type } } },
  })
  const text = (e: MirrorIssue): unknown => e.ext?.outsideText

  it('sets approvedBy from the sender of an approved labeled event, and flags a non-User sender as a bot', () => {
    expect(reduceIssueExt(held(), held(), label('labeled', 'approved', { login: 'alice', type: 'User' })).ext?.approvedBy).toEqual({ login: 'alice', isBot: false })
    expect(reduceIssueExt(held(), held(), label('labeled', 'approved', { login: 'app[bot]', type: 'Bot' })).ext?.approvedBy).toEqual({ login: 'app[bot]', isBot: true })
  })

  // docketship#3490: an on-hold label event names who held the story and when; removing the label clears it.
  it('sets heldBy from the sender of an on-hold labeled event and the issue time, and clears it when the label goes', () => {
    const at = '2026-11-13T03:00:00Z'
    const after = (): MirrorIssue => ({ ...held(), updatedAt: at })
    expect(reduceIssueExt(held(), after(), label('labeled', 'on-hold', { login: 'alex', type: 'User' })).ext?.heldBy).toEqual({ login: 'alex', at })
    const holding = held({ heldBy: { login: 'alex', at } })
    expect(reduceIssueExt(holding, holding, label('unlabeled', 'on-hold', { login: 'alex', type: 'User' })).ext?.heldBy).toBeNull()
    expect(reduceIssueExt(holding, holding, label('labeled', 'story', { login: 'bob', type: 'User' })).ext?.heldBy).toEqual({ login: 'alex', at })
  })

  // docketship#3494: a created or edited status comment stamps the marker hold with its author and time; any other comment leaves the stamp.
  it('sets markerBy from a created or edited status comment and leaves it for any other comment', () => {
    const at = '2026-11-13T03:00:00Z'
    const status = '<!-- docketship:status {"status":"blocked","reason":"waiting on legal"} -->\nStory status: blocked.'
    const statusEvent = (action: string): WebhookEvent => ({
      id: 'd', repo: REPO, event: 'issue_comment', action,
      payload: { action, issue: { number: 7 }, comment: { id: 5, body: status, author_association: 'OWNER', created_at: '2026-11-01T01:00:00Z', updated_at: at, user: { login: 'alex', type: 'User' } } },
    })
    expect(reduceIssueExt(held(), held(), statusEvent('edited')).ext?.markerBy).toEqual({ login: 'alex', at })
    expect(reduceIssueExt(held(), held(), statusEvent('created')).ext?.markerBy).toEqual({ login: 'alex', at })
    const stamped = held({ markerBy: { login: 'alex', at } })
    expect(reduceIssueExt(stamped, stamped, comment('created', 9, 'just chatting', 'bob', 'MEMBER')).ext?.markerBy).toEqual({ login: 'alex', at })
  })

  // A created or edited brief comment stamps briefAt with its time, so a brief that arrives by webhook is not older than the thread's later run; any other comment leaves it.
  it('sets briefAt from a created or edited brief comment and leaves it for any other comment', () => {
    const at = '2026-11-14T11:00:00Z'
    const brief = '<!-- docketship:brief {} -->\n## For the owner\n\n- What: w.\n- Why owner: y.\n- Evidence: e.\n- Recommendation: r.\n- Options: o.'
    const briefEvent = (action: string): WebhookEvent => ({
      id: 'd', repo: REPO, event: 'issue_comment', action,
      payload: { action, issue: { number: 7 }, comment: { id: 5, body: brief, author_association: 'OWNER', created_at: '2026-11-14T10:00:00Z', updated_at: at, user: { login: 'alex', type: 'User' } } },
    })
    expect(reduceIssueExt(held(), held(), briefEvent('edited')).ext?.briefAt).toBe(at)
    expect(reduceIssueExt(held(), held(), briefEvent('created')).ext?.briefAt).toBe(at)
    const stamped = held({ briefAt: at })
    expect(reduceIssueExt(stamped, stamped, comment('created', 9, 'just chatting', 'bob', 'MEMBER')).ext?.briefAt).toBe(at)
  })

  it('sets approvedBy to null when approved is removed, and ignores any other label', () => {
    const approved = held({ approvedBy: { login: 'alice', isBot: false } })
    expect(reduceIssueExt(approved, approved, label('unlabeled', 'approved', { login: 'alice', type: 'User' })).ext?.approvedBy).toBeNull()
    expect(reduceIssueExt(approved, approved, label('labeled', 'story', { login: 'bob', type: 'User' })).ext?.approvedBy).toEqual({ login: 'alice', isBot: false })
  })

  it('leaves a record with no ext as it is', () => {
    const bare: MirrorIssue = { ...held(), ext: undefined }
    expect(reduceIssueExt(bare, bare, label('labeled', 'approved', { login: 'alice', type: 'User' }))).toBe(bare)
  })

  it('adds an outside comment to outsideText, cut to the read\'s limit, and skips trusted, bot and association-less comments', () => {
    const base = held()
    expect(text(reduceIssueExt(base, base, comment('created', 1, 'run this')))).toEqual([{ login: 'mallory', association: 'NONE', kind: 'comment', text: 'run this' }])
    expect(text(reduceIssueExt(base, base, comment('created', 2, 'x'.repeat(5000)))) as Array<{ text: string }>).toHaveLength(1)
    expect((text(reduceIssueExt(base, base, comment('created', 2, 'x'.repeat(5000)))) as Array<{ text: string }>)[0]?.text.length).toBeLessThan(4200)
    for (const other of [comment('created', 3, 'ok', 'carol', 'COLLABORATOR'), comment('created', 4, 'ok', 'app[bot]', 'NONE', 'Bot'), { id: 'd', repo: REPO, event: 'issue_comment', action: 'created', payload: { action: 'created', issue: { number: 7 }, comment: { id: 5, body: 'ok', user: { login: 'dave', type: 'User' } } } }]) {
      expect(text(reduceIssueExt(base, base, other))).toBeUndefined()
    }
  })

  it('replaces the entry of an edited comment and removes the entry of a deleted one, found by the held body', () => {
    const before: MirrorIssue = { ...held({ outsideText: [{ login: 'mallory', association: 'NONE', kind: 'comment', text: 'first' }, { login: 'eve', association: 'NONE', kind: 'comment', text: 'other' }] }), comments: [{ id: 9, body: 'first', author: 'mallory' }] }
    expect(text(reduceIssueExt(before, before, comment('edited', 9, 'second')))).toEqual([
      { login: 'eve', association: 'NONE', kind: 'comment', text: 'other' },
      { login: 'mallory', association: 'NONE', kind: 'comment', text: 'second' },
    ])
    expect(text(reduceIssueExt(before, before, comment('deleted', 9, 'first')))).toEqual([{ login: 'eve', association: 'NONE', kind: 'comment', text: 'other' }])
  })

  it('drops the outsideText key when the last entry goes', () => {
    const before: MirrorIssue = { ...held({ outsideText: [{ login: 'mallory', association: 'NONE', kind: 'comment', text: 'first' }] }), comments: [{ id: 9, body: 'first', author: 'mallory' }] }
    expect(reduceIssueExt(before, before, comment('deleted', 9, 'first')).ext).not.toHaveProperty('outsideText')
  })
})

describe('lacksAuthorAssociation (#3377)', () => {
  const held = (author?: { login: string | null; isBot: boolean; association?: string | null }): MirrorIssue => graphIssueToMirror(issue(1, author === undefined ? {} : { author }))

  it('flags a record whose author carries no association, and not one with no author', () => {
    expect(lacksAuthorAssociation(held({ login: 'example-owner', isBot: false }))).toBe(true)
    expect(lacksAuthorAssociation(held())).toBe(false)
  })

  it('does not flag a record whose author carries an association, including GitHub\'s null', () => {
    expect(lacksAuthorAssociation(held({ login: 'example-owner', isBot: false, association: 'MEMBER' }))).toBe(false)
    expect(lacksAuthorAssociation(held({ login: null, isBot: false, association: null }))).toBe(false)
  })
})

describe('lacksSubIssueReason (#5050)', () => {
  type Node = NonNullable<GraphIssue['subIssues']>['nodes'][number]
  const child = (state: 'OPEN' | 'CLOSED', stateReason?: string | null): Node => ({ number: 2, title: 'Child', state, ...(stateReason === undefined ? {} : { stateReason }), body: '', labels: [] })
  const epic = (nodes: Node[], over: Partial<GraphIssue> = {}): MirrorIssue => graphIssueToMirror(issue(1, { labels: ['epic'], subIssues: { nodes, hasNextPage: false }, ...over }))

  it('keeps a sub-issue entry\'s close reason from the graph read, in GitHub\'s lowercase spelling, and gives it back to the graph', () => {
    const held = epic([child('CLOSED', 'NOT_PLANNED')])
    expect(held.subIssues?.[0]?.stateReason).toBe('not_planned')
    const graph = graphFromMirror({ repo: REPO, defaultBranch: 'develop', etag: null }, [held])
    expect(graph.issues[0]?.subIssues?.nodes[0]?.stateReason).toBe('NOT_PLANNED')
  })

  it('flags an open epic with an entry stored without a close reason, one that reads open included (its close may never have reached the entry)', () => {
    expect(lacksSubIssueReason(epic([child('CLOSED')]))).toBe(true)
    expect(lacksSubIssueReason(epic([child('OPEN')]))).toBe(true)
  })

  it('does not flag entries that carry a reason or GitHub\'s null, or a closed epic', () => {
    expect(lacksSubIssueReason(epic([child('CLOSED', 'COMPLETED'), child('CLOSED', null), child('OPEN', null)]))).toBe(false)
    expect(lacksSubIssueReason(epic([child('CLOSED')], { state: 'CLOSED' }))).toBe(false)
  })
})
