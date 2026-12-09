// docketship#4075 (reqts/lessons.md § Rules and AGENTS.md): the Promote and Retire verbs of a lesson, and what its rule PR's webhook does. Promote opens one PR in the lesson's repo that adds
// `.claude/rules/<slug>.md`, on the hub's `gh` login, because the owner pressed it. A repeated press answers the PR already open. The PR merging makes the lesson `promoted`; closing it unmerged returns
// the lesson to `active`. No timer: the 14-day staleness is the lesson's own deadline, which the rows read.
import { Conflict, NotFound, Unavailable, Unprocessable } from '@feathersjs/errors'
import { deriveStored, PROMOTING_STALE_MS, type LessonPolicy } from '../../../src/core/lesson.ts'
import type { PrRef } from '../../../src/core/model.ts'
import { ruleBranchOf, rulePathOf, ruleText } from '../../../src/core/rule-file.ts'
import type { Lesson, LessonFacts, LessonPromotion, LessonStore } from '../../../src/ports/lesson-store.ts'
import { RunError, type GitHubPort } from '../../../src/ports/types.ts'

const GH_TIMEOUT_MS = 30_000

/** What GitHub answered a failed call. The runner's `message` also holds the whole command line, a PR body included, so only `stderr` is matched. */
const ghAnswered = (error: unknown, answer: RegExp): boolean => error instanceof RunError && answer.test(error.stderr)

interface GhPull {
  number: number
  html_url: string
  state: string
  merged?: boolean
}

/** The `gh api` calls of one repo. `read` answers null for a 404. */
function repoApi(gh: Pick<GitHubPort, 'run'>, repo: string) {
  const call = async <T>(path: string, ...args: string[]): Promise<T> => {
    const { stdout } = await gh.run(['api', `repos/${repo}${path}`, ...args], { timeoutMs: GH_TIMEOUT_MS })
    return JSON.parse(stdout === '' ? 'null' : stdout) as T
  }
  const read = async <T>(path: string): Promise<T | null> => {
    try {
      return await call<T>(path)
    } catch (error) {
      if (ghAnswered(error, /\(HTTP 404\)/)) return null
      throw error
    }
  }
  return { call, read }
}

const prRef = (repo: string, pr: GhPull): PrRef => ({ repo, number: pr.number, url: pr.html_url })

/**
 * Where a lesson's rule PR goes: its base (`develop` when the repo has it, else the default branch), the file it adds and the branch it comes from. A rule another lesson or a person already holds at the
 * plain path, on the base or in an open rule PR, stays; this one takes the path with the lesson id. docketship#4855: a promote thread is given the same three.
 */
export async function planRulePr(gh: Pick<GitHubPort, 'run'>, lesson: Pick<Lesson, 'id' | 'repo' | 'title'>, held: (rulePath: string) => boolean): Promise<{ base: string; developSha: string | undefined; rulePath: string; branch: string }> {
  const { call, read } = repoApi(gh, lesson.repo)
  const develop = await read<{ object: { sha: string } }>('/git/ref/heads/develop')
  const base = develop === null ? (await call<{ default_branch: string }>('')).default_branch : 'develop'
  const plain = rulePathOf(lesson.title)
  const rulePath = held(plain) || (await read(`/contents/${plain}?ref=${base}`)) !== null ? rulePathOf(lesson.title, lesson.id) : plain
  return { base, developSha: develop?.object.sha, rulePath, branch: ruleBranchOf(lesson.title, lesson.id) }
}

export const closeRulePr = (gh: Pick<GitHubPort, 'run'>, pr: PrRef): Promise<unknown> => repoApi(gh, pr.repo).call(`/pulls/${pr.number}`, '-X', 'PATCH', '-f', 'state=closed')

/**
 * The open rule PR of the lesson: the one already open from its branch, or a new one, at the base and path `planRulePr` gives. The lesson's branch is the hub's own, so a branch left by a closed PR or a
 * failed try is reset to the base.
 */
async function openRulePr(gh: Pick<GitHubPort, 'run'>, lesson: Lesson, stories: number, held: (rulePath: string) => boolean): Promise<{ pr: PrRef; rulePath: string }> {
  const { call } = repoApi(gh, lesson.repo)
  const { base, developSha, rulePath, branch } = await planRulePr(gh, lesson, held)
  const baseSha = developSha ?? (await call<{ object: { sha: string } }>(`/git/ref/heads/${base}`)).object.sha
  const [already] = await call<GhPull[]>(`/pulls?head=${lesson.repo.split('/')[0]}:${branch}&state=open`)
  if (already !== undefined) return { pr: prRef(lesson.repo, already), rulePath }
  try {
    await call('/git/refs', '-f', `ref=refs/heads/${branch}`, '-f', `sha=${baseSha}`)
  } catch (error) {
    if (!ghAnswered(error, /Reference already exists/)) throw error
    await call(`/git/refs/heads/${branch}`, '-X', 'PATCH', '-f', `sha=${baseSha}`, '-F', 'force=true')
  }
  const title = `docs(rules): promote lesson ${lesson.id} to a rule`
  await call(`/contents/${rulePath}`, '-X', 'PUT', '-f', `message=${title}`, '-f', `content=${Buffer.from(ruleText(lesson)).toString('base64')}`, '-f', `branch=${branch}`)
  // The lesson's words stay in the file alone: a model wrote them, and a "Closes #7" in a PR body would close that issue at the merge.
  const body = `Adds lesson ${lesson.id} as \`${rulePath}\`. Merged PRs of ${stories} stories carried it with no correction (helped ${lesson.helped}, harmed ${lesson.harmed}). Opened by Promote on the hub; briefs stop carrying ${lesson.id} once this merges.`
  const opened = await call<GhPull>('/pulls', '-f', `title=${title}`, '-f', `head=${branch}`, '-f', `base=${base}`, '-f', `body=${body}`)
  return { pr: prRef(lesson.repo, opened), rulePath }
}

/** What a Promote answers: the lesson as it then stands and its rule PR. */
export interface Promoted {
  lesson: Lesson
  pr: PrRef
  rulePath: string
}

export interface LessonPromotions {
  /** Opens the lesson's rule PR, or answers the one it has. A lesson that is not promotable is a Conflict; a `*` lesson is Unprocessable. */
  promote(id: string): Promise<Promoted>
  /** Retires the lesson with reason `owner`, closing its open rule PR first. A promoted or superseded lesson is a Conflict. */
  retire(id: string): Promise<Lesson>
}

export interface LessonPromotionOptions {
  lessons: LessonStore
  /** The login that writes the rule PR. Absent: Promote, and a Retire that has a PR to close, answer 503. */
  gh?: Pick<GitHubPort, 'run'> | undefined
  now: () => number
  /** The policy of a lesson's repo, the one its row is derived from. */
  policy: (repo: string) => LessonPolicy
}

export function createLessonPromotions(options: LessonPromotionOptions): LessonPromotions {
  const { lessons, now } = options
  /** One verb at a time for each lesson, so two presses open one PR and a Retire never runs inside a Promote. */
  const queued = new Map<string, Promise<unknown>>()
  const inTurn = <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const run = (queued.get(id) ?? Promise.resolve()).then(work, work)
    const tail = run.then(() => undefined, () => undefined)
    queued.set(id, tail)
    void tail.then(() => { if (queued.get(id) === tail) queued.delete(id) })
    return run
  }
  const factsOf = (id: string): LessonFacts => {
    const facts = lessons.facts(id)
    if (facts === undefined) throw new NotFound(`No lesson ${id}`)
    return facts
  }
  const writer = (): Pick<GitHubPort, 'run'> => {
    if (options.gh === undefined) throw new Unavailable('This hub has no GitHub write path configured')
    return options.gh
  }
  const answer = (id: string, promotion: LessonPromotion): Promoted => ({ lesson: factsOf(id).lesson, pr: promotion.pr, rulePath: promotion.rulePath })
  const closePr = (pr: PrRef): Promise<unknown> => closeRulePr(writer(), pr)
  const readPr = (pr: PrRef): Promise<GhPull> => repoApi(writer(), pr.repo).call<GhPull>(`/pulls/${pr.number}`)
  const record = async (id: string, pr: PrRef, rulePath: string): Promise<Promoted> => {
    const since = now()
    if (lessons.promoting(id, { pr, rulePath, since, deadlineAt: since + PROMOTING_STALE_MS }) === undefined) {
      // The curator or a PATCH closed the lesson while GitHub was being written, so its rule must not merge.
      await closePr(pr)
      throw new Conflict(`${id} became ${factsOf(id).lesson.state} while its rule PR was being opened, so the hub closed #${pr.number}`)
    }
    return { lesson: factsOf(id).lesson, pr, rulePath }
  }

  const promoteNow = async (id: string): Promise<Promoted> => {
    let facts = factsOf(id)
    if (facts.lesson.repo === '*') throw new Unprocessable(`${id} is a cross-repo lesson: no repo can hold its rule file, so it stays a lesson`)
    const { promotion } = facts
    if (facts.lesson.state === 'promoted' && promotion !== null) return answer(id, promotion)
    if (facts.lesson.state === 'promoting' && promotion !== null && promotion.outcome === 'open') {
      if (deriveStored(facts, options.policy(facts.lesson.repo), now()).state.kind === 'promoting') return answer(id, promotion)
      // Past the deadline: read the PR itself, so a lost webhook is recorded here and an open PR gets 14 more days.
      const live = await readPr(promotion.pr)
      if (live.state === 'open') return record(id, promotion.pr, promotion.rulePath)
      lessons.prClosed(promotion.pr.repo, promotion.pr.number, live.merged === true)
      if (live.merged === true) return answer(id, promotion)
      facts = factsOf(id)
    }
    if (deriveStored(facts, options.policy(facts.lesson.repo), now()).state.kind !== 'promotable') throw new Conflict(`${id} is ${facts.lesson.state} and not past the promote threshold`)
    const opened = await openRulePr(writer(), facts.lesson, facts.distinctStories, (path) => lessons.rulePathHeld(facts.lesson.repo, path, id))
    return record(id, opened.pr, opened.rulePath)
  }

  const retireNow = async (id: string): Promise<Lesson> => {
    const { lesson, promotion } = factsOf(id)
    if (lesson.state === 'retired') return lesson
    if (lesson.state === 'promoted' || lesson.state === 'superseded') throw new Conflict(`${id} is ${lesson.state}, so there is nothing to retire`)
    if (lesson.state === 'promoting' && promotion !== null && promotion.outcome === 'open') {
      const live = await readPr(promotion.pr)
      if (live.merged === true) {
        // The rule is in the repo and its webhook has not arrived.
        lessons.prClosed(promotion.pr.repo, promotion.pr.number, true)
        throw new Conflict(`#${promotion.pr.number} has merged, so ${id} is promoted and there is nothing to retire`)
      }
      // An open rule PR could still merge, and the merge lane of its repo could merge it, after the lesson is retired.
      if (live.state === 'open') await closePr(promotion.pr)
      lessons.prClosed(promotion.pr.repo, promotion.pr.number, false)
    }
    return lessons.retire(id, { why: 'owner' }) ?? lesson
  }

  return {
    promote: (id) => inTurn(id, () => promoteNow(id)),
    retire: (id) => inTurn(id, () => retireNow(id)),
  }
}
