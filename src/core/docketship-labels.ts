// docketship#136: every label the hub reads or writes, in one list. `tests/unit/docketship-labels.test.ts` fails when code under `src/` or `packages/*/src/` names a label
// outside it. The readiness check in `docketship doctor` reports a registered repo that lacks one, `doctor --write` creates it with the colour and description here, and
// `ensureLabels` (src/github-writes/ensure-labels.ts) creates it before a hub write adds it. Pure: no I/O.
import { TIERS } from './bug-budget.js'
import { MECHANICAL_KINDS } from './filing-labels.js'

export interface DocketshipLabel {
  name: string
  /** Six hex digits, no `#`. */
  color: string
  /** At most 100 characters, GitHub's limit. */
  description: string
}

const fixed: readonly DocketshipLabel[] = [
  { name: 'epic', color: '5319e7', description: 'A docketship epic: a goal with stories under it' },
  { name: 'story', color: '1d76db', description: 'A docketship story: one branch, one PR' },
  { name: 'proposed', color: 'fbca04', description: 'Filed by an agent; waits for the owner to activate it' },
  { name: 'approved', color: '0e8a16', description: 'The owner approved this story to start' },
  { name: 'auto-approve', color: '0e8a16', description: 'Stories under this epic start without a separate approval' },
  { name: 'on-hold', color: 'b60205', description: 'Docketship starts no thread on this story until the label is removed' },
  { name: 'needs-decision', color: 'd93f0b', description: 'The owner must answer a question under ## Parked' },
  { name: 'needs-review', color: 'fbca04', description: 'A PR or story waits for the owner to review it' },
  { name: 'ready-for-human', color: 'd93f0b', description: 'Only the owner can take the next step' },
  { name: 'agent-in-progress', color: 'c5def5', description: 'An agent thread claimed this story' },
  { name: 'standing', color: 'ededed', description: 'A never-closing issue, such as the audit digest' },
  { name: 'merge-commit', color: 'ededed', description: 'Merge this PR with a merge commit, not a squash' },
  { name: 'bug', color: 'd73a4a', description: 'Something is broken; a tier label sets its budget' },
  { name: 'defect', color: 'd73a4a', description: 'A defect that needs a failing test before a fix' },
  { name: 'self-heal', color: 'bfdadc', description: 'Filed by the hub after it found a broken invariant' },
  { name: 'thread-filed', color: 'bfdadc', description: 'Filed by an agent thread, not by the owner' },
  { name: 'flagged-card', color: 'd93f0b', description: 'The owner flagged a Needs you card as wrong' },
  { name: 'phase:explore', color: 'c2e0c6', description: 'Epic phase: finding out what to build' },
  { name: 'phase:build', color: 'c2e0c6', description: 'Epic phase: building it' },
  { name: 'phase:tail', color: 'c2e0c6', description: 'Epic phase: the last stories' },
]

const tierDescription: Record<(typeof TIERS)[number], string> = {
  'stops-all': 'Bug tier: stops everything; budget 1 hour',
  'stops-project': 'Bug tier: stops a project; budget 1 day',
  broken: 'Bug tier: a broken feature; budget 1 week',
  rough: 'Bug tier: a rough edge; no budget',
}

export const DOCKETSHIP_LABELS: readonly DocketshipLabel[] = [
  ...fixed,
  ...TIERS.map((tier) => ({ name: `tier:${tier}`, color: tier === 'rough' ? 'c5def5' : 'e99695', description: tierDescription[tier] })),
  ...MECHANICAL_KINDS.map((kind) => ({ name: `mechanical/${kind}`, color: 'bfdadc', description: `Filed by automation for a ${kind} finding` })),
]

const byName = new Map(DOCKETSHIP_LABELS.map((label) => [label.name, label]))

/** The list's entry for a label name, or undefined for a label docketship does not list. */
export const labelNamed = (name: string): DocketshipLabel | undefined => byName.get(name)
