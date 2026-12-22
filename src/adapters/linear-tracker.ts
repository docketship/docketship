// docketship#4091 spike: reads one Linear team into `IssueFacts` and writes nothing to Linear. reqts/policy-guards.md `## Tracker gaps`
// names each field this adapter leaves absent, empty or approximate. docketship#4200 reads each issue's comments, for the facts a comment holds. No product code calls it yet.
import { z } from 'zod'
import { hasDoneWhenSection } from '../core/done-when-items.js'
import { parseBriefComment } from '../core/brief.js'
import { epicKeyOf, storyKeyOf, type IssueFacts, type IssueRef, type Marker } from '../core/model.js'
import { ownerInputFacts } from '../core/owner-inputs.js'
import { storyAskFacts } from '../core/story-ask.js'
import { cutUntrusted } from '../core/trust.js'
import type { TrackerPort } from '../ports/tracker.js'
import { parseStatusComment } from '../producer/common/status-comment.js'
import { answeredEntries, parkedQuestions, unacceptedReviewItems } from '../producer/issue-graph/classify.js'
import { parkedAllAnswered } from '../core/parked-bullets.js'
import { briefOf, markerOf, REPRO_HEADER, reportOf, runOf } from '../producer/issue-graph/comment-facts.js'
import { blockerRefsOf } from '../producer/issue-graph/marker-refs.js'
import { isRepoName } from '../producer/picker/tracker.js'

const ENDPOINT = 'https://api.linear.app/graphql'

// Linear checks a query against its schema before it checks the key, so a query that names a wrong field is refused with no key at all.
const QUERY = `query TeamIssues($team: String!, $filter: IssueFilter!, $after: String) {
  teams(filter: { key: { eq: $team } }) { nodes { key } }
  issues(filter: $filter, first: 25, after: $after, orderBy: updatedAt) {
    pageInfo { hasNextPage endCursor }
    nodes {
      number title url description createdAt updatedAt completedAt canceledAt autoClosedAt
      team { key }
      state { type }
      creator { id gitHubUserId }
      botActor { id }
      labels(first: 20) { nodes { name } pageInfo { hasNextPage } }
      parent { number team { key } labels(first: 1, filter: { name: { eq: "epic" } }) { nodes { name } } }
      children(first: 25) { nodes { number team { key } state { type } } pageInfo { hasNextPage } }
      comments(first: 50) { nodes { body createdAt editedAt user { id gitHubUserId } botActor { id } externalUser { id } } pageInfo { hasNextPage } }
      inverseRelations(first: 20) { nodes { type issue { number team { key } state { type } } } pageInfo { hasNextPage } }
    }
  }
}`

const page = <T extends z.ZodType>(node: T) => z.object({ nodes: z.array(node), pageInfo: z.object({ hasNextPage: z.boolean() }) })
const Team = z.object({ key: z.string() })
const Label = z.object({ name: z.string() })
const Linked = z.object({ id: z.string(), gitHubUserId: z.string().nullable() })
const Comment = z.object({
  body: z.string(),
  createdAt: z.string(),
  editedAt: z.string().nullable(),
  user: Linked.nullable(),
  botActor: z.object({ id: z.string().nullable() }).nullable(),
  externalUser: z.object({ id: z.string().nullable() }).nullable(),
})
const Related = z.object({ number: z.number(), team: Team, state: z.object({ type: z.string() }) })
const Issue = Related.extend({
  title: z.string(),
  url: z.string(),
  description: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
  canceledAt: z.string().nullable(),
  autoClosedAt: z.string().nullable(),
  labels: page(Label),
  creator: Linked.nullable(),
  comments: page(Comment),
  botActor: z.object({ id: z.string().nullable() }).nullable(),
  parent: z.object({ number: z.number(), team: Team, labels: z.object({ nodes: z.array(Label) }) }).nullable(),
  children: page(Related),
  inverseRelations: page(z.object({ type: z.string(), issue: Related })),
})
const Answer = z.object({
  teams: z.object({ nodes: z.array(Team) }),
  issues: z.object({ pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }), nodes: z.array(Issue) }),
})
const Errors = z.object({ errors: z.array(z.object({ message: z.string() })) })

/** The workflow state types that close an issue, each with the GitHub `stateReason` core reads. */
const CLOSED_AS: Record<string, string> = { completed: 'COMPLETED', canceled: 'NOT_PLANNED', duplicate: 'DUPLICATE' }

/** Blocker state types GitHub would close as `NOT_PLANNED` or `DUPLICATE`: the blocked story is held, not started. */
const DROPPED = new Set(['canceled', 'duplicate'])

// The GitHub `## Stories` check lives in the hub. A problem here keeps an unchecked epic from reading as verified.
const STORIES_NOT_CHECKED = 'the ## Stories check was not run on a Linear epic'

// A GitHub owner name cannot hold a dot, so this ref can never name a real GitHub repository. It heads every Linear key, blocker ref and epic ref (docketship#4199:
// `IssueFacts.repo` is the mapped code repo, and a key built from it would equal the key of a GitHub issue with the same number).
const repoOf = (team: { key: string }): string => `linear.app/${team.key.toLowerCase()}`

/** The GitHub login of a Linear writer's linked account; null for no writer, no linked account, or an id GitHub has no user for. */
const loginOf = (user: z.infer<typeof Linked> | null, mapping: Mapping): string | null => (user?.gitHubUserId == null ? null : (mapping.logins.get(user.gitHubUserId) ?? null))

/** A comment a Linear app wrote: a bot actor with no user. Linear has no `__typename` to tell it by. */
const isBotComment = (comment: z.infer<typeof Comment>): boolean => comment.user === null && comment.botActor !== null

const refOf = (issue: z.infer<typeof Related>): IssueRef => ({ ref: `${repoOf(issue.team)}#${issue.number}`, state: issue.state.type in CLOSED_AS ? 'closed' : 'open' })

/** What `factsOf` needs from outside one issue: the code repo the team maps to, each writer's GitHub login (null for no linked account), and the state of every issue this read holds, by ref. */
interface Mapping {
  repo: string | null
  logins: ReadonlyMap<string, string | null>
  states: ReadonlyMap<string, 'open' | 'closed'>
}

/**
 * The issues a `blocked` status comment names. Linear holds only this read's issues: a ref to one of them reads its state, and any other ref (a GitHub issue, or a Linear issue the cursor left out)
 * is `unread`, as GitHub reads a ref its lookup has not filled.
 */
function markerRefsOf(marker: Marker | null, tracked: string, states: Mapping['states']): IssueRef[] {
  if (marker === null || marker.status !== 'blocked') return []
  return blockerRefsOf(marker, tracked).map((ref): IssueRef => ({ ref: ref.key, state: states.get(ref.key) ?? 'unread' }))
}

/** The text of every writer the brief quotes as untrusted: the body's creator and each comment but a Linear app's. `association` stays null, so the policy's `trusted_authors` and the repo owner decide downstream (`untrustedTextOf`). */
function outsideTextOf(body: string, creator: z.infer<typeof Linked> | null, comments: readonly z.infer<typeof Comment>[], mapping: Mapping): NonNullable<IssueFacts['outsideText']> {
  const out: NonNullable<IssueFacts['outsideText']> = []
  if (body.trim() !== '') out.push({ login: loginOf(creator, mapping), association: null, kind: 'body', text: cutUntrusted(body) })
  for (const comment of comments) if (!isBotComment(comment)) out.push({ login: loginOf(comment.user, mapping), association: null, kind: 'comment', text: cutUntrusted(comment.body) })
  return out
}

function factsOf(issue: z.infer<typeof Issue>, mapping: Mapping): IssueFacts {
  const tracked = repoOf(issue.team)
  const name = `${issue.team.key}-${issue.number}`
  // A dropped `on-hold` or `needs-decision` label would read a held story as ready.
  if (issue.labels.pageInfo.hasNextPage) throw new Error(`${name} has more labels than one page holds`)
  // A dropped status comment would read the story under an older status, and a dropped **Answer:** comment would leave an owner input open.
  if (issue.comments.pageInfo.hasNextPage) throw new Error(`${name} has more comments than one page holds`)
  const labels = issue.labels.nodes.map((label) => label.name)
  const epic = labels.includes('epic')
  const closedAs = CLOSED_AS[issue.state.type]
  const closed = closedAs !== undefined
  const body = issue.description ?? ''
  // Linear sends comments in no order the reader may rely on; every reader below takes the newest, so sort oldest first as GitHub's comment list is.
  const comments = [...issue.comments.nodes].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
  const texts = comments.map((comment) => comment.body)
  const openOwner = closed ? [] : unacceptedReviewItems({ body, comments: texts })
  const marker = markerOf(body, texts)
  // A status write edits its comment in place, so the last edit stands for the write; Linear names no editor, so the comment's writer stands for it.
  const statusComment = comments.filter((comment) => parseStatusComment(comment.body) !== null).at(-1)
  const markerBy = statusComment === undefined || parseStatusComment(statusComment.body)?.kind !== 'valid' ? undefined : { login: loginOf(statusComment.user, mapping), at: statusComment.editedAt ?? statusComment.createdAt }
  const briefComment = comments.filter((comment) => parseBriefComment(comment.body) !== null).at(-1)
  const outsideText = outsideTextOf(body, issue.creator, comments, mapping)
  const quiet = epic || closed
  const answered = quiet ? [] : answeredEntries(body)
  const parent = issue.parent !== null && issue.parent.labels.nodes.length > 0 ? issue.parent : null
  const blockers = issue.inverseRelations.nodes.filter((relation) => relation.type === 'blocks').map((relation) => relation.issue)
  const problems = [...(epic ? [STORIES_NOT_CHECKED] : []), ...(issue.children.pageInfo.hasNextPage ? ['sub-issue list is incomplete'] : [])]
  const findings: IssueFacts['dataFindings'] = blockers.filter((blocker) => DROPPED.has(blocker.state.type)).map((blocker) => ({ code: 'dropped-blocker', text: `depends on dropped ${blocker.team.key}-${blocker.number}` }))
  if (issue.inverseRelations.pageInfo.hasNextPage) findings.push({ code: 'blocker-overflow', text: `${name} has more relations than one page holds, so a blocker can be missing` })
  const askFacts = quiet ? null : storyAskFacts(body)
  return {
    key: epic ? epicKeyOf(tracked, issue.number) : storyKeyOf(tracked, issue.number),
    repo: mapping.repo ?? tracked,
    number: issue.number,
    kind: epic ? 'epic' : 'story',
    title: issue.title,
    url: issue.url,
    state: closed ? 'closed' : 'open',
    stateReason: closedAs ?? null,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    closedAt: closed ? (issue.completedAt ?? issue.canceledAt ?? issue.autoClosedAt) : null,
    labels,
    marker,
    ...(markerBy === undefined ? {} : { markerBy }),
    blockedBy: blockers.map(refOf),
    markerRefs: markerRefsOf(marker, tracked, mapping.states),
    hasDoneWhen: hasDoneWhenSection(body),
    lint: [],
    parked: quiet ? [] : (parkedQuestions({ body, comments: texts }) ?? []),
    ...(answered.length === 0 ? {} : { answered }),
    // docketship#308: the same fact the GitHub reader sets, so an answered `## Parked` section outranks a thread's stale owner wait here too.
    ...(!quiet && parkedQuestions({ body, comments: texts }) === null && parkedAllAnswered(body) ? { parkedAnswered: true as const } : {}),
    questions: [],
    // A review item needs a merged PR, and Linear reads no PR.
    reviewItems: [],
    reproPosted: texts.some((text) => REPRO_HEADER.test(text)),
    report: reportOf(body, texts),
    ...briefOf(texts, briefComment === undefined ? undefined : (briefComment.editedAt ?? briefComment.createdAt)),
    // No PR is read, so a step that waits on a merge has no PR state and its gate stays closed.
    ...runOf(texts, [], tracked, undefined),
    openOwnerItems: openOwner.length,
    ...(openOwner.length === 0 ? {} : { openOwnerItemTexts: openOwner.map((item) => item.text) }),
    recentComments: comments.slice(-3).map((comment) => ({ login: loginOf(comment.user, mapping), createdAt: comment.createdAt, isBot: isBotComment(comment) })),
    ...(outsideText.length === 0 ? {} : { outsideText }),
    children: issue.children.nodes.map(refOf),
    ...(problems.length === 0 ? {} : { epicChildren: { problems } }),
    ...(quiet ? {} : ownerInputFacts(body, texts)),
    ...(askFacts === null ? {} : { askFacts }),
    // Policy trust compares GitHub logins. The login is the one GitHub gives the creator's linked account; no linked account, or no lookup, leaves it null. A null login and a null
    // association read as untrusted; leaving `author` out would pass every writer. Linear has no association, so only `trusted_authors` and the repo owner can trust a writer.
    author: { login: loginOf(issue.creator, mapping), isBot: issue.creator === null && issue.botActor !== null, association: null },
    epic: !epic && parent !== null ? epicKeyOf(repoOf(parent.team), parent.number) : null,
    dataFindings: findings,
    closingPrs: [],
  }
}

/**
 * `team` is a Linear team key (`ENG`); `apiKey` is a personal API key, which Linear takes with no `Bearer`.
 * `repo` is the `owner/repo` the team's issues belong to (the tracker line's second word, `parseTracker`); left out, `IssueFacts.repo` is `linear.app/<team>`, which no PR joins.
 * `githubLogin` turns a `User.gitHubUserId` into a login (GitHub's `GET /user/<id>`), null when no such user exists; left out, every writer has no login. It runs once per id per read, and a throw fails the read.
 */
export function linearTracker({ team, repo = null, apiKey, fetch, githubLogin }: { team: string; repo?: string | null; apiKey: string; fetch: typeof globalThis.fetch; githubLogin?: (gitHubUserId: string) => Promise<string | null> }): TrackerPort {
  if (repo !== null && !isRepoName(repo)) throw new Error(`Linear team ${team} maps to ${JSON.stringify(repo)}, which is not owner/repo`)
  const read = async (variables: Record<string, unknown>): Promise<z.infer<typeof Answer>> => {
    const response = await fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: apiKey }, body: JSON.stringify({ query: QUERY, variables }) })
    const json: unknown = await response.json().catch(() => null)
    const errors = Errors.safeParse(json)
    if (errors.success || !response.ok) throw new Error([`Linear answered ${response.status}`, ...(errors.success ? errors.data.errors.map((error) => error.message) : [])].join(': '))
    return z.object({ data: Answer }).parse(json).data
  }
  return {
    async listIssues(sinceCursor) {
      const filter = { team: { key: { eq: team } }, ...(sinceCursor === null ? {} : { updatedAt: { gt: sinceCursor } }) }
      const raws: z.infer<typeof Issue>[] = []
      let after: string | null = null
      for (;;) {
        const answer: z.infer<typeof Answer> = await read({ team, filter, after })
        // An unknown team key filters to no issues, which would read as an empty team.
        if (answer.teams.nodes.length === 0) throw new Error(`Linear has no team with key ${team}`)
        raws.push(...answer.issues.nodes)
        const { hasNextPage, endCursor } = answer.issues.pageInfo
        if (!hasNextPage) break
        if (endCursor === null) throw new Error('Linear says more issues follow and sends no cursor')
        after = endCursor
      }
      // One lookup per GitHub user id per read, over every creator and commenter.
      const logins = new Map<string, string | null>()
      for (const issue of raws) {
        for (const user of [issue.creator, ...issue.comments.nodes.map((comment) => comment.user)]) {
          const id = user?.gitHubUserId
          if (id != null && githubLogin !== undefined && !logins.has(id)) logins.set(id, await githubLogin(id))
        }
      }
      // A status comment's refs resolve against the issues of this read, so every page is read first.
      const states = new Map(raws.map((issue): [string, 'open' | 'closed'] => [`${repoOf(issue.team)}#${issue.number}`, issue.state.type in CLOSED_AS ? 'closed' : 'open']))
      const issues = raws.map((issue) => factsOf(issue, { repo, logins, states }))
      const cursor = issues.reduce<string | null>((newest, issue) => (newest === null || issue.updatedAt > newest ? issue.updatedAt : newest), sinceCursor)
      return { issues, cursor }
    },
  }
}
