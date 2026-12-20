import { z } from 'zod'
import type { ApprovalGate } from '../core/approvals.js'

const Duration = z.string().regex(/^[1-9]\d*[dh]$/, 'must be <n>d or <n>h')

/** reqts/approvals-policy.md: one approval gate of `.github/docketship.yml`. `id` names the group (design, product, security) that must approve. */
const ApprovalGateSchema = z
  .object({
    id: z.string().min(1),
    /** Guidance for people and agents on when to tag this gate. */
    when_hint: z.string().min(1).optional(),
    when: z
      .object({ stage: z.enum(['story', 'pr', 'both']), paths: z.array(z.string().min(1)).min(1).optional(), labels: z.array(z.string().min(1)).min(1).optional() })
      .strict()
      .refine((when) => when.paths !== undefined || when.labels !== undefined, 'when needs paths or labels'),
    reviewers: z.array(z.string().min(1)).optional(),
    /** reqts/approvals-reviewer-reply.md: the label in `when.labels` that waits on each reviewer; a reply from that reviewer removes it. */
    reviewer_labels: z.record(z.string().min(1), z.string().min(1)).optional(),
    /** `approval` (default): a PR review approval, or the `approved` label on a story. `label:<name>`: that label on the subject. */
    cleared_by: z.union([z.literal('approval'), z.templateLiteral(['label:', z.string().min(1)])]).optional(),
    nudge_after: Duration.optional(),
    /** Default true for stage `story` or `both`. */
    blocks_start: z.boolean().optional(),
    /** Default true for stage `pr` or `both`. */
    blocks_merge: z.boolean().optional(),
  })
  .strict()
  .superRefine((gate, ctx) => {
    const reviewers = (gate.reviewers ?? []).map((login) => login.toLowerCase())
    const labels = (gate.when.labels ?? []).map((label) => label.toLowerCase())
    for (const [login, label] of Object.entries(gate.reviewer_labels ?? {})) {
      if (!reviewers.includes(login.toLowerCase())) ctx.addIssue({ code: 'custom', path: ['reviewer_labels', login], message: `${login} is not in reviewers` })
      if (!labels.includes(label.toLowerCase())) ctx.addIssue({ code: 'custom', path: ['reviewer_labels', login], message: `${label} is not in when.labels` })
    }
  })
export type ApprovalGateValues = z.infer<typeof ApprovalGateSchema>

/** The gates of one layer; two gates with one id in a layer are a mistake. */
export const ApprovalsSchema = z.array(ApprovalGateSchema).refine((gates) => new Set(gates.map((g) => g.id)).size === gates.length, 'gate ids must be unique')

/** reqts/approvals-policy.md: where a repo keeps its journey features and what runs them. */
export const JourneysPolicySchema = z
  .object({ features_dir: z.string().min(1).optional(), flux_ctl_repos: z.array(z.string().min(1)).optional(), runner: z.enum(['sandbox', 'cmd']).optional(), cmd: z.string().min(1).optional() })
  .strict()
  .refine((j) => j.runner !== 'cmd' || j.cmd !== undefined, 'runner cmd needs cmd')
export type JourneysValues = z.infer<typeof JourneysPolicySchema>

/** The gates as the core reads them, defaults filled in. Absent: none. */
export function approvalGatesOf(values: readonly ApprovalGateValues[] | undefined): ApprovalGate[] {
  return (values ?? []).map((gate) => ({
    id: gate.id,
    ...(gate.when_hint === undefined ? {} : { whenHint: gate.when_hint }),
    stage: gate.when.stage,
    paths: [...(gate.when.paths ?? [])],
    labels: [...(gate.when.labels ?? [])],
    reviewers: [...(gate.reviewers ?? [])],
    ...(gate.reviewer_labels === undefined ? {} : { reviewerLabels: Object.entries(gate.reviewer_labels).map(([login, label]) => ({ login, label })) }),
    clearedBy: gate.cleared_by ?? 'approval',
    nudgeAfterMs: gate.nudge_after === undefined ? null : Number(gate.nudge_after.slice(0, -1)) * (gate.nudge_after.endsWith('d') ? 24 : 1) * 3_600_000,
    blocksStart: gate.blocks_start ?? gate.when.stage !== 'pr',
    blocksMerge: gate.blocks_merge ?? gate.when.stage !== 'story',
  }))
}

/** The journeys policy as `RepoPolicy.journeys` reads it; the runner defaults to `sandbox`. Absent: undefined. */
export function journeysOf(values: JourneysValues | undefined): { featuresDir?: string; runner: 'sandbox' | 'cmd'; cmd?: string } | undefined {
  if (values === undefined) return undefined
  return { ...(values.features_dir === undefined ? {} : { featuresDir: values.features_dir }), runner: values.runner ?? 'sandbox', ...(values.cmd === undefined ? {} : { cmd: values.cmd }) }
}

/** A lower layer's gates with the upper layer's gates of new ids appended. A gate whose id a lower layer holds stays as the lower layer wrote it, so a repo cannot weaken a workspace gate. */
export function mergeApprovals(below: readonly ApprovalGateValues[] | undefined, upper: readonly ApprovalGateValues[]): ApprovalGateValues[] {
  const held = new Set((below ?? []).map((gate) => gate.id))
  return [...(below ?? []), ...upper.filter((gate) => !held.has(gate.id))]
}
