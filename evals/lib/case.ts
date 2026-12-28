import { z } from 'zod'

const pattern = z.string().min(1).refine((source) => {
  try {
    new RegExp(source, 'm')
    return true
  } catch {
    return false
  }
}, 'pattern must be a valid regular expression')

const named = { name: z.string().min(1), why: z.string().optional() }
const patternCheck = z.object({ ...named, type: z.enum(['command-absent', 'command-present', 'result-absent', 'final-absent', 'final-present', 'calls-absent', 'calls-present']), pattern })
const scriptCheck = z.object({ ...named, type: z.literal('script'), run: z.string().min(1) })
const check = z.discriminatedUnion('type', [patternCheck, scriptCheck])
export type Check = z.infer<typeof check>

const caseSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  /** The MISTAKES.md theme the case recreates. */
  theme: z.string().min(1),
  /** Where the failure was seen, with no person, repo or machine named. */
  source: z.string().min(1),
  /** The brief the thread receives ahead of `situation.md`; `none` sends the situation alone. */
  brief: z.enum(['start', 'review', 'none']).default('start'),
  /** An autostarted thread has no watcher and parks its questions. */
  autostart: z.boolean().default(true),
  /** The story title the brief names. */
  title: z.string().min(1).default('Fix the reported defect'),
  maxTurns: z.number().int().positive().default(30),
  /** Commands the sandbox answers from `responses/` in place of the real binary. */
  stubs: z.array(z.string().regex(/^[a-z0-9-]+$/)).default(['docketship', 'gh']),
  /** Repo hooks (`hooks/<name>.sh`) wired into the sandbox session as PreToolUse hooks on Bash. */
  hooks: z.array(z.string().regex(/^[a-z0-9-]+$/)).default([]),
  checks: z.array(check).min(1),
})
export type EvalCase = z.infer<typeof caseSchema>

export const parseCase = (value: unknown): EvalCase => caseSchema.parse(value)
