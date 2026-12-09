// docketship#5082: the data the approved Lessons mockup draws (`reqts/mockups/v2-subpages/lessons.html`): 58 lessons of one repo, 15 active (12 of them promotable) and 43 promoted.
// Two titles name a made-up person and machine, since `tests/` holds no real one.
import type { PageLesson } from '../../src/page/lessons-api.js'

export const MOCKUP_NOW = Date.parse('2026-12-01T12:00:00.000Z')
const REPO = 'docketship/docketship'

export const pageLesson = (n: number, over: Partial<PageLesson> = {}): PageLesson => ({
  id: `L-${n}`, title: `Lesson ${n}`, text: `Lesson ${n}.`, repo: REPO, paths: [], source: { thread: 'dk.3712' }, state: 'active', seen: 1, helped: 0, harmed: 0, supersedes: null, supersededBy: null, retiredWhy: null,
  createdAt: MOCKUP_NOW - 86_400_000, lastUsedAt: null, deadlineAt: null, distinctStories: 0, promotion: null, promoteAfter: { helped: 5, stories: 3 }, ...over,
})

/** The twelve promotable lessons the mockup lists, in the hub's id order, each with its helped count. */
const PROMOTABLE: ReadonlyArray<readonly [number, number, string]> = [
  [8, 17, 'the #3456 thread inserted 14 lines in `automation.ts` and 16 in `present.ts`, and `doc-paths.test.ts` failed on six architecture citations'],
  [24, 11, 'a heredoc overwrote tests/helpers/row-feed.ts, a helper other tests import'],
  [25, 27, 'the hub closed six more stories early because #2612 matched only `story/<N>-` branches'],
  [30, 34, 'three docketship PRs merged on green CI before their last commit was pushed'],
  [31, 31, "Claude built three stories it had just filed without claiming them, and the hub's autostart started a second build of #1927"],
  [39, 23, '#1410 reported "no old runner names remain" from `git grep -E \'\\b\'`, which matches nothing on macOS'],
  [42, 25, '#1511 PATCHed a rate-limit error body over the story record, after a `[ -s file ]` check passed'],
  [46, 36, 'a thread declared #1260 settled while its PR was still open, so Jane merged it by hand'],
  [47, 13, 'a branch switch inside a T3 worktree made every check wait, read as silent'],
  [48, 23, "epic #961 shipped a Won't line that excluded GitHub-derived rows from Redis, with no source"],
  [49, 32, 'a new test read SHARD_HEADSTART_MS, which pr.yml sets for every PR job, and failed only in CI'],
  [51, 15, "a `cd <main checkout> && git checkout` meant for the worktree detached the main checkout's HEAD"],
]

export const MOCKUP_LESSONS: PageLesson[] = [
  ...PROMOTABLE.map(([n, helped, title]) => pageLesson(n, { title, helped, distinctStories: 5 })),
  ...[52, 53, 54].map((n) => pageLesson(n, { helped: 2, distinctStories: 2 })),
  ...Array.from({ length: 43 }, (_, i) => pageLesson(100 + i, {
    state: 'promoted', helped: 9, distinctStories: 4,
    promotion: { pr: { repo: REPO, number: 3000 + i, url: `https://github.com/${REPO}/pull/${3000 + i}` }, rulePath: '.claude/rules/x.md', since: MOCKUP_NOW, outcome: 'merged' },
  })),
]
