// reqts/parallel-attempts.md, "Design" (docketship#4101): each attempt is a normal launch under its own subject, `attempt:<owner>/<repo>#<N>/a<i>`, and its launch record's
// `args.attempt` names the group, branch and model. The group is read from those records, so it has no store of its own. Pure.
import { z } from 'zod'
import type { LaunchRecord, SubjectKey, Work } from './model.js'
import type { AttemptGroup } from './attempt-group.js'

export const MIN_ATTEMPTS = 2
export const MAX_ATTEMPTS = 4

const ATTEMPT_SUBJECT = /^attempt:(.+#\d+)\/a\d+$/

/**
 * The branch and worktree directory of attempt `index` in group `generation`: the story's own names, with `-a<index>`. Generation 1 adds nothing; a later group adds `-g<generation>`
 * before it (`story/7-slug-g2-a1`), so the branch still ends in `-a<index>` and `storyNumberOfBranch` still reads the story from it (docketship#4211).
 */
export const attemptNames = (story: { branch: string; dirName: string }, index: number, generation = 1): { branch: string; dirName: string } => {
  const tag = generation <= 1 ? '' : `-g${generation}`
  return { branch: `${story.branch}${tag}-a${index}`, dirName: `${story.dirName}${tag}-a${index}` }
}

export const attemptSubject = (story: SubjectKey, index: number): SubjectKey => `attempt:${story.slice('story:'.length)}/a${index}`

export const isAttemptSubject = (subject: SubjectKey): boolean => ATTEMPT_SUBJECT.test(subject)

/** The attempt index an attempt subject ends in (`attempt:o/r#7/a2` is 2); null for any other subject. */
export function attemptIndexOfSubject(subject: SubjectKey): number | null {
  const match = /^attempt:.+#\d+\/a(\d+)$/.exec(subject)
  return match === null ? null : Number(match[1])
}

/** The story an attempt subject belongs to; any other subject comes back unchanged. Every reader that asks which story a thread spends from or works on reads it through this. */
export function storyOfSubject(subject: SubjectKey): SubjectKey {
  const match = ATTEMPT_SUBJECT.exec(subject)
  return match === null ? subject : `story:${match[1]}`
}

const AttemptLaunchSchema = z.object({
  group: z.string().min(1),
  story: z.string().min(1),
  index: z.number().int().min(1).max(MAX_ATTEMPTS),
  count: z.number().int().min(MIN_ATTEMPTS).max(MAX_ATTEMPTS),
  startedAt: z.string().min(1),
  model: z.string().min(1),
  // docketship#4673: the provider instance the attempt launched on; a record written before it names none, and a relaunch then picks among the instances that list the model.
  instanceId: z.string().min(1).optional(),
  branch: z.string().min(1),
  // docketship#4211: which group of the story this attempt belongs to; a record written before it names none, which reads as generation 1.
  generation: z.number().int().min(1).optional(),
  // docketship#4103: set on the kept attempt's launch record when the owner presses Keep this one. It is the group's one stored decision: the group reads `kept` from it.
  keptAt: z.string().min(1).optional(),
  // docketship#4213: set on every attempt's launch record when a budget refusal stops a running group. The group reads `abandoned` from any one of them.
  abandoned: z.object({ at: z.string().min(1), reason: z.enum(['budget']) }).optional(),
})
/** What an attempt's launch record holds under `args.attempt`. */
export type AttemptLaunch = z.infer<typeof AttemptLaunchSchema>

const ArgsSchema = z.object({ attempt: AttemptLaunchSchema })

/** The attempt a launch record names, or null for any other launch. */
export function attemptOf(record: Pick<LaunchRecord, 'subjectKey' | 'args'>): AttemptLaunch | null {
  if (!isAttemptSubject(record.subjectKey)) return null
  const parsed = ArgsSchema.safeParse(record.args)
  return parsed.success ? parsed.data.attempt : null
}

/**
 * The lowest group generation whose branches no earlier attempt of `story` was launched on, read from the launch records (a failed attempt's record names its branch too). A group
 * started on a branch that exists would begin on an older attempt's commits, so a second group takes the next generation instead of the first group's `-a1` to `-aN`.
 */
export function attemptGeneration(story: SubjectKey, storyNames: { branch: string; dirName: string }, count: number, launches: readonly LaunchRecord[]): number {
  const used = new Set(launches.flatMap((launch) => {
    const attempt = attemptOf(launch)
    return attempt === null || attempt.story !== story ? [] : [attempt.branch]
  }))
  const indexes = Array.from({ length: count }, (_, i) => i + 1)
  for (let generation = 1; ; generation += 1) {
    if (!indexes.some((index) => used.has(attemptNames(storyNames, index, generation).branch))) return generation
  }
}

export interface AttemptMember {
  launch: LaunchRecord
  attempt: AttemptLaunch
}

/**
 * The group that governs the story row: the attempts of the newest group among `launches`, in index order. Null when the story has none, or when a plain Start of the story
 * itself is newer than the group: that thread is then the story's current one. `launches` are the records that count for `story` (`launchSubjects`).
 */
export function currentGroup(story: SubjectKey, launches: readonly LaunchRecord[]): { startedAt: string; members: AttemptMember[] } | null {
  const all = launches.flatMap((launch) => {
    const attempt = attemptOf(launch)
    return attempt === null || attempt.story !== story ? [] : [{ launch, attempt }]
  })
  if (all.length === 0) return null
  const newest = all.reduce((a, b) => (Date.parse(b.attempt.startedAt) > Date.parse(a.attempt.startedAt) ? b : a)).attempt
  if (launches.some((l) => l.subjectKey === story && l.kind === 'start' && Date.parse(l.createdAt) > Date.parse(newest.startedAt))) return null
  // docketship#4212: a quota relaunch writes a second launch record under the same attempt subject, group and index; the newest record of an index is that attempt's thread.
  const newestOf = new Map<number, AttemptMember>()
  for (const m of all) {
    if (m.attempt.group !== newest.group) continue
    const held = newestOf.get(m.attempt.index)
    if (held === undefined || Date.parse(m.launch.createdAt) >= Date.parse(held.launch.createdAt)) newestOf.set(m.attempt.index, m)
  }
  const members = [...newestOf.values()].sort((a, b) => a.attempt.index - b.attempt.index)
  return { startedAt: newest.startedAt, members }
}

/** Which Work a running group's story row shows: `working` if any attempt works, else the busiest. */
const BUSIEST: Record<Work['kind'], number> = { working: 0, delegating: 1, starting: 2, asking: 3, stalled: 4, unknown: 5, ended: 6, failed: 7, none: 8 }

/** The story row's Work for a group (reqts/parallel-attempts.md, "Effect on the story row's existing states"). A kept group shows the kept attempt's Work. */
export function groupWork(group: AttemptGroup): Work {
  switch (group.kind) {
    case 'running':
      return group.attempts.map((a) => a.work).sort((a, b) => BUSIEST[a.kind] - BUSIEST[b.kind])[0] ?? { kind: 'none' }
    case 'kept':
      return group.attempts.find((a) => a.index === group.keptIndex)?.work ?? { kind: 'none' }
    case 'comparing':
    case 'abandoned':
      return { kind: 'none' }
  }
}

/**
 * Why an attempt PR may not merge, or null for a PR no attempt opened. An attempt PR says `Refs #N` and closes nothing, so no other hold names it, and a low-risk repo would
 * merge every attempt. The hold matches the head branch against the story's attempt records; Keep this one (#4103) lifts it for the kept attempt (its record carries `keptAt`).
 */
export function attemptHoldOf(pr: { repo: string; headRef: string }, launches: readonly LaunchRecord[]): string | null {
  for (const launch of launches) {
    const attempt = attemptOf(launch)
    if (attempt === null || attempt.branch !== pr.headRef) continue
    const hash = attempt.story.lastIndexOf('#')
    if (attempt.story.slice('story:'.length, hash).toLowerCase() !== pr.repo.toLowerCase()) continue
    if (attempt.keptAt !== undefined) return null
    return `attempt ${attempt.index} of story ${attempt.story.slice(hash)}, not kept`
  }
  return null
}
