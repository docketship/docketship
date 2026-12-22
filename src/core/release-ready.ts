// docketship#2956 (reqts/picker-home-redesign.md, piece 6): a project is ready to release when develop is green, no bug is past budget, nothing stops the project,
// and the staging smoke test passed after the last merge. A ready project becomes a `Release` ask in the owner's queue; a held one is a line in the environment panel. Pure: no clock read, no I/O.
import { pastBudget, stopsSomething, type Tier } from './bug-budget.js'
import type { Ask } from './ask.js'
import { ownerName } from './owner.js'

/** The blocker `releaseReady` returns when no merge waits on develop. Callers show nothing for it: no card, no held line. */
export const NOTHING_TO_RELEASE = 'nothing to release'

/** The blockers of a develop head that is not green for want of a result: its checks still run, or it has none. */
export const DEVELOP_CI_RUNNING = 'develop CI is still running'
export const DEVELOP_NO_CI = 'develop has no CI checks'

/** The release class on the owner-only list: the same class the answer pass gives a `develop -> main` question. */
const RELEASE_CLASS = 'production-merge'

export interface ReleaseInput {
  /** The develop head's checks all passed. */
  ciGreen: boolean
  /** Why a head that is not green has no failed check: checks still run, or none exist. Absent: a check failed. */
  ciGap?: 'running' | 'none' | undefined
  /** Open bugs past their time budget. */
  bugsPastBudget: number
  /** Open bugs in a tier that stops a project or everything (`stops-project`, `stops-all`). */
  stopsProject: number
  /** The staging smoke test passed on a run that started after the last merge into develop, or the repo defines no smoke test. */
  smokePassedAfterLastMerge: boolean
  /** Merges on develop that main does not hold. */
  mergesAhead: number
}

export type ReleaseVerdict = { ready: true } | { ready: false; blocker: string }

/** The first failing check names the blocker. Nothing ahead of main reads as {@link NOTHING_TO_RELEASE}, whatever the checks say. */
export function releaseReady(input: ReleaseInput): ReleaseVerdict {
  if (input.mergesAhead <= 0) return { ready: false, blocker: NOTHING_TO_RELEASE }
  if (!input.ciGreen) return { ready: false, blocker: input.ciGap === 'running' ? DEVELOP_CI_RUNNING : input.ciGap === 'none' ? DEVELOP_NO_CI : 'develop CI is not green' }
  if (input.bugsPastBudget > 0) return { ready: false, blocker: 'bug past budget' }
  if (input.stopsProject > 0) return { ready: false, blocker: 'a bug stops the project' }
  if (!input.smokePassedAfterLastMerge) return { ready: false, blocker: 'staging smoke test has not passed since the last merge' }
  return { ready: true }
}

/** One open bug as the release check reads it. */
interface ReleaseBug {
  tier: Tier | null
  createdAt: string
}

/** What a release source reports for one repo. The hub reads bugs from its own mirror and the rest from GitHub. */
export interface ReleaseFacts {
  repo: string
  ciGreen: boolean
  ciGap?: ReleaseInput['ciGap']
  smokePassedAfterLastMerge: boolean
  mergesAhead: number
  /** When the repo last released (ISO), or null when it never has. */
  lastReleaseAt: string | null
  /** One line per merge waiting on develop, newest first: the drafted changelog. */
  changelog: readonly string[]
  /** The develop-to-production compare page. */
  compareUrl: string
  /** The develop head. A `Not yet` holds until this changes. */
  headSha: string
  /** The repo's open bugs. */
  bugs: readonly ReleaseBug[]
}

const DAY_MS = 86_400_000
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** The inputs of {@link releaseReady}: bugs past budget and bugs that stop the project are counted from the repo's open bugs. */
export function releaseInputOf(facts: ReleaseFacts, now: number): ReleaseInput {
  return {
    ciGreen: facts.ciGreen,
    ...(facts.ciGap === undefined ? {} : { ciGap: facts.ciGap }),
    bugsPastBudget: facts.bugs.filter((bug) => pastBudget(bug, now)).length,
    stopsProject: facts.bugs.filter((bug) => bug.tier !== null && stopsSomething(bug.tier)).length,
    smokePassedAfterLastMerge: facts.smokePassedAfterLastMerge,
    mergesAhead: facts.mergesAhead,
  }
}

/** The `Release` ask for a ready repo: merges waiting, days since the last release and the four checks as the reason, the drafted changelog and compare page as evidence. */
export function releaseAsk(facts: ReleaseFacts, now: number): Ask {
  const since = facts.lastReleaseAt === null ? 'no release yet' : `${plural(Math.max(0, Math.floor((now - Date.parse(facts.lastReleaseAt)) / DAY_MS)), 'day')} since the last release`
  const checks = 'develop CI green, no bug past budget, nothing stops the project, staging smoke test passed after the last merge'
  return {
    class: RELEASE_CLASS,
    question: `Release ${facts.repo} to production?`,
    why: `${plural(facts.mergesAhead, 'merge')} waiting, ${since}. Checks: ${checks}.`,
    blocks: [],
    options: [
      {
        label: 'Release',
        pros: `Ships ${plural(facts.mergesAhead, 'merge')}. Drafted changelog:\n${facts.changelog.map((line) => `- ${line}`).join('\n')}`,
        cons: 'Opens the promotion PR. ' + ownerName() + ' still merges it.',
        evidence: [facts.compareUrl],
      },
      { label: 'Not yet', pros: 'The question returns after the next merge into develop.', cons: 'The merges keep waiting on develop.', evidence: [] },
    ],
    pick: 'Release',
  }
}
