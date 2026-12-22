// docketship#4091: the Linear spike reads one team into `IssueFacts` at the HTTP boundary, and reqts/policy-guards.md
// `## Tracker gaps` names each field the adapter could not fill.
import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { linearTracker } from '../../src/adapters/linear-tracker.js'
import { storyKeyOf, type IssueFacts } from '../../src/core/model.js'
import { heldForUntrustedAuthor, trustedAuthorsOf, untrustedTextOf } from '../../src/core/trust.js'
import { normalizeIssueBody } from '../../src/core/issue-body.js'
import { acceptedItemComment, ownerDoneWhenItems } from '../../src/core/review-items.js'
import { parseGithubRepo, parseTracker } from '../../src/producer/picker/tracker.js'

const fixture = (): { pages: any[] } => JSON.parse(readFileSync(new URL('../fixtures/linear/team-eng.json', import.meta.url), 'utf8'))

interface Sent {
  url: string
  method: string
  headers: Record<string, string>
  body: { query: string; variables: Record<string, unknown> }
}

/** A `fetch` that answers each call with the next body, and keeps what it was sent. */
function replay(bodies: unknown[], status = 200) {
  const sent: Sent[] = []
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    sent.push({ url: String(url), method: init?.method ?? 'GET', headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify(bodies[sent.length - 1]), { status })
  }
  return { sent, fetch }
}

const tracker = (fetch: typeof globalThis.fetch) => linearTracker({ team: 'ENG', apiKey: 'test-key', fetch })

/** docketship#4199: the same read with the team mapped to a code repo and a GitHub login lookup that answers from a table. */
const mappedTracker = (fetch: typeof globalThis.fetch, logins: Record<string, string>, asked: string[] = []) =>
  linearTracker({ team: 'ENG', repo: 'acme/app', apiKey: 'test-key', fetch, githubLogin: async (id) => { asked.push(id); return logins[id] ?? null } })
const readMapped = async (logins: Record<string, string> = { '1001': 'alice' }): Promise<IssueFacts[]> => (await mappedTracker(replay(fixture().pages).fetch, logins).listIssues(null)).issues
const readFixture = async (): Promise<IssueFacts[]> => (await tracker(replay(fixture().pages).fetch).listIssues(null)).issues

describe('linearTracker.listIssues', () => {
  it('maps the 10 issues of one team to IssueFacts', async () => {
    const issues = await readFixture()
    expect(issues).toHaveLength(10)
    await expect(`${JSON.stringify(issues, null, 2)}\n`).toMatchFileSnapshot('../fixtures/linear/team-eng.issue-facts.json')
  })

  it('posts a query with the key, follows the page cursor and returns the newest updatedAt as its cursor', async () => {
    const { sent, fetch } = replay(fixture().pages)
    const { cursor } = await tracker(fetch).listIssues(null)
    expect(sent.map((s) => [s.url, s.method, s.headers.Authorization])).toEqual(Array(2).fill(['https://api.linear.app/graphql', 'POST', 'test-key']))
    expect(sent.map((s) => s.body.variables)).toEqual([
      { team: 'ENG', filter: { team: { key: { eq: 'ENG' } } }, after: null },
      { team: 'ENG', filter: { team: { key: { eq: 'ENG' } } }, after: 'cursor-1' },
    ])
    expect(sent[0]?.body.query).not.toMatch(/\bmutation\b/)
    expect(cursor).toBe('2026-11-20T09:00:00.000Z')
  })

  it('asks only for issues updated after the cursor, and keeps the cursor when none did', async () => {
    const empty = { data: { teams: { nodes: [{ key: 'ENG' }] }, issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }
    const { sent, fetch } = replay([empty])
    await expect(tracker(fetch).listIssues('2026-11-20T09:00:00.000Z')).resolves.toEqual({ issues: [], cursor: '2026-11-20T09:00:00.000Z' })
    expect(sent[0]?.body.variables.filter).toEqual({ team: { key: { eq: 'ENG' } }, updatedAt: { gt: '2026-11-20T09:00:00.000Z' } })
  })

  const byNumber = async (number: number): Promise<IssueFacts> => (await readFixture()).find((issue) => issue.number === number)!

  it('says on every epic that its ## Stories check was not run, so a healthy epic does not read as unread', async () => {
    await expect(byNumber(1)).resolves.toMatchObject({ parked: [], epicChildren: { problems: ['the ## Stories check was not run on a Linear epic'] } })
    await expect(byNumber(2)).resolves.not.toHaveProperty('epicChildren')
  })

  it('writes an author with no login, so the untrusted-author hold applies to every Linear issue', async () => {
    const issues = await readFixture()
    expect(issues.map((issue) => issue.author)).toEqual(issues.map((issue) => ({ login: null, isBot: issue.number === 8, association: null })))
    expect(heldForUntrustedAuthor(await byNumber(2), [])).toBe(true)
  })

  // docketship#308: the same parkedAnswered fact the GitHub reader sets, so a thread's stale owner wait does not outrank an answered `## Parked` section here either.
  it('sets parkedAnswered on an issue whose ## Parked bullets all carry an Answer child, and on no other', async () => {
    const pages = fixture().pages
    const set = (number: number, description: string): void => {
      for (const page of pages) for (const node of page.data.issues.nodes) if (node.number === number) node.description = description
    }
    set(2, '## Done when\n\n- test: a reload keeps the cart\n\n## Parked\n\n- Which cart store?\n  - Answer: local storage\n')
    set(6, '## Done when\n\n- test: a queued order posts once\n\n## Parked\n\n- Which cart store?\n  - Answer: local storage\n- Which region?\n')
    const issues = (await tracker(replay(pages).fetch).listIssues(null)).issues
    expect(issues.find((issue) => issue.number === 2)?.parkedAnswered).toBe(true)
    expect(issues.filter((issue) => issue.number !== 2).filter((issue) => issue.parkedAnswered !== undefined)).toEqual([])
  })

  it('reads the owner inputs and the ask facts from the description', async () => {
    // Issue 10 holds an `**Answer:**` comment for STRIPE_KEY (docketship#4200), so its input reads answered.
    await expect(byNumber(10)).resolves.toMatchObject({ ownerInputs: [{ text: 'STRIPE_KEY: the live key', answered: true }] })
    await expect(byNumber(2)).resolves.toMatchObject({ askFacts: { doneWhen: [{ tag: 'test', text: 'a reload keeps the cart', kind: 'build' }] } })
  })

  it('reports a canceled or duplicate blocker as dropped, as the GitHub classifier does', async () => {
    const page = fixture().pages[1]
    const [issue] = page.data.issues.nodes
    issue.inverseRelations.nodes = ['canceled', 'duplicate'].map((type, i) => ({ type: 'blocks', issue: { number: 4 + i, team: { key: 'ENG' }, state: { type } } }))
    const [facts] = (await tracker(replay([page]).fetch).listIssues(null)).issues
    expect(facts?.dataFindings).toEqual([{ code: 'dropped-blocker', text: 'depends on dropped ENG-4' }, { code: 'dropped-blocker', text: 'depends on dropped ENG-5' }])
  })

  it('fails on GraphQL errors sent with status 200 beside partial data', async () => {
    const page = fixture().pages[1]
    await expect(tracker(replay([{ ...page, errors: [{ message: 'complexity limit' }] }]).fetch).listIssues(null)).rejects.toThrow('Linear answered 200: complexity limit')
  })

  it('reports a cut-off blocker list and sub-issue list on the issue', async () => {
    const page = fixture().pages[1]
    const [first] = page.data.issues.nodes
    first.inverseRelations.pageInfo.hasNextPage = true
    first.children.pageInfo.hasNextPage = true
    const [issue] = (await tracker(replay([page]).fetch).listIssues(null)).issues
    expect(issue?.dataFindings.map((f) => f.code)).toEqual(['blocker-overflow'])
    expect(issue?.epicChildren).toEqual({ problems: ['sub-issue list is incomplete'] })
  })

  it('fails on a cut-off label list, since a missing on-hold label would start a held story', async () => {
    const page = fixture().pages[1]
    page.data.issues.nodes[0].labels.pageInfo.hasNextPage = true
    await expect(tracker(replay([page]).fetch).listIssues(null)).rejects.toThrow('ENG-7 has more labels than one page holds')
  })

  it('fails on a team key Linear does not have, rather than reading it as an empty team', async () => {
    const none = { data: { teams: { nodes: [] }, issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }
    await expect(tracker(replay([none]).fetch).listIssues(null)).rejects.toThrow('Linear has no team with key ENG')
  })

  it('fails with the message Linear sends, and with the status when there is none', async () => {
    const refused = { errors: [{ message: 'Authentication required, not authenticated' }] }
    await expect(tracker(replay([refused], 401).fetch).listIssues(null)).rejects.toThrow('Linear answered 401: Authentication required, not authenticated')
    await expect(tracker(replay([{}], 503).fetch).listIssues(null)).rejects.toThrow('Linear answered 503')
  })

  it('fails when a page says more follow and gives no cursor', async () => {
    const page = fixture().pages[0]
    page.data.issues.pageInfo.endCursor = null
    await expect(tracker(replay([page]).fetch).listIssues(null)).rejects.toThrow('no cursor')
  })
})

describe('parseTracker', () => {
  it('reads a Linear team line', () => {
    expect(parseTracker('linear ENG')).toEqual({ kind: 'linear', id: 'ENG' })
  })

  it("gives a github line today's parseGithubRepo result", () => {
    for (const line of ['github o/r', 'github  o/r ', 'github ', 'github', 'local', '', null]) {
      const repo = parseGithubRepo(line)
      expect(parseTracker(line), String(line)).toEqual(repo === null ? null : { kind: 'github', id: repo })
    }
    expect(parseTracker('github o/r')).toEqual({ kind: 'github', id: 'o/r' })
  })

  it('reads the code repo a Linear team maps to, and no repo from a line that names none', () => {
    expect(parseTracker('linear ENG acme/app')).toEqual({ kind: 'linear', id: 'ENG', repo: 'acme/app' })
    expect(parseTracker('linear  ENG   acme/app ')).toEqual({ kind: 'linear', id: 'ENG', repo: 'acme/app' })
    expect(parseTracker('linear ENG')).not.toHaveProperty('repo')
  })

  it('reads a Linear line whose repo is not owner/repo, or that has a third word, as no tracker', () => {
    for (const line of ['linear ENG app', 'linear ENG acme/', 'linear ENG /app', 'linear ENG a/b/c', 'linear ENG acme/app extra']) expect(parseTracker(line), line).toBeNull()
  })

  it('reads no kind it does not know and no empty team', () => {
    for (const line of ['linear ', 'linear', 'jira ENG']) expect(parseTracker(line), line).toBeNull()
  })
})

describe('a Linear team mapped to a code repo (docketship#4199)', () => {
  it('writes the mapped repo as IssueFacts.repo on every issue and every epic', async () => {
    const issues = await readMapped()
    expect(issues).toHaveLength(10)
    expect(new Set(issues.map((issue) => issue.repo))).toEqual(new Set(['acme/app']))
  })

  it('keeps each key off the GitHub key of the same number, so a PR on acme/app#7 cannot join ENG-7', async () => {
    const issues = await readMapped()
    const seven = issues.find((issue) => issue.number === 7)!
    expect(seven.key).toBe('story:linear.app/eng#7')
    expect(seven.key).not.toBe(storyKeyOf('acme/app', 7))
    expect(issues.map((issue) => issue.key).filter((key) => key.includes('acme/app'))).toEqual([])
    expect(new Set(issues.map((issue) => issue.key)).size).toBe(10)
  })

  it('keeps the epic and blocker keys and refs in the same Linear form as the issue key', async () => {
    const issues = await readMapped()
    const refs = issues.flatMap((issue) => [...issue.blockedBy.map((b) => b.ref), ...issue.children.map((c) => c.ref), ...(issue.epic === null ? [] : [issue.epic])])
    expect(refs.length).toBeGreaterThan(0)
    expect(refs.filter((ref) => ref.includes('acme/app'))).toEqual([])
  })

  it('writes the unmapped spike repo when the tracker line names none', async () => {
    expect((await readFixtureRepos()).size).toBe(1)
    expect([...(await readFixtureRepos())]).toEqual(['linear.app/eng'])
  })

  it('rejects a repo that is not owner/repo, since it would join a PR to a path no GitHub repo has', () => {
    for (const repo of ['app', 'acme/', 'a/b/c', '']) expect(() => linearTracker({ team: 'ENG', repo, apiKey: 'k', fetch: replay([]).fetch }), repo).toThrow('owner/repo')
  })
})

const readFixtureRepos = async (): Promise<Set<string>> => new Set((await readFixture()).map((issue) => issue.repo))

describe('a Linear writer mapped to a GitHub login (docketship#4199)', () => {
  const byNumber = async (number: number, logins?: Record<string, string>): Promise<IssueFacts> => (await readMapped(logins)).find((issue) => issue.number === number)!
  const github = (login: string): Pick<IssueFacts, 'author' | 'approvedBy' | 'labels' | 'repo'> => ({ author: { login, isBot: false, association: 'NONE' }, labels: [], repo: 'acme/app' })

  it('asks Linear for the creator\'s linked GitHub user id', async () => {
    const { sent, fetch } = replay(fixture().pages)
    await mappedTracker(fetch, {}).listIssues(null)
    expect(sent[0]?.body.query).toMatch(/creator \{[^}]*\bgitHubUserId\b/)
  })

  it('writes the login GitHub gives for the linked account, with no association', async () => {
    await expect(byNumber(2)).resolves.toMatchObject({ author: { login: 'alice', isBot: false, association: null } })
  })

  it('looks each GitHub user id up once per read', async () => {
    const asked: string[] = []
    await mappedTracker(replay(fixture().pages).fetch, { '1001': 'alice' }, asked).listIssues(null)
    expect(asked).toEqual(['1001'])
  })

  it('passes the trusted_authors check a GitHub writer with that login passes', async () => {
    const linear = await byNumber(2)
    for (const trusted of [[], ['alice'], ['ALICE'], ['bob']]) {
      expect(heldForUntrustedAuthor(linear, trusted), trusted.join()).toBe(heldForUntrustedAuthor(github('alice'), trusted))
    }
    expect(heldForUntrustedAuthor(linear, ['alice'])).toBe(false)
    expect(heldForUntrustedAuthor(linear, [])).toBe(true)
  })

  it('reads the writer as the repo owner when the linked login is the mapped repo\'s owner', async () => {
    expect(heldForUntrustedAuthor(await byNumber(2, { '1001': 'acme' }), [])).toBe(false)
  })

  it('reads a writer with no linked GitHub account as untrusted, whoever trusted_authors lists', async () => {
    const unlinked = await byNumber(3)
    expect(unlinked.author).toEqual({ login: null, isBot: false, association: null })
    expect(heldForUntrustedAuthor(unlinked, ['alice', 'acme'])).toBe(true)
    expect(heldForUntrustedAuthor(unlinked, trustedAuthorsOf({ trustedAuthors: ['alice'], risk: 'low' }))).toBe(true)
  })

  it('reads a linked account GitHub has no user for as untrusted', async () => {
    const issue = await byNumber(2, {})
    expect(issue.author?.login).toBeNull()
    expect(heldForUntrustedAuthor(issue, ['alice'])).toBe(true)
  })

  it('leaves the bot author as it was, with no lookup', async () => {
    const asked: string[] = []
    const issues = (await mappedTracker(replay(fixture().pages).fetch, { '1001': 'alice' }, asked).listIssues(null)).issues
    expect(issues.find((issue) => issue.number === 8)?.author).toEqual({ login: null, isBot: true, association: null })
  })

  it('fails the read when the login lookup fails, so a trusted writer is not silently read as untrusted', async () => {
    const lookup = linearTracker({ team: 'ENG', apiKey: 'k', fetch: replay(fixture().pages).fetch, githubLogin: async () => { throw new Error('GitHub answered 503') } })
    await expect(lookup.listIssues(null)).rejects.toThrow('GitHub answered 503')
  })

  it('writes no login when the tracker is given no lookup', async () => {
    expect((await readFixture()).map((issue) => issue.author?.login)).toEqual(Array(10).fill(null))
  })
})

// The fields as of the spike. A field added to IssueFacts later is outside the spike and fails nothing here.
const FILLED: Array<keyof IssueFacts> = ['key', 'repo', 'kind', 'title', 'url', 'state', 'createdAt', 'updatedAt', 'closedAt', 'labels', 'blockedBy', 'hasDoneWhen', 'askFacts']
/** docketship#4200: the facts the issue's comments hold, which the adapter reads. */
const FROM_COMMENTS: Array<keyof IssueFacts> = ['marker', 'brief', 'report', 'reproPosted', 'openOwnerItems', 'recentComments', 'outsideText']
const PARTIAL: Array<keyof IssueFacts> = ['number', 'stateReason', 'parked', 'answered', 'epic', 'epicChildren', 'dataFindings', 'children', 'author', 'ownerInputs', 'markerRefs', 'markerBy', 'run']
const UNFILLED: Array<keyof IssueFacts> = ['lint', 'questions', 'reviewItems', 'closingPrs', 'assignees', 'approvedBy', 'heldBy']

describe('the spike gap list', () => {
  const specUrl = new URL('../../reqts/policy-guards.md', import.meta.url)
  const hasSpec = existsSync(specUrl)
  const section = hasSpec ? (/^## Tracker gaps\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(readFileSync(specUrl, 'utf8'))?.[1] ?? '') : ''

  /** The fields in the first column of the table under `heading`. */
  const rows = (heading: string): string[] =>
    (section.split(heading)[1]?.split('\n\n')[1] ?? '').split('\n').flatMap((row) => [...(row.split('|')[1] ?? '').matchAll(/`(\w+)`/g)].map((match) => match[1]!)).filter((name) => name !== 'IssueFacts')

  it.skipIf(!hasSpec)('names every field the adapter could not fill, or filled in part, in its own table', () => {
    expect(rows('Unfilled (').sort()).toEqual([...UNFILLED].sort())
    expect(rows('Filled in part:').sort()).toEqual([...PARTIAL].sort())
    expect(rows('Filled from comments').sort()).toEqual([...FROM_COMMENTS].sort())
  })

  it('lists as unfilled only fields the adapter leaves absent or empty', async () => {
    const values = (await readFixture()).flatMap((issue) => UNFILLED.map((field) => [field, issue[field]] as const))
    expect(values.filter(([, value]) => value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0))).toEqual([])
  })

  it('covers every field the adapter writes', async () => {
    const written = new Set((await readFixture()).flatMap((issue) => Object.keys(issue)))
    expect([...written].filter((field) => ![...FILLED, ...FROM_COMMENTS, ...PARTIAL, ...UNFILLED].includes(field as keyof IssueFacts))).toEqual([])
  })
})

describe('what a Linear issue\'s comments hold (docketship#4200)', () => {
  const byNumber = async (number: number, logins: Record<string, string> = { '1001': 'alice' }): Promise<IssueFacts> => (await readMapped(logins)).find((issue) => issue.number === number)!
  /** The fixture's pages with `edit` applied to the issue `number`, read through the mapped tracker. */
  const readEdited = async (number: number, edit: (issue: any) => void): Promise<IssueFacts> => {
    const { pages } = fixture()
    for (const page of pages) for (const issue of page.data.issues.nodes) if (issue.number === number) edit(issue)
    return (await mappedTracker(replay(pages).fetch, { '1001': 'alice' }).listIssues(null)).issues.find((issue) => issue.number === number)!
  }

  it('reads the newest docketship:status comment as marker, with the states of the issues it names', async () => {
    const issue = await byNumber(7)
    expect(issue.marker).toEqual({ status: 'blocked', rawStatus: 'blocked', reason: 'WAITING ON eng#6', until: null, confirmedAt: '2026-11-11T08:00:00.000Z', refs: ['linear.app/eng#6', 'linear.app/eng#3', 'acme/app#9'] })
    // ENG-6 is open and ENG-3 completed in the same read; acme/app#9 is a GitHub issue this read does not hold.
    expect(issue.markerRefs).toEqual([{ ref: 'linear.app/eng#6', state: 'open' }, { ref: 'linear.app/eng#3', state: 'closed' }, { ref: 'acme/app#9', state: 'unread' }])
  })

  it('reads no marker from an issue with no status comment, and no refs from a marker that is not blocked', async () => {
    const quiet = await byNumber(9)
    expect(quiet).toMatchObject({ marker: null, markerRefs: [] })
    expect(quiet).not.toHaveProperty('markerBy')
    const ready = await readEdited(7, (issue) => { issue.comments.nodes[1].body = '<!-- docketship:status {"status":"ready"} -->\nStory status: ready.' })
    expect(ready).toMatchObject({ marker: { status: 'ready' }, markerRefs: [] })
  })

  it('stamps the marker with its writer\'s GitHub login and the time of its last edit', async () => {
    await expect(byNumber(7)).resolves.toMatchObject({ markerBy: { login: 'alice', at: '2026-11-12T08:00:00.000Z' } })
    await expect(byNumber(7, {})).resolves.toMatchObject({ markerBy: { login: null, at: '2026-11-12T08:00:00.000Z' } })
  })

  it('reads the newest comment time and the newest three writers, oldest first, with a bot marked', async () => {
    await expect(byNumber(7)).resolves.toMatchObject({
      recentComments: [
        { login: 'alice', createdAt: '2026-11-10T10:00:00.000Z', isBot: false },
        { login: 'alice', createdAt: '2026-11-11T08:00:00.000Z', isBot: false },
        { login: null, createdAt: '2026-11-13T08:00:00.000Z', isBot: false },
      ],
    })
    await expect(byNumber(6)).resolves.toMatchObject({ recentComments: [{ login: 'alice', isBot: false }, { login: null, isBot: true }] })
    await expect(byNumber(3)).resolves.toMatchObject({ recentComments: [] })
  })

  it('reads the same facts when Linear sends the comments newest first', async () => {
    const forward = await byNumber(7)
    const reversed = await readEdited(7, (issue) => issue.comments.nodes.reverse())
    expect(reversed).toEqual(forward)
  })

  it('reads the newest brief comment, stamped with its last edit', async () => {
    await expect(byNumber(7)).resolves.toMatchObject({ brief: { head: 'abc1234', at: '2026-11-10T11:00:00.000Z', parts: { what: 'How long does a queued order live?', recommendation: '24 hours.' } } })
    expect(await byNumber(2)).not.toHaveProperty('brief')
  })

  it('reads the newest run comment with no PR state, so a step that waits on a merge stays closed', async () => {
    await expect(byNumber(6)).resolves.toMatchObject({ run: { step: { command: 'pnpm run migrate', when: { kind: 'after-merge', pr: 12, base: 'develop' } }, prState: null } })
    expect(await byNumber(7)).not.toHaveProperty('run')
  })

  it('reads a docketship_report block from a comment, a bot\'s included', async () => {
    await expect(byNumber(6)).resolves.toMatchObject({ report: { state: 'waiting', waitsOn: 'checks', ref: null, text: null } })
    await expect(byNumber(7)).resolves.toMatchObject({ report: null })
  })

  it('reads a **Repro:** comment as reproPosted', async () => {
    await expect(byNumber(5)).resolves.toMatchObject({ reproPosted: true })
    await expect(byNumber(2)).resolves.toMatchObject({ reproPosted: false })
  })

  it('adds a **Parked:** comment to the parked questions after the body bullets', async () => {
    await expect(byNumber(7)).resolves.toMatchObject({ parked: ['How long does a queued order live?', 'Does an offline order keep its price?'] })
    const answered = await readEdited(7, (issue) => issue.comments.nodes.push({ body: 'Seven days.', createdAt: '2026-11-14T08:00:00.000Z', editedAt: null, user: { id: 'user-1', gitHubUserId: '1001' }, botActor: null, externalUser: null }))
    expect(answered.parked).toEqual(['How long does a queued order live?'])
  })

  it('reads an **Answer:** comment as the answer to an owner input', async () => {
    await expect(byNumber(10)).resolves.toMatchObject({ ownerInputs: [{ text: 'STRIPE_KEY: the live key', answered: true }] })
  })

  it('counts an owner: Done-when item with no accepted comment, and reads no review items without a merged PR', async () => {
    const body = '## Done when\n\n- `owner:` the owner opens the settings page and sees the card\n'
    const open = await readEdited(9, (issue) => { issue.description = body })
    expect(open).toMatchObject({ openOwnerItems: 1, reviewItems: [] })
    const text = ownerDoneWhenItems(normalizeIssueBody(body))[0]!.text
    const accepted = await readEdited(9, (issue) => {
      issue.description = body
      issue.comments.nodes.push({ body: acceptedItemComment(text), createdAt: '2026-11-14T08:00:00.000Z', editedAt: null, user: { id: 'user-1', gitHubUserId: '1001' }, botActor: null, externalUser: null })
    })
    expect(accepted).toMatchObject({ openOwnerItems: 0, reviewItems: [] })
    await expect(byNumber(9)).resolves.toMatchObject({ openOwnerItems: 0 })
  })

  it('leaves the answered list to the body, as the GitHub read does', async () => {
    const withComment = await readEdited(7, (issue) => issue.comments.nodes.push({ body: '## Answered\n\n- How long does a queued order live? Seven days.', createdAt: '2026-11-14T08:00:00.000Z', editedAt: null, user: { id: 'user-1', gitHubUserId: '1001' }, botActor: null, externalUser: null }))
    expect(withComment.answered).toEqual((await byNumber(7)).answered)
  })

  it('asks for each comment\'s body, times, writer, bot and external writer', async () => {
    const { sent, fetch } = replay(fixture().pages)
    await tracker(fetch).listIssues(null)
    expect(sent[0]?.body.query).toMatch(/comments\(first: \d+\) \{[\s\S]*body[\s\S]*createdAt[\s\S]*editedAt[\s\S]*user \{[^}]*gitHubUserId[^}]*\}[\s\S]*botActor[\s\S]*externalUser/)
    expect(sent[0]?.body.query).not.toMatch(/\bmutation\b/)
  })

  it('fails on a cut-off comment list, since a missing status comment would read the story under an older status', async () => {
    const page = fixture().pages[1]
    page.data.issues.nodes[0].comments.pageInfo.hasNextPage = true
    await expect(tracker(replay([page]).fetch).listIssues(null)).rejects.toThrow('ENG-7 has more comments than one page holds')
  })

  it('looks a commenter\'s GitHub id up once, with the creator\'s', async () => {
    const asked: string[] = []
    const { pages } = fixture()
    pages[1].data.issues.nodes[0].comments.nodes[0].user = { id: 'user-3', gitHubUserId: '1003' }
    await mappedTracker(replay(pages).fetch, { '1001': 'alice', '1003': 'carol' }, asked).listIssues(null)
    expect([...asked].sort()).toEqual(['1001', '1003'])
  })
})

describe('outsideText of a Linear issue (docketship#4200)', () => {
  const byNumber = async (number: number, logins: Record<string, string> = { '1001': 'alice' }): Promise<IssueFacts> => (await readMapped(logins)).find((issue) => issue.number === number)!

  it('lists the body of a writer with no linked GitHub account, with no login and no association', async () => {
    const issue = await byNumber(3)
    expect(issue.outsideText).toEqual([{ login: null, association: null, kind: 'body', text: '## Done when\n\n- test: the banner renders\n' }])
    expect(untrustedTextOf(issue, ['alice', 'acme'])).toHaveLength(1)
  })

  it('lists a comment from a writer with no linked account, and from an external user, and leaves a bot out', async () => {
    const issue = await byNumber(2)
    expect(issue.outsideText?.map((t) => [t.kind, t.login, t.text.slice(0, 20)])).toEqual([['body', 'alice', '## Done when\n\n- test'], ['comment', null, 'Saved locally on rel']])
    expect(issue.outsideText?.some((t) => t.text.includes('Linear linked'))).toBe(false)
  })

  it('carries the linked login, so trusted_authors and the repo owner can clear it downstream', async () => {
    const issue = await byNumber(7)
    expect(issue.outsideText?.map((t) => [t.kind, t.login])).toEqual([['body', 'alice'], ['comment', 'alice'], ['comment', 'alice'], ['comment', null]])
    expect(untrustedTextOf(issue, [])).toHaveLength(4)
    expect(untrustedTextOf(issue, ['alice']).map((t) => t.login)).toEqual([null])
    expect(untrustedTextOf(await byNumber(7, { '1001': 'acme' }), []).map((t) => t.login)).toEqual([null])
  })

  it('lists every writer when the read has no GitHub lookup', async () => {
    const issue = (await readFixture()).find((i) => i.number === 7)!
    expect(issue.outsideText?.every((t) => t.login === null)).toBe(true)
    expect(untrustedTextOf(issue, ['alice', 'acme'])).toHaveLength(4)
  })

  it('cuts a long comment at the length the GitHub read cuts it', async () => {
    const { pages } = fixture()
    pages[1].data.issues.nodes[0].comments.nodes[0].body = 'x'.repeat(5000)
    const issue = (await mappedTracker(replay(pages).fetch, {}).listIssues(null)).issues.find((i) => i.number === 7)!
    const long = issue.outsideText!.find((t) => t.kind === 'comment')!
    expect(long.text.length).toBeLessThan(4200)
    expect(long.text).toContain('[cut at 4000 characters')
  })

  it('has no outsideText on an issue whose only writer is a bot and whose body is empty', async () => {
    const { pages } = fixture()
    const issue = pages[1].data.issues.nodes[0]
    issue.description = null
    issue.comments.nodes = [{ body: 'Linear linked this issue.', createdAt: '2026-11-09T09:00:00.000Z', editedAt: null, user: null, botActor: { id: 'bot-1' }, externalUser: null }]
    const facts = (await mappedTracker(replay(pages).fetch, {}).listIssues(null)).issues.find((i) => i.number === 7)!
    expect(facts).not.toHaveProperty('outsideText')
  })
})
