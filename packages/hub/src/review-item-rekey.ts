// docketship#4451: an `owner:` item accepted before #4337 is keyed by its whole tail, so a body write after the item un-accepts it. These reads find such items, and `postAcceptance` records each
// under the key of its current text. The fold calls this before its PATCH; `lesson compact --closed` calls it on every closed story, including one an earlier write already un-accepted.
import { normalizeIssueBody } from '../../../src/core/issue-body.ts'
import { acceptedItemComment, bodyMarkerKeys, isReviewItemAccepted, oldKeyAcceptedItems, ownerDoneWhenItems, reviewItemKey, stripAcceptedMarkerLines } from '../../../src/core/review-items.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'

type Gh = Pick<GitHubPort, 'run'>

const PAGE = 100
const HISTORY_QUERY = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){userContentEdits(first:100){nodes{diff}}}}}'

/** The review items of an issue body, as every reader of accepted markers extracts them. */
export const reviewItemsOf = (body: string) => ownerDoneWhenItems(normalizeIssueBody(stripAcceptedMarkerLines(body)))

async function readComments(gh: Gh, repo: string, number: number): Promise<string[]> {
  const all: string[] = []
  for (let page = 1; ; page += 1) {
    const read = JSON.parse((await gh.run(['api', `repos/${repo}/issues/${number}/comments?per_page=${PAGE}&page=${page}`], { repo })).stdout) as Array<{ body?: string | null }>
    all.push(...read.map((comment) => comment.body ?? ''))
    if (read.length < PAGE) return all
  }
}

/** The bodies the issue has held, from GitHub's edit history (its `diff` field is the whole body at that edit). */
async function readBodyHistory(gh: Gh, repo: string, number: number): Promise<string[]> {
  const [owner, name] = repo.split('/') as [string, string]
  const reply = JSON.parse((await gh.run(['api', 'graphql', '-f', `query=${HISTORY_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`], { repo })).stdout) as {
    data: { repository: { issue: { userContentEdits: { nodes: Array<{ diff: string | null }> } } } }
  }
  return reply.data.repository.issue.userContentEdits.nodes.flatMap((node) => node.diff ?? [])
}

export async function postAcceptance(gh: Gh, repo: string, number: number, text: string): Promise<void> {
  await gh.run(['api', `repos/${repo}/issues/${number}/comments`, '-f', `body=${acceptedItemComment(text)}`], { repo })
}

/** Before a fold writes `body` over: records under the new key each item accepted only under an old one. Throws when a comment cannot be read or posted, so the caller writes no body. */
export async function rekeyBeforeFold(gh: Gh, repo: string, number: number, body: string): Promise<void> {
  const items = reviewItemsOf(body)
  if (items.length === 0) return
  for (const text of oldKeyAcceptedItems(items, body, await readComments(gh, repo, number))) await postAcceptance(gh, repo, number, text)
}

export interface RekeyPlan {
  /** The item texts to post a new-key accept comment for. */
  rekey: string[]
  /** Body markers on a story with an un-accepted item that no revision of the body explains. */
  untraced: number
}

/** What a closed story needs. A body marker holds no text, so one that keys nothing in today's body is looked up in the edit history: the item it keyed there is re-keyed when its text is unchanged. */
export async function planRekey(gh: Gh, repo: string, number: number, body: string, commented: boolean): Promise<RekeyPlan> {
  const items = reviewItemsOf(body)
  const markers = bodyMarkerKeys(body)
  if (items.length === 0 || (!commented && markers.length === 0)) return { rekey: [], untraced: 0 }
  const comments = commented ? await readComments(gh, repo, number) : []
  const rekey = oldKeyAcceptedItems(items, body, comments)
  const keysOf = (item: ReturnType<typeof reviewItemsOf>[number]): string[] => [reviewItemKey(item.text), reviewItemKey(item.legacyText ?? item.text)]
  const orphans = markers.filter((key) => !items.some((item) => keysOf(item).includes(key)))
  const open = new Set(items.filter((item) => !isReviewItemAccepted(body, item, comments) && !rekey.includes(item.text)).map((item) => item.text))
  if (orphans.length === 0 || open.size === 0) return { rekey, untraced: 0 }
  const history = (await readBodyHistory(gh, repo, number)).flatMap(reviewItemsOf)
  let untraced = 0
  for (const key of orphans) {
    const keyed = history.find((item) => keysOf(item).includes(key))
    if (keyed === undefined) untraced += 1
    else if (open.delete(keyed.text)) rekey.push(keyed.text)
  }
  return { rekey, untraced }
}
